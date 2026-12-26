import { useEffect, useMemo, useState } from 'react';
import type {
  DeckIR, DensityLevel, LintReport, StreamPreset, StyleProfile, TemplateManifest, WorkspaceConfig,
} from '../../types/ir.ts';
import type { MorphLinkReport, PacingBudgetReport } from '../../types/morph.ts';

export interface StreamSidebarProps {
  readonly streams: readonly string[];
  readonly activeStreamId: string | null;
  readonly workspaceConfig: WorkspaceConfig | null;
  readonly styleProfile: StyleProfile | null;
  readonly templateManifest: TemplateManifest | null;
  readonly deck: DeckIR | null;
  readonly activeSlideId: string | null;
  readonly lintReport: LintReport | null;
  readonly morphLinks: MorphLinkReport | null;
  readonly pacingReport: PacingBudgetReport | null;
  readonly activeMorphId: string | null;
  readonly busy: boolean;
  readonly canPickNativeFile: boolean;
  readonly onSelectStream: (streamId: string) => void;
  readonly onCreateStream: (input: { streamId: string; name: string; preset: StreamPreset }) => Promise<void>;
  readonly onSaveStyle: (profile: StyleProfile) => Promise<void>;
  readonly onImportTemplate: (templatePath?: string) => Promise<void>;
  readonly onSelectSlide: (slideId: string) => void;
  readonly onSelectMorphAnchor: (slideId: string, blockId: string, morphId: string) => void;
  readonly onAddSlide: () => Promise<void>;
}

function getSlideHealth(slideId: string, lint: LintReport | null): 'green' | 'yellow' | 'red' {
  if (!lint) return 'green';
  if (
    lint.overflows.some((o) => o.slideId === slideId && o.overflow_px > 0) ||
    lint.diagnostics.some((d) => d.slideId === slideId && d.severity === 'error')
  ) return 'red';
  if (
    lint.collision_pairs.some((c) => c.slideId === slideId) ||
    lint.diagnostics.some((d) => d.slideId === slideId && d.severity === 'warning')
  ) return 'yellow';
  return 'green';
}

