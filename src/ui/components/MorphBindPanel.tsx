import { useEffect, useMemo, useState } from 'react';
import type { BlockIR, ChartMorphMode, DeckPatchOp, MorphEnterMode, SlideIR, TargetHost } from '../../types/ir.ts';
import type { MorphLinkEntry, MorphLinkReport, MorphTier } from '../../types/morph.ts';

export interface MorphBindPanelProps {
  readonly slide: SlideIR;
  readonly block: BlockIR;
  readonly morphLinks: MorphLinkReport | null;
  readonly busy: boolean;
  readonly onApplyPatches: (ops: readonly DeckPatchOp[], summary: string) => Promise<void>;
  readonly onExportSlice: (slideId: string) => Promise<void>;
}

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const STATUS_LABELS: Record<MorphLinkEntry['status'], string> = {
  paired: '跨页已配对',
  non_adjacent: '非相邻页（不触发）',
  orphan: '孤立单页锚点',
  degraded: '已标黄退化',
  unsupported: '不可平滑',
};

function resolveBlockTier(block: BlockIR): { readonly tier: MorphTier; readonly note: string } {
  if (block.kind === 'math') {
    return { tier: 'tier3_unsupported', note: 'OMML 公式为 Tier-3：禁加 !! 锚点，保持原生可编辑公式并平滑淡入。' };
  }
  if (block.kind === 'chart') {
    return block.chart?.morphMode === 'static_vector_morph'
      ? { tier: 'tier1_native', note: '静态矢量平滑：编译期拆解为命名矢量图元参与 Morph（不保留内置 Excel）。' }
      : { tier: 'tier3_unsupported', note: '原生图表默认 native_progressive（Tier-3）：拒入 !! 白名单以保内置工作表；如需平滑演变请显式切换为静态矢量。' };
  }
  if (block.kind === 'table') {
    return { tier: 'tier2_degraded', note: '表格为 Tier-2：若跨页行列结构变化，PowerPoint 会退化为淡入淡出。' };
  }
  if (block.kind === 'card') {
    return { tier: 'tier1_native', note: 'Tier-1 复合卡片：绑定 morphId 后编译期将选择性拍平拆组为 !!<morphId>__<partRole> 独立原子层。' };
  }
  return { tier: 'tier1_native', note: 'Tier-1 原生支持跨页 Morph 平滑切换（唯一 !! 锚点命名）。' };
}

