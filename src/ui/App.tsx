import { useCallback, useEffect, useMemo, useState } from 'react';
import type { DragEvent as ReactDragEvent } from 'react';
import type {
  BBoxEntry, BlockIR, DeckIR, DeckPatchOp, LintReport, LockConflict, LockResolution,
  StreamPreset, StyleProfile, TargetHost, TemplateManifest, WorkspaceConfig,
} from '../types/ir.ts';
import type { ExemplarSlide, MorphLinkReport, PreflightReport } from '../types/morph.ts';
import type { SnapshotListItem } from '../types/workflow.ts';
import { createStarterDeck, DaemonApiClient, hasDesktopBridge, resolveApiConnection } from './api-client.ts';
import { ExemplarDrawer } from './components/ExemplarDrawer.tsx';
import { InspectorForm } from './components/InspectorForm.tsx';
import type { InMemoryByokState } from './components/InspectorForm.tsx';
import { PreflightModal } from './components/PreflightModal.tsx';
import { SlideStage } from './components/SlideStage.tsx';
import { StreamSidebar } from './components/StreamSidebar.tsx';
import { buildBreadcrumbs, buildOverlayNodes, createEmptySelection } from './overlay-hit.ts';
import type { PeekFrame, SelectionState } from './overlay-hit.ts';

type FrameState = { readonly cur: PeekFrame | null; readonly prev: PeekFrame | null; readonly changed: readonly string[]; readonly bboxes: readonly BBoxEntry[] };
type M3State = { readonly links: MorphLinkReport | null; readonly preflight: PreflightReport | null; readonly loading: boolean; readonly open: boolean; readonly budget: number; readonly host: TargetHost; readonly pinnedMorph: string | null };
type WsState = { readonly id: string | null; readonly cfg: WorkspaceConfig | null; readonly style: StyleProfile | null; readonly tpl: TemplateManifest | null };

const INIT_FRAME: FrameState = { cur: null, prev: null, changed: [], bboxes: [] };
const INIT_M3: M3State = { links: null, preflight: null, loading: false, open: false, budget: 300, host: 'ppt365', pinnedMorph: null };
const INIT_WS: WsState = { id: null, cfg: null, style: null, tpl: null };
const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));
const openNative = async (p: string) => { if (window.pptwfDesktop) await window.pptwfDesktop.openExternalFile(p); };

function findBlock(blocks: readonly BlockIR[], targetId: string | null): BlockIR | null {
  if (!targetId) return null;
  for (const b of blocks) {
    if (b.blockId === targetId) return b;
    if (b.children) { const hit = findBlock(b.children, targetId); if (hit) return hit; }
  }
  return null;
}