export function StreamSidebar(props: StreamSidebarProps) {
  const {
    streams, activeStreamId, workspaceConfig, styleProfile, templateManifest,
    deck, activeSlideId, lintReport, morphLinks, pacingReport, activeMorphId, busy, canPickNativeFile,
    onSelectStream, onCreateStream, onSaveStyle, onImportTemplate, onSelectSlide, onSelectMorphAnchor, onAddSlide,
  } = props;

  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState('');
  const [newPreset, setNewPreset] = useState<StreamPreset>('research');
  const [manualTplPath, setManualTplPath] = useState('');
  const [draftStyle, setDraftStyle] = useState<StyleProfile | null>(styleProfile);
  const [styleOpen, setStyleOpen] = useState(false);

  useEffect(() => { setDraftStyle(styleProfile); }, [styleProfile]);
  const maxPacingSec = useMemo(
    () => Math.max(30, ...(pacingReport?.slides.map((s) => s.estimatedSeconds) ?? [60])),
    [pacingReport],
  );

  async function handleQuickCreate() {
    const trimmed = newName.trim() || `stream-${Date.now().toString(36).slice(-4)}`;
    const slug = trimmed.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
      || `s-${Date.now().toString(36).slice(-5)}`;
    await onCreateStream({ streamId: slug, name: trimmed, preset: newPreset });
    setNewName('');
    setShowCreate(false);
  }

  return (
    <aside className="pane pane-left">
      <div className="pane-scroll">
        {/* 1. Multi-Stream Switcher & 3s Quick Create */}
        <section className="section-card">
          <div className="section-header">
            <h2 className="section-title">工作流 Stream</h2>
            <button type="button" className="btn btn-xs btn-primary" disabled={busy} onClick={() => setShowCreate((v) => !v)}>
              {showCreate ? '取消' : '+ 3秒建流'}
            </button>
          </div>
          <select
            className="select"
            aria-label="选择工作流"
            value={activeStreamId ?? ''}
            disabled={busy || streams.length === 0}
            onChange={(e) => e.target.value && onSelectStream(e.target.value)}
          >
            {streams.length === 0 && <option value="">暂无工作流</option>}
            {streams.map((id) => <option key={id} value={id}>{id}</option>)}
          </select>
          {workspaceConfig && (
            <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
              {workspaceConfig.name} · <span className="badge badge-info">{workspaceConfig.preset}</span>
            </div>
          )}
          {showCreate && (
            <div className="field-row" style={{ borderTop: '1px solid var(--border-hairline)', paddingTop: 8 }}>
              <input className="input" placeholder="流名称（如 cvpr-2026-talk）" value={newName} onChange={(e) => setNewName(e.target.value)} />
              <div className="field-grid-2">
                <select className="select" value={newPreset} onChange={(e) => setNewPreset(e.target.value as StreamPreset)}>
                  <option value="research">科研答辩 (16栏)</option>
                  <option value="competition">竞赛路演 (24栏)</option>
                  <option value="custom">自定义</option>
                </select>
                <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void handleQuickCreate()}>立即创建</button>
              </div>
            </div>
          )}
        </section>

        {/* 2. 4-Card Style Profile (Carbon + AntD) */}
        {draftStyle && (
          <section className="section-card">
            <div className="section-header">
              <h2 className="section-title">风格简卡 (4项)</h2>
              <button type="button" className="btn btn-xs" onClick={() => setStyleOpen((v) => !v)}>{styleOpen ? '收起' : '编辑'}</button>
            </div>
            <div className="field-grid-2" style={{ fontSize: 11 }}>
              <div>密度: <b>{draftStyle.density}</b></div>
              <div>栅格: <b className="tabular">{draftStyle.layoutGrid.columns}栏/{draftStyle.layoutGrid.gutterPx}px</b></div>
              <div>主色: <span className="tabular">{draftStyle.palette.primaryAccentHex}</span></div>
              <div>正文: <span className="tabular">{draftStyle.typography.bodyPt}pt</span></div>
            </div>
            {styleOpen && (
              <div className="field-row" style={{ borderTop: '1px solid var(--border-hairline)', paddingTop: 8, gap: 6 }}>
                <div className="field-grid-2">
                  <label className="field-row">
                    <span className="field-label">① 信息密度</span>
                    <select className="select" value={draftStyle.density} onChange={(e) => setDraftStyle({ ...draftStyle, density: e.target.value as DensityLevel })}>
                      <option value="high">high</option>
                      <option value="balanced">balanced</option>
                      <option value="spacious">spacious</option>
                    </select>
                  </label>
                  <label className="field-row">
                    <span className="field-label">② 主强调色</span>
                    <input className="input tabular" value={draftStyle.palette.primaryAccentHex} onChange={(e) => setDraftStyle({ ...draftStyle, palette: { ...draftStyle.palette, primaryAccentHex: e.target.value } })} />
                  </label>
                </div>
                <div className="field-grid-2">
                  <label className="field-row">
                    <span className="field-label">③ 字体族</span>
                    <input className="input" value={draftStyle.typography.fontFamily} onChange={(e) => setDraftStyle({ ...draftStyle, typography: { ...draftStyle.typography, fontFamily: e.target.value } })} />
                  </label>
                  <label className="field-row">
                    <span className="field-label">④ 栅栏数</span>
                    <select className="select" value={draftStyle.layoutGrid.columns} onChange={(e) => setDraftStyle({ ...draftStyle, layoutGrid: { ...draftStyle.layoutGrid, columns: Number(e.target.value) === 24 ? 24 : 16 } })}>
                      <option value={16}>16 栏 (Carbon)</option>
                      <option value={24}>24 栏 (AntD)</option>
                    </select>
                  </label>
                </div>
                <button type="button" className="btn btn-primary btn-xs" disabled={busy} onClick={() => void onSaveStyle(draftStyle)}>保存风格配置</button>
              </div>
            )}
          </section>
        )}

        {/* 3. Template (.pptx / .potx) Importer */}
        <section className="section-card">
          <div className="section-header">
            <h2 className="section-title">母版 (.pptx/.potx)</h2>
            {canPickNativeFile && (
              <button type="button" className="btn btn-xs" disabled={busy || !activeStreamId} onClick={() => void onImportTemplate()}>选择文件</button>
            )}
          </div>
          <div style={{ display: 'flex', gap: 4 }}>
            <input className="input" placeholder="输入母版绝对路径..." value={manualTplPath} onChange={(e) => setManualTplPath(e.target.value)} />
            <button type="button" className="btn btn-xs" disabled={busy || !activeStreamId || !manualTplPath.trim()} onClick={() => void onImportTemplate(manualTplPath.trim())}>导入</button>
          </div>
          {templateManifest && (
            <div style={{ fontSize: 11, display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div>版式 <b className="tabular">{templateManifest.layouts.length}</b> · 样张 <b className="tabular">{templateManifest.sampleSlides.length}</b></div>
              {templateManifest.hasCffFontRisk && <span className="badge badge-err">⚠ 检测到 CFF OTF 字体风险</span>}
            </div>
          )}
        </section>

        {/* 4. Slide Thumbnails with Overflow Traffic Lights */}
        <section className="section-card" style={{ flex: 1 }}>
          <div className="section-header">
            <h2 className="section-title">页面 ({deck?.slides.length ?? 0})</h2>
            <button type="button" className="btn btn-xs" disabled={busy || !deck} onClick={() => void onAddSlide()}>+ 加页</button>
          </div>
          <div className="slide-list">
            {(deck?.slides ?? []).map((slide, idx) => {
              const health = getSlideHealth(slide.slideId, lintReport);
              const overflowCount = lintReport?.overflows.filter((o) => o.slideId === slide.slideId && o.overflow_px > 0).length ?? 0;
              const pacing = pacingReport?.slides.find((p) => p.slideId === slide.slideId);
              const anchors = (morphLinks?.entries ?? []).flatMap((entry) =>
                entry.occurrences.filter((occ) => occ.slideId === slide.slideId).map((occ) => ({ entry, occ })),
              );
              return (
                <div
                  key={slide.slideId}
                  role="button"
                  tabIndex={0}
                  className={`slide-thumb ${slide.slideId === activeSlideId ? 'active' : ''}`}
                  onClick={() => onSelectSlide(slide.slideId)}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelectSlide(slide.slideId); } }}
                >
                  <div className="slide-thumb-head">
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontWeight: 600, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        <span className="tabular" style={{ marginRight: 6, color: 'var(--text-muted)' }}>{String(idx + 1).padStart(2, '0')}</span>
                        {slide.title || slide.slideId}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                        {slide.blocks.length} 区块{overflowCount > 0 ? ` · 溢框 ${overflowCount}` : ''}
                      </div>
                    </div>
                    <span className={`lamp lamp-${health}`} title={health === 'red' ? '存在溢框或硬错' : health === 'yellow' ? '存在碰撞或告警' : '布局洁净'} />
                  </div>
                  {pacing && (
                    <div className="thumb-pacing" title={pacing.hint ?? `答辩预估 ${Math.round(pacing.estimatedSeconds)}s`}>
                      <div className="pacing-track">
                        <div className={`pacing-fill pacing-${pacing.severity}`} style={{ width: `${Math.min(100, Math.round((pacing.estimatedSeconds / maxPacingSec) * 100))}%` }} />
                      </div>
                      <span className="tabular">{Math.round(pacing.estimatedSeconds)}s</span>
                    </div>
                  )}
                  {anchors.length > 0 && (
                    <div className="morph-capsule-row">
                      {anchors.map(({ entry, occ }) => (
                        <button
                          key={`${entry.morphId}:${occ.blockId}`}
                          type="button"
                          className={`morph-capsule ${activeMorphId === entry.morphId ? 'active' : ''}`}
                          style={{ borderColor: entry.colorHex }}
                          title={`!!${entry.morphId}${occ.partRole ? `__${occ.partRole}` : ''} (${entry.status}) · 点击定位 ${occ.blockId}`}
                          onClick={(e) => { e.stopPropagation(); onSelectMorphAnchor(slide.slideId, occ.blockId, entry.morphId); }}
                        >
                          <span className="morph-dot" style={{ background: entry.colorHex }} />
                          <span className="tabular">{entry.morphId}</span>
                          {entry.status !== 'paired' && <span>⚠</span>}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </aside>
  );
}
