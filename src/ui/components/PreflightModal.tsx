import { useEffect, useState } from 'react';
import type { TargetHost } from '../../types/ir.ts';
import type { PreflightDimension, PreflightReport, PreflightSeverity } from '../../types/morph.ts';

export interface PreflightModalProps {
  readonly open: boolean;
  readonly report: PreflightReport | null;
  readonly loading: boolean;
  readonly exporting: boolean;
  readonly budgetSeconds: number;
  readonly targetHost: TargetHost;
  readonly onBudgetChange: (seconds: number) => void;
  readonly onTargetHostChange: (host: TargetHost) => void;
  readonly onRefresh: (budgetSeconds: number, targetHost: TargetHost) => Promise<void>;
  readonly onConfirmExport: () => Promise<void>;
  readonly onClose: () => void;
  readonly onJumpSlide?: (slideId: string) => void;
}

const DIM_LABELS: Record<PreflightDimension, string> = {
  layout: '① 版式溢框',
  fonts: '② 字体嵌入',
  morph: '③ 跨页 Morph',
  citations: '④ 科研溯源',
  pacing: '⑤ 答辩计时',
  template: '⑥ 母版体检',
};

const BUDGET_PRESETS = [180, 300, 480, 600] as const;

function lampClass(sev: PreflightSeverity): string {
  if (sev === 'error') return 'lamp-red';
  if (sev === 'warn') return 'lamp-yellow';
  return 'lamp-green';
}

function badgeClass(sev: PreflightSeverity): string {
  if (sev === 'error') return 'badge-err';
  if (sev === 'warn') return 'badge-warn';
  return 'badge-ok';
}

function sevText(sev: PreflightSeverity): string {
  if (sev === 'error') return '红灯阻断';
  if (sev === 'warn') return '黄灯预警';
  return '绿灯通过';
}

function fmtSeconds(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return m > 0 ? `${m}m${String(s).padStart(2, '0')}s` : `${s}s`;
}