export function MorphBindPanel(props: MorphBindPanelProps) {
  const { slide, block, morphLinks, busy, onApplyPatches, onExportSlice } = props;
  const [morphIdDraft, setMorphIdDraft] = useState(block.morphId ?? '');
  const [partRoleDraft, setPartRoleDraft] = useState(block.partRole ?? '');
  const [morphEnterDraft, setMorphEnterDraft] = useState<MorphEnterMode>(block.morphEnter ?? 'none');
  const [durationDraft, setDurationDraft] = useState(slide.morphDurationMs ?? 700);
  const [hostDraft, setHostDraft] = useState<TargetHost>(slide.targetHost ?? 'ppt365');
  const [idError, setIdError] = useState<string | null>(null);

  useEffect(() => {
    setMorphIdDraft(block.morphId ?? '');
    setPartRoleDraft(block.partRole ?? '');
    setMorphEnterDraft(block.morphEnter ?? 'none');
    setIdError(null);
  }, [block.blockId, block.morphId, block.partRole, block.morphEnter]);

  useEffect(() => {
    setDurationDraft(slide.morphDurationMs ?? 700);
    setHostDraft(slide.targetHost ?? 'ppt365');
  }, [slide.slideId, slide.morphDurationMs, slide.targetHost]);

  const { tier, note } = useMemo(() => resolveBlockTier(block), [block]);
  const tierLabel = tier === 'tier1_native' ? 'Tier-1 原生' : tier === 'tier2_degraded' ? 'Tier-2 易退化' : 'Tier-3 禁平滑';
  const currentLink = useMemo(
    () => (block.morphId ? morphLinks?.entries.find((e) => e.morphId === block.morphId) ?? null : null),
    [block.morphId, morphLinks],
  );
  const knownIds = useMemo(() => (morphLinks?.entries ?? []).map((e) => e.morphId), [morphLinks]);
  const chartMode: ChartMorphMode = block.chart?.morphMode ?? 'native_progressive';

  async function handleBind() {
    const mid = morphIdDraft.trim();
    const role = partRoleDraft.trim();
    if (!mid || !SAFE_ID_RE.test(mid)) { setIdError('morphId 需为字母/数字开头，仅含 ._-'); return; }
    if (role && !SAFE_ID_RE.test(role)) { setIdError('partRole 仅允许安全标识符'); return; }
    setIdError(null);
    await onApplyPatches([
      { op: 'morph_link', slideId: slide.slideId, blockId: block.blockId, morphId: mid, ...(role ? { partRole: role } : {}) },
      { op: 'block_patch', slideId: slide.slideId, blockId: block.blockId, patch: { morphEnter: morphEnterDraft } },
    ], `绑定 Morph !!${mid}${role ? `__${role}` : ''}`);
  }

  async function handleUnbind() {
    setIdError(null);
    await onApplyPatches([
      { op: 'morph_link', slideId: slide.slideId, blockId: block.blockId, morphId: null },
      { op: 'block_patch', slideId: slide.slideId, blockId: block.blockId, patch: { morphEnter: null } },
    ], `解绑 Morph ${block.blockId}`);
  }

  async function handleChartMode(nextMode: ChartMorphMode) {
    if (nextMode === chartMode) return;
    await onApplyPatches(
      [{ op: 'block_patch', slideId: slide.slideId, blockId: block.blockId, patch: { chart: { morphMode: nextMode } } }],
      `图表切换 ${nextMode === 'static_vector_morph' ? '静态矢量 Morph' : '原生可编辑'}`,
    );
  }

  async function handleApplySlideMorph() {
    const clamped = Math.max(100, Math.min(5000, Math.round(durationDraft || 700)));
    await onApplyPatches(
      [{ op: 'slide_patch', slideId: slide.slideId, patch: { morphDurationMs: clamped, targetHost: hostDraft } }],
      `更新页级 Morph (${clamped}ms / ${hostDraft})`,
    );
  }

  const showTierWarn = tier !== 'tier1_native' || hostDraft === 'wps' || (currentLink !== null && currentLink.status !== 'paired');

  return (
    <section className="section-card">
      <div className="section-header">
        <h2 className="section-title">跨页 Morph 锚点</h2>
        <span className={`badge ${tier === 'tier1_native' ? 'badge-ok' : 'badge-warn'}`}>{tierLabel}</span>
      </div>

      {currentLink && (
        <div className="morph-link-summary">
          <span className="morph-dot" style={{ background: currentLink.colorHex }} />
          <b className="tabular">!!{currentLink.morphId}</b>
          <span className={`badge ${currentLink.status === 'paired' ? 'badge-ok' : 'badge-warn'}`}>
            {STATUS_LABELS[currentLink.status]} ({currentLink.slideIds.length} 页)
          </span>
        </div>
      )}

      {block.kind === 'chart' && (
        <div className="field-row">
          <span className="field-label">原生 Chart 平滑策略（显式切换）</span>
          <div className="segmented-row">
            <button type="button" className={`btn btn-xs ${chartMode === 'native_progressive' ? 'btn-active' : ''}`} disabled={busy} onClick={() => void handleChartMode('native_progressive')}>
              原生可编辑 (默认)
            </button>
            <button type="button" className={`btn btn-xs ${chartMode === 'static_vector_morph' ? 'btn-active' : ''}`} disabled={busy} onClick={() => void handleChartMode('static_vector_morph')}>
              静态矢量 Morph
            </button>
          </div>
        </div>
      )}

      <div className="field-grid-2">
        <label className="field-row">
          <span className="field-label">跨页 morphId</span>
          <input className="input tabular" list="pptwf-morph-id-list" placeholder="如 hero-card" value={morphIdDraft} onChange={(e) => setMorphIdDraft(e.target.value)} />
          <datalist id="pptwf-morph-id-list">{knownIds.map((id) => <option key={id} value={id} />)}</datalist>
        </label>
        <label className="field-row">
          <span className="field-label">子部件 partRole</span>
          <input className="input tabular" placeholder="可选 title / body" value={partRoleDraft} onChange={(e) => setPartRoleDraft(e.target.value)} />
        </label>
      </div>

      <label className="field-row">
        <span className="field-label">新块入场方式 (morphEnter)</span>
        <select className="select" value={morphEnterDraft} onChange={(e) => setMorphEnterDraft(e.target.value as MorphEnterMode)}>
          <option value="none">none · 常规平滑出现</option>
          <option value="ghost">ghost · 前页零透明幽灵锚点入场</option>
        </select>
      </label>

      {idError && <div className="badge badge-err">{idError}</div>}

      <div className="field-grid-2">
        <button type="button" className="btn btn-primary btn-xs" disabled={busy || !morphIdDraft.trim()} onClick={() => void handleBind()}>
          {block.morphId ? '更新锚点' : '绑定锚点'}
        </button>
        <button type="button" className="btn btn-xs" disabled={busy || !block.morphId} onClick={() => void handleUnbind()}>解绑</button>
      </div>

      {showTierWarn ? (
        <div className="callout-warn">
          <b>⚠ 退化 / 兼容性预警：</b>{note}
          {hostDraft === 'wps' && <div>· WPS 宿主会回退部分 Morph 为淡入淡出。</div>}
          {currentLink?.status === 'orphan' && <div>· 仅本页存在，请在相邻页绑定同名 morphId。</div>}
          {currentLink?.warnings.map((w, i) => <div key={i}>· {w}</div>)}
        </div>
      ) : (
        <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{note}</div>
      )}

      <div className="field-row" style={{ borderTop: '1px solid var(--border-hairline)', paddingTop: 8 }}>
        <span className="field-label">页级切换时长 & 目标宿主</span>
        <div className="field-grid-2">
          <input type="number" className="input tabular" min={100} max={5000} step={50} value={durationDraft} onChange={(e) => setDurationDraft(Number(e.target.value))} />
          <select className="select" value={hostDraft} onChange={(e) => setHostDraft(e.target.value as TargetHost)}>
            <option value="ppt365">PowerPoint 365</option>
            <option value="wps">WPS Office</option>
            <option value="generic">通用宿主</option>
          </select>
        </div>
        <button type="button" className="btn btn-xs" disabled={busy} onClick={() => void handleApplySlideMorph()}>
          保存页级时长 ({durationDraft}ms)
        </button>
      </div>

      <button type="button" className="btn btn-active" disabled={busy} onClick={() => void onExportSlice(slide.slideId)} title="仅编译相邻 2–3 页切片并走 OOXML 消毒，唤起本机 PowerPoint 真机预览">
        ▶ 导出相邻 2–3 页本机 PPT 预览
      </button>
    </section>
  );
}
