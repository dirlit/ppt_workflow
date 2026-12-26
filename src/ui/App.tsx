import { useCallback, useEffect, useMemo, useState } from 'react';
import type { DragEvent as ReactDragEvent } from 'react';
import { DEFAULT_CANVAS_16_9, IR_SCHEMA_VERSION } from '../types/ir.ts';
import type { BBoxEntry, BlockIR, DeckIR, DeckPatchOp, LintReport, LockConflict, LockResolution, StreamPreset, StyleProfile, TemplateManifest, WorkspaceConfig } from '../types/ir.ts';
import type { SnapshotListItem } from '../types/workflow.ts';
import { DaemonApiClient, hasDesktopBridge, resolveApiConnection } from './api-client.ts';
import { InspectorForm } from './components/InspectorForm.tsx';
import type { InMemoryByokState } from './components/InspectorForm.tsx';
import { SlideStage } from './components/SlideStage.tsx';
import { StreamSidebar } from './components/StreamSidebar.tsx';
import { createEmptySelection } from './overlay-hit.ts';
import type { PeekFrame, SelectionState } from './overlay-hit.ts';

function createStarterDeck(streamId: string, title: string): DeckIR {
  return {
    schemaVersion: IR_SCHEMA_VERSION, deckId: `${streamId}-deck`, title, canvas: DEFAULT_CANVAS_16_9,
    slides: [{
      slideId: 'slide-1', title: '实验总览与关键发现', backgroundHex: '#FFFFFF',
      speakerNotes: '概述实验设置、核心公式与消融指标对比。',
      blocks: [
        { blockId: 'blk-title', kind: 'text', bbox: { x: 48, y: 32, w: 1184, h: 64 }, locked: false, text: { value: title, fontFamily: 'Microsoft YaHei', fontSizePt: 28, bold: true, colorHex: '#161616' } },
        { blockId: 'blk-chart', kind: 'chart', bbox: { x: 48, y: 120, w: 576, h: 420 }, locked: false, chart: { chartKind: 'bar', title: '消融实验准确率 (%)', categories: ['Baseline', '+GridLint', '+NativeChart'], series: [{ name: 'Top-1 Acc', values: [78.4, 84.9, 91.2], colorHex: '#0F62FE' }], showLegend: true, morphMode: 'native_progressive' } },
        { blockId: 'blk-math', kind: 'math', bbox: { x: 656, y: 120, w: 576, h: 180 }, locked: false, math: { latex: '\\mathcal{L}_{total} = \\mathcal{L}_{task} + \\lambda \\sum_{i=1}^{N} \\max(0, o_i)', displayMode: true, fontSizePt: 20 } },
        { blockId: 'blk-summary', kind: 'text', bbox: { x: 656, y: 324, w: 576, h: 216 }, locked: false, text: { value: '1. 原生图表内置可编辑工作表。\n2. OMML 公式支持原生编辑。\n3. 8px 栅格与 SFNT 溢框预警。', fontFamily: 'Microsoft YaHei', fontSizePt: 15, colorHex: '#161616' } },
      ],
    }],
  };
}