export function PreflightModal(props: PreflightModalProps) {
  const {
    open, report, loading, exporting, budgetSeconds, targetHost,
    onBudgetChange, onTargetHostChange, onRefresh, onConfirmExport, onClose, onJumpSlide,
  } = props;
  const [draftBudget, setDraftBudget] = useState(budgetSeconds);

  useEffect(() => { setDraftBudget(budgetSeconds); }, [budgetSeconds]);

  if (!open) return null;

  const maxSlideSec = Math.max(
    1,
    ...(report?.pacing.slides.map((s) => s.estimatedSeconds) ?? [60]),
  );

  function applyBudget(nextSec: number) {
    const clamped = Math.max(30, Math.min(7200, Math.round(nextSec || 300)));
    setDraftBudget(clamped);
    onBudgetChange(clamped);
    void onRefresh(clamped, targetHost);
  }

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="导出前科研体检单">
      <div className="modal-panel">
        <header className="modal-header">
          <div className="topbar-group">
            <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>导出前真机科研体检单</h2>
            {report && (
              <span className={`badge ${badgeClass(report.severity)}`}>
                <span className={`lamp ${lampClass(report.severity)}`} />
                {sevText(report.severity)} · 错 {report.errorCount} / 警 {report.warnCount} / 过 {report.passCount}
              </span>
            )}
          </div>
          <button type="button" className="btn btn-xs" onClick={onClose}>关闭</button>
        </header>

        <div className="modal-toolbar">
          <div className="topbar-group">
            <span className="field-label">答辩总预算 (秒)</span>
            <input
              type="number"
              className="input tabular"
              style={{ width: 84 }}
              min={30}
              max={7200}
              step={30}
              value={draftBudget}
              onChange={(e) => setDraftBudget(Number(e.target.value))}
              onBlur={() => { if (draftBudget !== budgetSeconds) applyBudget(draftBudget); }}
            />
            {BUDGET_PRESETS.map((sec) => (
              <button
                key={sec}
                type="button"
                className={`btn btn-xs tabular ${budgetSeconds === sec ? 'btn-active' : ''}`}
                disabled={loading}
                onClick={() => applyBudget(sec)}
              >
                {sec}s
              </button>
            ))}
          </div>
          <div className="topbar-group">
            <select
              className="select"
              style={{ width: 136 }}
              value={targetHost}
              disabled={loading}
              onChange={(e) => {
                const host = e.target.value as TargetHost;
                onTargetHostChange(host);
                void onRefresh(draftBudget, host);
              }}
            >
              <option value="ppt365">PowerPoint 365</option>
              <option value="wps">WPS Office</option>
              <option value="generic">通用演示宿主</option>
            </select>
            <button type="button" className="btn btn-xs" disabled={loading} onClick={() => void onRefresh(draftBudget, targetHost)}>
              {loading ? '体检中...' : '重新体检'}
            </button>
          </div>
        </div>

        <div className="modal-body">
          {!report ? (
            <div className="section-card" style={{ textAlign: 'center', padding: 24, color: 'var(--text-secondary)' }}>
              {loading ? '正在执行 6 维真机科研体检...' : '点击「重新体检」生成 6 维报告。'}
            </div>
          ) : (
            <>
              {/* 6-Dimension Traffic Light Grid */}
              <div className="preflight-grid">
                {report.checks.map((item) => (
                  <div key={item.id} className={`preflight-card preflight-${item.severity}`}>
                    <div className="section-header">
                      <span className="field-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <span className={`lamp ${lampClass(item.severity)}`} />
                        {DIM_LABELS[item.dimension]}
                      </span>
                      <span className={`badge ${badgeClass(item.severity)}`}>{sevText(item.severity)}</span>
                    </div>
                    <div style={{ fontWeight: 600, fontSize: 12 }}>{item.title}</div>
                    <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{item.summary}</div>
                    {item.details.length > 0 && (
                      <ul className="preflight-detail-list">
                        {item.details.slice(0, 3).map((d, idx) => <li key={idx}>{d}</li>)}
                      </ul>
                    )}
                  </div>
                ))}
              </div>

              {/* CFF .otf Font Risk Alert */}
              {(report.cffFonts.length > 0 || report.templateHasCffRisk) && (
                <div className="callout-err">
                  <b>⛔ CFF (.otf) 字体不可嵌入告警：</b>
                  检测到 PostScript/CFF 轮廓字体（{report.cffFonts.join(', ') || '母版内嵌 CFF'}）。Windows PowerPoint 无法可靠嵌入 `.otf`，异机放映将发生替换与行高漂移，建议切换为 TrueType (`.ttf`) 字体（如 Microsoft YaHei / Noto Sans SC / Calibri）。
                </div>
              )}

              {/* Honest Disclosure of Flattened Cards */}
              {report.flattenedCardIds.length > 0 && (
                <div className="callout-warn">
                  <b>ℹ 已拍平拆组卡片诚实说明：</b>
                  为支持跨页 Morph 原生平滑过渡，以下绑定 `morphId` 的复合卡片在导出 `.pptx` 时已选择性拍平拆组为顶层独立命名图层：
                  <span className="tabular" style={{ marginLeft: 4 }}>{report.flattenedCardIds.join(', ')}</span>。
                  未绑定 `morphId` 的普通卡片保持原结构不拆组。
                </div>
              )}

              {/* Per-Slide Pacing Budget Progress Bars */}
              <section className="section-card">
                <div className="section-header">
                  <h3 className="section-title">答辩逐页讲演时长估算</h3>
                  <span className={`badge ${badgeClass(report.pacing.severity)} tabular`}>
                    预估 {fmtSeconds(report.pacing.totalEstimatedSeconds)} / 预算 {fmtSeconds(report.pacing.budgetSeconds ?? budgetSeconds)}
                    {report.pacing.utilizationRatio !== undefined ? ` (${Math.round(report.pacing.utilizationRatio * 100)}%)` : ''}
                  </span>
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{report.pacing.summary}</div>
                <div className="pacing-list">
                  {report.pacing.slides.map((s) => {
                    const pct = Math.min(100, Math.round((s.estimatedSeconds / maxSlideSec) * 100));
                    return (
                      <button
                        key={s.slideId}
                        type="button"
                        className="pacing-row"
                        onClick={() => { onJumpSlide?.(s.slideId); onClose(); }}
                        title={s.hint ?? `${s.title} (${s.estimatedSeconds}s)`}
                      >
                        <span className="tabular" style={{ width: 24, color: 'var(--text-muted)' }}>
                          {String(s.slideIndex + 1).padStart(2, '0')}
                        </span>
                        <span className="pacing-title">{s.title || s.slideId}</span>
                        <div className="pacing-track">
                          <div className={`pacing-fill pacing-${s.severity}`} style={{ width: `${pct}%` }} />
                        </div>
                        <span className="tabular" style={{ width: 42, textAlign: 'right', fontWeight: 600 }}>
                          {Math.round(s.estimatedSeconds)}s
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>
            </>
          )}
        </div>

        <footer className="modal-footer">
          <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
            {report ? (
              <>
                科研溯源覆盖：<b className="tabular">{report.citationCoverage.citedBlocks}/{report.citationCoverage.totalResearchBlocks}</b>
                {' · '}Morph 链路：<b className="tabular">{report.morphLinks.pairedCount}</b> 配对
                {report.morphLinks.orphanMorphIds.length > 0 ? ` / ${report.morphLinks.orphanMorphIds.length} 孤立` : ''}
              </>
            ) : '等待体检结果'}
          </div>
          <div className="topbar-group">
            <button type="button" className="btn" onClick={onClose}>返回修改</button>
            <button
              type="button"
              className={`btn ${report && report.errorCount > 0 ? 'btn-danger' : 'btn-primary'}`}
              disabled={exporting || loading}
              onClick={() => void onConfirmExport()}
            >
              {exporting ? '导出中...' : report && report.errorCount > 0 ? '仍存在红灯 · 确认导出 .pptx' : '确认导出 .pptx'}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