export function App() {
  const [client, setClient] = useState<DaemonApiClient | null>(null);
  const [streams, setStreams] = useState<readonly string[]>([]);
  const [ws, setWs] = useState<WsState>(INIT_WS);
  const [deck, setDeck] = useState<DeckIR | null>(null);
  const [slideId, setSlideId] = useState<string | null>(null);
  const [lint, setLint] = useState<LintReport | null>(null);
  const [m3, setM3] = useState<M3State>(INIT_M3);
  const [exemplars, setExemplars] = useState<readonly ExemplarSlide[]>([]);
  const [snapshots, setSnapshots] = useState<readonly SnapshotListItem[]>([]);
  const [drawer, setDrawer] = useState<'none' | 'snapshots' | 'exemplars'>('none');
  const [presentMode, setPresentMode] = useState(false);
  const [selection, setSelection] = useState<SelectionState>(createEmptySelection());
  const [frame, setFrame] = useState<FrameState>(INIT_FRAME);
  const [conflict, setConflict] = useState<{ conflict: LockConflict; ops: readonly DeckPatchOp[]; summary: string } | null>(null);
  const [status, setStatus] = useState<{ text: string; isError?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [byok, setByok] = useState<InMemoryByokState>({ provider: 'openai', model: 'gpt-4o-mini', baseUrl: '', apiKey: '' });

  const renderSlide = useCallback(async (api: DaemonApiClient, sid: string, deckId: string, sId: string) => {
    try {
      const r = await api.renderSlide({ streamId: sid, deckId, slideId: sId });
      setFrame({
        cur: { slideId: r.slideId, html: r.html, bboxes: r.bboxes },
        prev: r.previousHtml ? { slideId: r.slideId, html: r.previousHtml, bboxes: r.previousBboxes } : null,
        changed: r.changedBlockIds ?? [], bboxes: r.bboxes,
      });
      setLint(r.lint);
    } catch (err) { setStatus({ text: `渲染失败: ${errMsg(err)}`, isError: true }); }
  }, []);

  const refreshM3 = useCallback(async (
    api: DaemonApiClient, sid: string, deckId: string, budget: number, host: TargetHost, tpl?: TemplateManifest | null,
  ) => {
    setM3((p) => ({ ...p, loading: true }));
    try {
      const [linksRes, preRes] = await Promise.all([
        api.getMorphLinks(sid, deckId, host),
        api.runPreflight({ streamId: sid, deckId, budgetSeconds: budget, targetHost: host, ...(tpl ? { templateManifest: tpl } : {}) }),
      ]);
      setM3((p) => ({ ...p, links: linksRes.links, preflight: preRes.report, loading: false }));
    } catch { setM3((p) => ({ ...p, loading: false })); }
  }, []);

  const syncDeck = useCallback(async (api: DaemonApiClient, sid: string, next: DeckIR, prefSlide: string | null) => {
    setDeck(next);
    setSnapshots((await api.listSnapshots(sid, next.deckId)).snapshots);
    const target = prefSlide && next.slides.some((s) => s.slideId === prefSlide) ? prefSlide : next.slides[0]?.slideId ?? null;
    setSlideId(target);
    if (target) await renderSlide(api, sid, next.deckId, target);
    void refreshM3(api, sid, next.deckId, m3.budget, m3.host, ws.tpl);
  }, [renderSlide, refreshM3, m3.budget, m3.host, ws.tpl]);

  const loadStream = useCallback(async (api: DaemonApiClient, sid: string) => {
    setBusy(true);
    try {
      const [w, exRes] = await Promise.all([api.getWorkspace(sid), api.listExemplars(sid)]);
      setWs((p) => ({ id: sid, cfg: w.workspace.config, style: w.workspace.styleProfile, tpl: p.id === sid ? p.tpl : null }));
      setExemplars(exRes.exemplars); setSelection(createEmptySelection()); setConflict(null);
      setM3((p) => ({ ...p, pinnedMorph: null }));
      const loaded = w.deckIds.length > 0
        ? (await api.getDeck(sid, w.deckIds[0])).deck
        : (await api.saveDeck(sid, `${sid}-deck`, createStarterDeck(sid, w.workspace.config.name), '初始化演示稿')).deck;
      await syncDeck(api, sid, loaded, loaded.slides[0]?.slideId ?? null);
    } finally { setBusy(false); }
  }, [syncDeck]);

  useEffect(() => {
    void resolveApiConnection().then(async (conn) => {
      const api = new DaemonApiClient(conn); setClient(api);
      try {
        const ids = (await api.listWorkspaces()).streams.map((s) => s.streamId);
        setStreams(ids);
        if (ids.length > 0) await loadStream(api, ids[0]);
      } catch (err) { setStatus({ text: `未连接 Daemon: ${errMsg(err)}`, isError: true }); }
    });
  }, [loadStream]);

  const activeSlide = useMemo(() => deck?.slides.find((s) => s.slideId === slideId) ?? null, [deck, slideId]);
  const selectedBlock = useMemo(() => (activeSlide ? findBlock(activeSlide.blocks, selection.activeBlockId) : null), [activeSlide, selection.activeBlockId]);
  const activeMorphId = selectedBlock?.morphId ?? m3.pinnedMorph;

  async function withBusy(fn: () => Promise<void>) {
    setBusy(true); try { await fn(); } catch (err) { setStatus({ text: errMsg(err), isError: true }); } finally { setBusy(false); }
  }
  async function withDeck(fn: (api: DaemonApiClient, sid: string, d: DeckIR) => Promise<void>) {
    const sid = ws.id;
    if (client && sid && deck) await withBusy(() => fn(client, sid, deck));
  }

  function selectSlide(nextId: string) {
    setSlideId(nextId); setSelection(createEmptySelection()); setM3((p) => ({ ...p, pinnedMorph: null }));
    if (client && ws.id && deck) void renderSlide(client, ws.id, deck.deckId, nextId);
  }
  function openPreflight() {
    setM3((p) => ({ ...p, open: true }));
    if (client && ws.id && deck) void refreshM3(client, ws.id, deck.deckId, m3.budget, m3.host, ws.tpl);
  }
  function selectMorphAnchor(sId: string, bId: string, morphId: string) {
    const target = deck?.slides.find((s) => s.slideId === sId);
    if (!deck || !target) return;
    setSlideId(sId); setM3((p) => ({ ...p, pinnedMorph: morphId }));
    const ov = buildOverlayNodes(target.blocks, undefined, deck.canvas);
    const node = ov.find((n) => n.blockId === bId) ?? null;
    setSelection({ selectedBlockIds: [bId], activeBlockId: bId, drillParentId: node?.parentBlockId ?? null, breadcrumbs: buildBreadcrumbs(ov, bId) });
    if (client && ws.id && sId !== slideId) void renderSlide(client, ws.id, deck.deckId, sId);
  }

  const runPatches = (ops: readonly DeckPatchOp[], summary: string, resolution?: LockResolution) =>
    withDeck(async (api, sid, d) => {
      const r = await api.applyPatch({ streamId: sid, deckId: d.deckId, ops, resolution, summary });
      if (!r.ok && r.conflict) { setConflict({ conflict: r.conflict, ops, summary }); setStatus({ text: r.conflict.message, isError: true }); return; }
      if (!r.ok) { setStatus({ text: r.diagnostics?.map((x) => x.message).join('; ') || 'Patch 校验失败', isError: true }); return; }
      setConflict(null); if (r.lint) setLint(r.lint);
      await syncDeck(api, sid, r.deck, slideId); setStatus({ text: `已应用: ${summary}` });
    });

  const runAiInstruct = (instruction: string, blockIds?: readonly string[]) =>
    withDeck(async (api, sid, d) => {
      if (!slideId) return;
      if (!byok.apiKey.trim()) { setStatus({ text: '请先填写当前会话内存 API Key', isError: true }); return; }
      const r = await api.aiInstruct({
        streamId: sid, deckId: d.deckId, slideId, instruction, selectedBlockIds: blockIds,
        config: { provider: byok.provider, model: byok.model, apiKey: byok.apiKey, ...(byok.baseUrl.trim() ? { baseUrl: byok.baseUrl.trim() } : {}) },
        autoApply: true,
      });
      if (r.conflict) { setConflict({ conflict: r.conflict, ops: r.ops, summary: r.summary || instruction }); return; }
      if (!r.ok || !r.deck) { setStatus({ text: r.error?.message ?? 'AI 未返回有效补丁', isError: true }); return; }
      if (r.lint) setLint(r.lint);
      await syncDeck(api, sid, r.deck, slideId); setStatus({ text: `AI 已改稿: ${r.summary}` });
    });

  async function importTemplate(manualPath?: string) {
    if (!client || !ws.id) return;
    const sid = ws.id;
    const chosen = manualPath ?? (window.pptwfDesktop ? await window.pptwfDesktop.pickFile({ title: '导入母版 (.pptx/.potx)' }) : null);
    if (!chosen) return;
    await withBusy(async () => {
      const r = await client.importTemplate(sid, chosen);
      setWs((p) => ({ ...p, cfg: r.config, tpl: r.manifest }));
      setStatus({ text: `已导入母版: ${r.fileName}` });
      if (deck) void refreshM3(client, sid, deck.deckId, m3.budget, m3.host, r.manifest);
    });
  }

  function handleDrop(e: ReactDragEvent<HTMLDivElement>) {
    e.preventDefault();
    const f = e.dataTransfer.files[0];
    if (f && /\.(pptx|potx)$/i.test(f.name)) { const p = window.pptwfDesktop?.getPathForFile?.(f); if (p) void importTemplate(p); }
  }

  const pacingCls = m3.preflight?.pacing.severity === 'error' ? 'badge-err' : m3.preflight?.pacing.severity === 'warn' ? 'badge-warn' : 'badge-ok';

  return (
    <div className="workbench-shell" onDragOver={(e) => e.preventDefault()} onDrop={handleDrop}>
      <header className="topbar">
        <div className="topbar-group">
          <span className="brand-mark"><span className="brand-dot" />PPT Workflow</span>
          <span style={{ fontWeight: 600 }}>{deck?.title ?? '未选择演示稿'}</span>
          {lint && <span className={`badge ${lint.ok ? 'badge-ok' : 'badge-err'}`}>{lint.ok ? 'Lint 通过' : `溢框 ${lint.overflows.length} · 碰撞 ${lint.collision_pairs.length}`}</span>}
          {m3.preflight && (
            <button type="button" className={`badge ${pacingCls} tabular`} style={{ cursor: 'pointer' }} title="答辩计时预算与 6 维体检单" onClick={openPreflight}>
              ⏱ {Math.round(m3.preflight.pacing.totalEstimatedSeconds)}s / {m3.budget}s
            </button>
          )}
        </div>
        <div className="topbar-group">
          {status && <span className={`status-banner ${status.isError ? 'error' : ''}`}>{status.text}</span>}
          <button type="button" className={`btn ${!presentMode ? 'btn-active' : ''}`} onClick={() => setPresentMode(false)}>编辑</button>
          <button type="button" className={`btn ${presentMode ? 'btn-active' : ''}`} onClick={() => setPresentMode(true)}>预览</button>
          <button type="button" className={`btn ${drawer === 'exemplars' ? 'btn-active' : ''}`} onClick={() => setDrawer((d) => (d === 'exemplars' ? 'none' : 'exemplars'))}>范式库 ({exemplars.length})</button>
          <button type="button" className={`btn ${drawer === 'snapshots' ? 'btn-active' : ''}`} onClick={() => setDrawer((d) => (d === 'snapshots' ? 'none' : 'snapshots'))}>快照 ({snapshots.length})</button>
          <button type="button" className="btn btn-primary" disabled={busy || !deck} onClick={openPreflight}>体检导出</button>
        </div>
      </header>

      <ExemplarDrawer
        open={drawer === 'exemplars'} streamId={ws.id} activeSlide={activeSlide} exemplars={exemplars} busy={busy}
        onClose={() => setDrawer('none')}
        onSaveCurrent={({ title, tags }) => withDeck(async (api, sid, d) => {
          if (!slideId) return;
          await api.saveExemplar(sid, { deckId: d.deckId, slideId, title, tags });
          setExemplars((await api.listExemplars(sid)).exemplars); setStatus({ text: `已收藏范式: ${title}` });
        })}
        onDelete={(id) => withDeck(async (api, sid) => {
          await api.deleteExemplar(sid, id); setExemplars((await api.listExemplars(sid)).exemplars); setStatus({ text: `已删除范式 ${id}` });
        })}
        onApply={(id) => withDeck(async (api, sid, d) => {
          const r = await api.applyExemplar(sid, id, { deckId: d.deckId });
          setLint(r.lint); await syncDeck(api, sid, r.deck, r.addedSlideId); setDrawer('none'); setStatus({ text: `已插入范式 (${r.addedSlideId})` });
        })}
      />

      <PreflightModal
        open={m3.open} report={m3.preflight} loading={m3.loading} exporting={busy}
        budgetSeconds={m3.budget} targetHost={m3.host}
        onBudgetChange={(b) => setM3((p) => ({ ...p, budget: b }))} onTargetHostChange={(h) => setM3((p) => ({ ...p, host: h }))}
        onRefresh={async (b, h) => { if (client && ws.id && deck) await refreshM3(client, ws.id, deck.deckId, b, h, ws.tpl); }}
        onConfirmExport={() => withDeck(async (api, sid, d) => {
          const r = await api.buildDeck({ streamId: sid, deckId: d.deckId, verifyOoxml: true });
          setLint(r.lint); setM3((p) => ({ ...p, open: false })); setStatus({ text: `已导出 PPTX: ${r.pptxPath}` }); await openNative(r.pptxPath);
        })}
        onClose={() => setM3((p) => ({ ...p, open: false }))} onJumpSlide={selectSlide}
      />

      {drawer === 'snapshots' && client && ws.id && deck && (
        <div className="snapshot-drawer">
          <div className="section-header"><h2 className="section-title">不可变快照历史</h2><button type="button" className="btn btn-xs" onClick={() => setDrawer('none')}>关闭</button></div>
          {snapshots.length === 0 && <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>暂无快照记录</div>}
          {snapshots.map((s) => (
            <div key={s.snapshotId} className="section-card">
              <div className="section-header">
                <b style={{ fontSize: 12 }}>{s.summary}</b>
                <button type="button" className="btn btn-xs" disabled={busy} onClick={() => void withDeck(async (api, sid, d) => {
                  const rb = await api.rollbackSnapshot(sid, d.deckId, s.snapshotId);
                  setLint(rb.lint); await syncDeck(api, sid, rb.deck, slideId); setStatus({ text: `已回滚 ${s.snapshotId}` }); setDrawer('none');
                })}>回滚</button>
              </div>
              <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{s.createdAt} · 变更: {s.changedBlockIds.join(', ') || '无'}</div>
            </div>
          ))}
        </div>
      )}

      <div className={`workbench-body ${presentMode ? 'present-mode' : ''}`}>
        <StreamSidebar
          streams={streams} activeStreamId={ws.id} workspaceConfig={ws.cfg} styleProfile={ws.style} templateManifest={ws.tpl}
          deck={deck} activeSlideId={slideId} lintReport={lint} morphLinks={m3.links} pacingReport={m3.preflight?.pacing ?? null}
          activeMorphId={activeMorphId} busy={busy} canPickNativeFile={hasDesktopBridge()}
          onSelectStream={(id) => client && void loadStream(client, id)}
          onCreateStream={async (input: { streamId: string; name: string; preset: StreamPreset }) => {
            if (!client) return;
            await client.createWorkspace(input); setStreams((await client.listWorkspaces()).streams.map((s) => s.streamId));
            await loadStream(client, input.streamId);
          }}
          onSaveStyle={async (p) => { if (client && ws.id) { const r = await client.updateStyle(ws.id, p); setWs((cur) => ({ ...cur, style: r.styleProfile })); setStatus({ text: '已保存风格配置' }); } }}
          onImportTemplate={(p) => importTemplate(p)} onSelectSlide={selectSlide} onSelectMorphAnchor={selectMorphAnchor}
          onAddSlide={async () => {
            if (!deck) return;
            const nextId = `slide-${deck.slides.length + 1}-${Date.now().toString(36).slice(-3)}`;
            await runPatches([{ op: 'slide_add', slide: { slideId: nextId, title: `新页面 ${deck.slides.length + 1}`, backgroundHex: '#FFFFFF', blocks: [] } }], '新增页面');
            setSlideId(nextId);
          }}
        />
        <SlideStage
          slide={activeSlide} canvas={deck?.canvas} currentFrame={frame.cur} previousFrame={frame.prev}
          changedBlockIds={frame.changed} measuredBBoxes={frame.bboxes} lintReport={lint} morphLinks={m3.links}
          highlightedMorphId={activeMorphId} selection={selection} presentMode={presentMode} busy={busy}
          lockConflict={conflict?.conflict ?? null} onSelectionChange={(next) => { setSelection(next); setM3((p) => ({ ...p, pinnedMorph: null })); }}
          onInlineAiInstruct={runAiInstruct}
          onResolveLockConflict={async (res) => { if (!conflict) return; if (res === 'cancel') { setConflict(null); return; } await runPatches(conflict.ops, conflict.summary, res); }}
        />
        <InspectorForm
          slide={activeSlide} selectedBlock={selectedBlock} morphLinks={m3.links} byok={byok} busy={busy}
          onByokChange={setByok} onApplyPatches={(ops, s) => runPatches(ops, s)} onGlobalAiInstruct={runAiInstruct}
          onExportSlice={(targetSlide) => withDeck(async (api, sid, d) => {
            const r = await api.exportSlice({ streamId: sid, deckId: d.deckId, slideId: targetSlide, windowSize: 3, verifyOoxml: true });
            setStatus({ text: `切片已导出 (${r.slideIds.length} 页 · 消毒 ${r.postProc.strippedLeakCount}): ${r.pptxPath}` });
            await openNative(r.pptxPath);
          })}
        />
      </div>
    </div>
  );
}