function findBlock(blocks: readonly BlockIR[], targetId: string | null): BlockIR | null {
  if (!targetId) return null;
  for (const b of blocks) {
    if (b.blockId === targetId) return b;
    if (b.children) { const hit = findBlock(b.children, targetId); if (hit) return hit; }
  }
  return null;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function App() {
  const [client, setClient] = useState<DaemonApiClient | null>(null);
  const [streams, setStreams] = useState<readonly string[]>([]);
  const [activeStreamId, setActiveStreamId] = useState<string | null>(null);
  const [workspaceConfig, setWorkspaceConfig] = useState<WorkspaceConfig | null>(null);
  const [styleProfile, setStyleProfile] = useState<StyleProfile | null>(null);
  const [templateManifest, setTemplateManifest] = useState<TemplateManifest | null>(null);
  const [deck, setDeck] = useState<DeckIR | null>(null);
  const [activeSlideId, setActiveSlideId] = useState<string | null>(null);
  const [lintReport, setLintReport] = useState<LintReport | null>(null);
  const [snapshots, setSnapshots] = useState<readonly SnapshotListItem[]>([]);
  const [showSnapshots, setShowSnapshots] = useState(false);
  const [presentMode, setPresentMode] = useState(false);
  const [selection, setSelection] = useState<SelectionState>(createEmptySelection());
  const [currentFrame, setCurrentFrame] = useState<PeekFrame | null>(null);
  const [previousFrame, setPreviousFrame] = useState<PeekFrame | null>(null);
  const [changedBlockIds, setChangedBlockIds] = useState<readonly string[]>([]);
  const [measuredBBoxes, setMeasuredBBoxes] = useState<readonly BBoxEntry[]>([]);
  const [pendingConflict, setPendingConflict] = useState<{ conflict: LockConflict; ops: readonly DeckPatchOp[]; summary: string } | null>(null);
  const [status, setStatus] = useState<{ text: string; isError?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [byok, setByok] = useState<InMemoryByokState>({ provider: 'openai', model: 'gpt-4o-mini', baseUrl: '', apiKey: '' });

  const renderSlide = useCallback(async (api: DaemonApiClient, streamId: string, deckId: string, slideId: string) => {
    try {
      const res = await api.renderSlide({ streamId, deckId, slideId });
      setCurrentFrame({ slideId: res.slideId, html: res.html, bboxes: res.bboxes });
      setPreviousFrame(res.previousHtml ? { slideId: res.slideId, html: res.previousHtml, bboxes: res.previousBboxes } : null);
      setChangedBlockIds(res.changedBlockIds ?? []);
      setMeasuredBBoxes(res.bboxes);
      setLintReport(res.lint);
    } catch (err) { setStatus({ text: `渲染失败: ${errText(err)}`, isError: true }); }
  }, []);

  const syncDeck = useCallback(async (api: DaemonApiClient, streamId: string, nextDeck: DeckIR, preferredSlideId: string | null) => {
    setDeck(nextDeck);
    setSnapshots((await api.listSnapshots(streamId, nextDeck.deckId)).snapshots);
    const slideId = preferredSlideId && nextDeck.slides.some((s) => s.slideId === preferredSlideId)
      ? preferredSlideId : nextDeck.slides[0]?.slideId ?? null;
    setActiveSlideId(slideId);
    if (slideId) await renderSlide(api, streamId, nextDeck.deckId, slideId);
  }, [renderSlide]);

  const loadStream = useCallback(async (api: DaemonApiClient, streamId: string) => {
    setBusy(true);
    try {
      const ws = await api.getWorkspace(streamId);
      setActiveStreamId(streamId);
      setWorkspaceConfig(ws.workspace.config);
      setStyleProfile(ws.workspace.styleProfile);
      setSelection(createEmptySelection());
      setPendingConflict(null);
      const loadedDeck = ws.deckIds.length > 0
        ? (await api.getDeck(streamId, ws.deckIds[0])).deck
        : (await api.saveDeck(streamId, `${streamId}-deck`, createStarterDeck(streamId, ws.workspace.config.name), '初始化科研演示稿')).deck;
      await syncDeck(api, streamId, loadedDeck, loadedDeck.slides[0]?.slideId ?? null);
    } finally { setBusy(false); }
  }, [syncDeck]);
  useEffect(() => {
    void resolveApiConnection().then(async (conn) => {
      const api = new DaemonApiClient(conn); setClient(api);
      try {
        const ids = (await api.listWorkspaces()).streams.map((s) => s.streamId); setStreams(ids);
        if (ids.length > 0) await loadStream(api, ids[0]);
      } catch (err) { setStatus({ text: `未连接 Core Daemon: ${errText(err)}`, isError: true }); }
    });
  }, [loadStream]);
  const activeSlide = useMemo(() => deck?.slides.find((s) => s.slideId === activeSlideId) ?? null, [deck, activeSlideId]);
  const selectedBlock = useMemo(() => (activeSlide ? findBlock(activeSlide.blocks, selection.activeBlockId) : null), [activeSlide, selection.activeBlockId]);
  async function withBusy(fn: () => Promise<void>) {
    setBusy(true); try { await fn(); } catch (err) { setStatus({ text: errText(err), isError: true }); } finally { setBusy(false); }
  }

  async function runPatches(ops: readonly DeckPatchOp[], summary: string, resolution?: LockResolution) {
    if (!client || !activeStreamId || !deck) return;
    await withBusy(async () => {
      const res = await client.applyPatch({ streamId: activeStreamId, deckId: deck.deckId, ops, resolution, summary });
      if (!res.ok && res.conflict) { setPendingConflict({ conflict: res.conflict, ops, summary }); setStatus({ text: res.conflict.message, isError: true }); return; }
      if (!res.ok) { setStatus({ text: res.diagnostics?.map((d) => d.message).join('; ') || 'Patch 校验失败', isError: true }); return; }
      setPendingConflict(null);
      if (res.lint) setLintReport(res.lint);
      await syncDeck(client, activeStreamId, res.deck, activeSlideId);
      setStatus({ text: `已应用: ${summary}` });
    });
  }

  async function runAiInstruct(instruction: string, blockIds?: readonly string[]) {
    if (!client || !activeStreamId || !deck || !activeSlideId) return;
    if (!byok.apiKey.trim()) { setStatus({ text: '请先在右侧 BYOK 面板填写当前会话内存 API Key', isError: true }); return; }
    await withBusy(async () => {
      const res = await client.aiInstruct({
        streamId: activeStreamId, deckId: deck.deckId, slideId: activeSlideId, instruction, selectedBlockIds: blockIds,
        config: { provider: byok.provider, model: byok.model, apiKey: byok.apiKey, ...(byok.baseUrl.trim() ? { baseUrl: byok.baseUrl.trim() } : {}) },
        autoApply: true,
      });
      if (res.conflict) { setPendingConflict({ conflict: res.conflict, ops: res.ops, summary: res.summary || instruction }); return; }
      if (!res.ok || !res.deck) { setStatus({ text: res.error?.message ?? 'AI 改稿未返回有效补丁', isError: true }); return; }
      if (res.lint) setLintReport(res.lint);
      await syncDeck(client, activeStreamId, res.deck, activeSlideId);
      setStatus({ text: `AI 已改稿: ${res.summary}` });
    });
  }

  async function importTemplatePath(manualPath?: string) {
    if (!client || !activeStreamId) return;
    const chosen = manualPath ?? (window.pptwfDesktop ? await window.pptwfDesktop.pickFile({ title: '导入母版 (.pptx/.potx)' }) : null);
    if (!chosen) return;
    await withBusy(async () => {
      const res = await client.importTemplate(activeStreamId, chosen);
      setWorkspaceConfig(res.config);
      setTemplateManifest(res.manifest);
      setStatus({ text: `已导入母版: ${res.fileName}` });
    });
  }

  function handleWindowDrop(e: ReactDragEvent<HTMLDivElement>) {
    e.preventDefault();
    const file = e.dataTransfer.files[0];
    if (!file || !/\.(pptx|potx)$/i.test(file.name)) return;
    const droppedPath = window.pptwfDesktop?.getPathForFile?.(file);
    if (droppedPath) void importTemplatePath(droppedPath);
  }

  return (
    <div className="workbench-shell" onDragOver={(e) => e.preventDefault()} onDrop={handleWindowDrop}>
      <header className="topbar">
        <div className="topbar-group">
          <span className="brand-mark"><span className="brand-dot" />PPT Workflow</span>
          <span style={{ fontWeight: 600 }}>{deck?.title ?? '未选择演示稿'}</span>
          {lintReport && (
            <span className={`badge ${lintReport.ok ? 'badge-ok' : 'badge-err'}`}>
              {lintReport.ok ? 'Lint 通过' : `溢框 ${lintReport.overflows.length} · 碰撞 ${lintReport.collision_pairs.length}`}
            </span>
          )}
        </div>
        <div className="topbar-group">
          {status && <span className={`status-banner ${status.isError ? 'error' : ''}`}>{status.text}</span>}
          <button type="button" className={`btn ${!presentMode ? 'btn-active' : ''}`} onClick={() => setPresentMode(false)}>编辑</button>
          <button type="button" className={`btn ${presentMode ? 'btn-active' : ''}`} onClick={() => setPresentMode(true)}>预览</button>
          <button type="button" className="btn" onClick={() => setShowSnapshots((v) => !v)}>快照 ({snapshots.length})</button>
          <button type="button" className="btn btn-primary" disabled={busy || !deck} onClick={() => void withBusy(async () => {
            if (!client || !activeStreamId || !deck) return;
            const res = await client.buildDeck({ streamId: activeStreamId, deckId: deck.deckId, verifyOoxml: true });
            setLintReport(res.lint);
            setStatus({ text: `已导出 PPTX: ${res.pptxPath}` });
            if (window.pptwfDesktop) await window.pptwfDesktop.openExternalFile(res.pptxPath);
          })}>导出 .pptx</button>
        </div>
      </header>

      {showSnapshots && client && activeStreamId && deck && (
        <div className="snapshot-drawer">
          <div className="section-header">
            <h2 className="section-title">不可变快照历史</h2>
            <button type="button" className="btn btn-xs" onClick={() => setShowSnapshots(false)}>关闭</button>
          </div>
          {snapshots.length === 0 && <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>暂无快照记录</div>}
          {snapshots.map((snap) => (
            <div key={snap.snapshotId} className="section-card">
              <div className="section-header">
                <b style={{ fontSize: 12 }}>{snap.summary}</b>
                <button type="button" className="btn btn-xs" disabled={busy} onClick={() => void withBusy(async () => {
                  const rb = await client.rollbackSnapshot(activeStreamId, deck.deckId, snap.snapshotId);
                  setLintReport(rb.lint);
                  await syncDeck(client, activeStreamId, rb.deck, activeSlideId);
                  setStatus({ text: `已回滚至快照 ${snap.snapshotId}` });
                  setShowSnapshots(false);
                })}>回滚</button>
              </div>
              <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{snap.createdAt} · 变更块: {snap.changedBlockIds.join(', ') || '无'}</div>
            </div>
          ))}
        </div>
      )}

      <div className={`workbench-body ${presentMode ? 'present-mode' : ''}`}>
        <StreamSidebar
          streams={streams} activeStreamId={activeStreamId} workspaceConfig={workspaceConfig} styleProfile={styleProfile}
          templateManifest={templateManifest} deck={deck} activeSlideId={activeSlideId} lintReport={lintReport}
          busy={busy} canPickNativeFile={hasDesktopBridge()}
          onSelectStream={(id) => client && void loadStream(client, id)}
          onCreateStream={async (input: { streamId: string; name: string; preset: StreamPreset }) => {
            if (!client) return;
            await client.createWorkspace(input);
            setStreams((await client.listWorkspaces()).streams.map((s) => s.streamId));
            await loadStream(client, input.streamId);
          }}
          onSaveStyle={async (profile) => {
            if (!client || !activeStreamId) return;
            setStyleProfile((await client.updateStyle(activeStreamId, profile)).styleProfile);
            setStatus({ text: '已保存 4 项风格配置' });
          }}
          onImportTemplate={(p) => importTemplatePath(p)}
          onSelectSlide={(slideId) => { setActiveSlideId(slideId); setSelection(createEmptySelection()); if (client && activeStreamId && deck) void renderSlide(client, activeStreamId, deck.deckId, slideId); }}
          onAddSlide={async () => {
            if (!deck) return;
            const nextId = `slide-${deck.slides.length + 1}-${Date.now().toString(36).slice(-3)}`;
            await runPatches([{ op: 'slide_add', slide: { slideId: nextId, title: `新页面 ${deck.slides.length + 1}`, backgroundHex: '#FFFFFF', blocks: [] } }], '新增页面');
            setActiveSlideId(nextId);
          }}
        />
        <SlideStage
          slide={activeSlide} canvas={deck?.canvas} currentFrame={currentFrame} previousFrame={previousFrame}
          changedBlockIds={changedBlockIds} measuredBBoxes={measuredBBoxes} lintReport={lintReport}
          selection={selection} presentMode={presentMode} busy={busy} lockConflict={pendingConflict?.conflict ?? null}
          onSelectionChange={setSelection}
          onInlineAiInstruct={(instruction, ids) => runAiInstruct(instruction, ids)}
          onResolveLockConflict={async (res) => { if (!pendingConflict) return; if (res === 'cancel') { setPendingConflict(null); return; } await runPatches(pendingConflict.ops, pendingConflict.summary, res); }}
        />
        <InspectorForm
          slide={activeSlide} selectedBlock={selectedBlock} byok={byok} busy={busy}
          onByokChange={setByok} onApplyPatches={(ops, summary) => runPatches(ops, summary)}
          onGlobalAiInstruct={(instruction) => runAiInstruct(instruction)}
        />
      </div>
    </div>
  );
}
