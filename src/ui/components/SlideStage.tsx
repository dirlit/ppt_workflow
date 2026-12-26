import { useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { DEFAULT_CANVAS_16_9 } from '../../types/ir.ts';
import type { BBoxEntry, CanvasSize, LintReport, LockConflict, LockResolution, SlideIR } from '../../types/ir.ts';
import {
  buildOverlayNodes, normalizeRect, resolveHoldToPeek,
  selectByMarquee, selectOnAltClick, selectOnClick, selectOnDoubleClick,
} from '../overlay-hit.ts';
import type { PeekFrame, PointPx, SelectionState } from '../overlay-hit.ts';

export interface SlideStageProps {
  readonly slide: SlideIR | null;
  readonly canvas?: CanvasSize;
  readonly currentFrame: PeekFrame | null;
  readonly previousFrame: PeekFrame | null;
  readonly changedBlockIds: readonly string[];
  readonly measuredBBoxes?: readonly BBoxEntry[];
  readonly lintReport: LintReport | null;
  readonly selection: SelectionState;
  readonly presentMode: boolean;
  readonly busy: boolean;
  readonly lockConflict: LockConflict | null;
  readonly onSelectionChange: (next: SelectionState) => void;
  readonly onInlineAiInstruct: (instruction: string, blockIds: readonly string[]) => Promise<void>;
  readonly onResolveLockConflict: (resolution: LockResolution) => Promise<void>;
}

const MIN_DRAG_PX = 6;
const EMPTY_HTML = '<!doctype html><html><body style="margin:0;display:flex;align-items:center;justify-content:center;height:100vh;font-family:sans-serif;color:#6f6f6f;background:#fff;">等待渲染单页预览...</body></html>';

export function SlideStage(props: SlideStageProps) {
  const {
    slide, canvas = DEFAULT_CANVAS_16_9, currentFrame, previousFrame, changedBlockIds,
    measuredBBoxes, lintReport, selection, presentMode, busy, lockConflict,
    onSelectionChange, onInlineAiInstruct, onResolveLockConflict,
  } = props;

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [zoom, setZoom] = useState(0.72);
  const [autoFit, setAutoFit] = useState(true);
  const [isPeeking, setIsPeeking] = useState(false);
  const [dragStart, setDragStart] = useState<PointPx | null>(null);
  const [dragEnd, setDragEnd] = useState<PointPx | null>(null);
  const [inlinePrompt, setInlinePrompt] = useState('');

  useEffect(() => {
    if (!autoFit || !viewportRef.current) return;
    const measure = () => {
      const el = viewportRef.current;
      if (!el) return;
      const fit = Math.min(Math.max(320, el.clientWidth - 48) / canvas.widthPx, Math.max(200, el.clientHeight - 48) / canvas.heightPx, 1.25);
      setZoom(Math.max(0.25, Math.round(fit * 100) / 100));
    };
    measure();
    const obs = new ResizeObserver(measure);
    obs.observe(viewportRef.current);
    return () => obs.disconnect();
  }, [autoFit, canvas.widthPx, canvas.heightPx, presentMode]);

  const nodes = useMemo(() => buildOverlayNodes(slide?.blocks ?? [], measuredBBoxes, canvas), [slide, measuredBBoxes, canvas]);
  const fallbackFrame = useMemo<PeekFrame>(() => ({ slideId: slide?.slideId ?? 'empty', html: EMPTY_HTML }), [slide?.slideId]);
  const peekState = useMemo(() => resolveHoldToPeek({
    isPeeking, currentFrame: currentFrame ?? fallbackFrame, previousFrame, changedBlockIds, nodes,
  }), [isPeeking, currentFrame, fallbackFrame, previousFrame, changedBlockIds, nodes]);

  const slideOverflows = useMemo(() => {
    const map = new Map<string, number>();
    if (!slide || !lintReport) return map;
    for (const o of lintReport.overflows) {
      if (o.slideId === slide.slideId && o.overflow_px > 0) map.set(o.blockId, Math.ceil(o.overflow_px));
    }
    return map;
  }, [slide, lintReport]);

  const selectedSet = useMemo(() => new Set(selection.selectedBlockIds), [selection.selectedBlockIds]);
  const changedSet = useMemo(() => new Set(peekState.changedBlockIds), [peekState.changedBlockIds]);
  const activeNode = useMemo(() => nodes.find((n) => n.blockId === selection.activeBlockId) ?? null, [nodes, selection.activeBlockId]);

  function toCanvasPoint(e: ReactMouseEvent<SVGSVGElement>): PointPx {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: (e.clientX - rect.left) / zoom, y: (e.clientY - rect.top) / zoom };
  }

  function handleMouseDown(e: ReactMouseEvent<SVGSVGElement>) {
    if (presentMode || e.button !== 0) return;
    const pt = toCanvasPoint(e);
    setDragStart(pt);
    setDragEnd(pt);
  }

  function handleMouseUp(e: ReactMouseEvent<SVGSVGElement>) {
    if (!dragStart) return;
    const endPt = toCanvasPoint(e);
    const dragged = Math.abs(endPt.x - dragStart.x) >= MIN_DRAG_PX || Math.abs(endPt.y - dragStart.y) >= MIN_DRAG_PX;
    const startPt = dragStart;
    setDragStart(null);
    setDragEnd(null);
    if (dragged) onSelectionChange(selectByMarquee(nodes, startPt, endPt, selection));
    else if (e.altKey) onSelectionChange(selectOnAltClick(nodes, endPt, selection));
    else onSelectionChange(selectOnClick(nodes, endPt, selection));
  }

  const marqueeRect = dragStart && dragEnd ? normalizeRect(dragStart, dragEnd) : null;
  const scaledW = Math.round(canvas.widthPx * zoom);
  const scaledH = Math.round(canvas.heightPx * zoom);

  async function submitInlineAi() {
    const trimmed = inlinePrompt.trim();
    if (!trimmed || selection.selectedBlockIds.length === 0) return;
    await onInlineAiInstruct(trimmed, selection.selectedBlockIds);
    setInlinePrompt('');
  }

  return (
    <main className="stage-pane">
      <div className="stage-subbar">
        <div className="breadcrumbs">
          <button type="button" className="btn btn-xs" onClick={() => onSelectionChange({ selectedBlockIds: [], activeBlockId: null, drillParentId: null, breadcrumbs: [] })}>
            {slide?.title || slide?.slideId || '无页面'}
          </button>
          {selection.breadcrumbs.map((crumb, idx) => (
            <span key={crumb.blockId} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span>/</span>
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => onSelectionChange({ selectedBlockIds: [crumb.blockId], activeBlockId: crumb.blockId, drillParentId: null, breadcrumbs: selection.breadcrumbs.slice(0, idx + 1) })}
              >
                {crumb.locked ? '🔒 ' : ''}{crumb.label}
              </button>
            </span>
          ))}
        </div>
        <div className="topbar-group">
          <button
            type="button"
            className={`btn btn-xs ${peekState.isPeeking ? 'btn-active' : ''}`}
            disabled={!previousFrame}
            title="按住瞬切改前画面并高亮变更块"
            onMouseDown={() => setIsPeeking(true)}
            onMouseUp={() => setIsPeeking(false)}
            onMouseLeave={() => setIsPeeking(false)}
          >
            {peekState.isPeeking ? '正在对比改前' : '按住看改前'}
          </button>
          <button type="button" className="btn btn-xs" onClick={() => { setAutoFit(false); setZoom((z) => Math.max(0.25, +(z - 0.1).toFixed(2))); }}>-</button>
          <span className="tabular" style={{ fontSize: 11, minWidth: 40, textAlign: 'center' }}>{Math.round(zoom * 100)}%</span>
          <button type="button" className="btn btn-xs" onClick={() => { setAutoFit(false); setZoom((z) => Math.min(1.8, +(z + 0.1).toFixed(2))); }}>+</button>
          <button type="button" className={`btn btn-xs ${autoFit ? 'btn-active' : ''}`} onClick={() => setAutoFit(true)}>适配</button>
        </div>
      </div>

      <div className="stage-viewport" ref={viewportRef}>
        <div className="stage-scaler-wrap" style={{ width: scaledW, height: scaledH }}>
          <div className="stage-canvas" style={{ width: canvas.widthPx, height: canvas.heightPx, transform: `scale(${zoom})` }}>
            <iframe
              className="stage-iframe"
              title="slide-readonly-preview"
              sandbox="allow-same-origin"
              style={{ pointerEvents: 'none', width: canvas.widthPx, height: canvas.heightPx }}
              srcDoc={peekState.activeFrame.html}
            />
            {!presentMode && (
              <svg
                className="stage-overlay-svg"
                viewBox={`0 0 ${canvas.widthPx} ${canvas.heightPx}`}
                onMouseDown={handleMouseDown}
                onMouseMove={(e) => { if (dragStart) setDragEnd(toCanvasPoint(e)); }}
                onMouseUp={handleMouseUp}
                onDoubleClick={(e) => { if (!presentMode) onSelectionChange(selectOnDoubleClick(nodes, toCanvasPoint(e), selection)); }}
              >
                {nodes.map((node) => {
                  const isSelected = selectedSet.has(node.blockId);
                  const isDrillParent = selection.drillParentId === node.blockId;
                  const overflowPx = slideOverflows.get(node.blockId);
                  const isChanged = changedSet.has(node.blockId);
                  if (!(node.depth === 0 || node.parentBlockId === selection.drillParentId || isSelected || overflowPx !== undefined || isChanged)) {
                    return null;
                  }
                  const stroke = overflowPx ? '#DA1E28' : isSelected ? '#0F62FE' : node.locked ? '#8A3FFC' : isChanged ? '#B28600' : isDrillParent ? '#0F62FE' : 'rgba(15, 98, 254, 0.18)';
                  const dash = overflowPx ? '6 4' : isDrillParent ? '4 3' : isChanged && !isSelected ? '5 3' : undefined;
                  const fill = isSelected ? 'rgba(15, 98, 254, 0.08)' : peekState.isPeeking && isChanged ? 'rgba(178, 134, 0, 0.16)' : 'transparent';
                  return (
                    <g key={node.blockId}>
                      <rect x={node.bbox.x} y={node.bbox.y} width={node.bbox.w} height={node.bbox.h} fill={fill} stroke={stroke} strokeWidth={isSelected || overflowPx ? 2.5 : 1.5} strokeDasharray={dash} />
                      {node.locked && (
                        <g transform={`translate(${node.bbox.x + node.bbox.w - 22}, ${node.bbox.y + 4})`}>
                          <rect width={18} height={18} rx={2} fill="#8A3FFC" />
                          <text x={9} y={13} textAnchor="middle" fill="#FFFFFF" fontSize={11}>🔒</text>
                        </g>
                      )}
                      {overflowPx !== undefined && (
                        <g transform={`translate(${node.bbox.x}, ${Math.max(0, node.bbox.y - 20)})`}>
                          <rect width={84} height={18} rx={2} fill="#DA1E28" />
                          <text x={42} y={13} textAnchor="middle" fill="#FFFFFF" fontSize={11} fontWeight={600}>溢框 +{overflowPx}px</text>
                        </g>
                      )}
                    </g>
                  );
                })}
                {marqueeRect && (marqueeRect.w >= MIN_DRAG_PX || marqueeRect.h >= MIN_DRAG_PX) && (
                  <rect x={marqueeRect.x} y={marqueeRect.y} width={marqueeRect.w} height={marqueeRect.h} fill="rgba(15, 98, 254, 0.12)" stroke="#0F62FE" strokeWidth={1.5} strokeDasharray="4 3" />
                )}
              </svg>
            )}
          </div>

          {!presentMode && !peekState.isPeeking && activeNode && (
            <div
              className="floating-bubble"
              style={{
                left: Math.min(Math.max(8, activeNode.bbox.x * zoom), Math.max(8, scaledW - 348)),
                top: Math.min(Math.max(8, (activeNode.bbox.y + activeNode.bbox.h) * zoom + 8), Math.max(8, scaledH - 86)),
              }}
            >
              <div className="section-header">
                <span className="field-label">就地 AI 批注 · {selection.selectedBlockIds.join(', ')}</span>
                <span className="badge badge-info">{activeNode.kind}</span>
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  className="input"
                  placeholder="例：精简为3条结论 / 改折线图 / 调小字号防溢框"
                  value={inlinePrompt}
                  disabled={busy}
                  onChange={(e) => setInlinePrompt(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') void submitInlineAi(); }}
                />
                <button type="button" className="btn btn-primary btn-xs" disabled={busy || !inlinePrompt.trim()} onClick={() => void submitInlineAi()}>改稿</button>
              </div>
            </div>
          )}
        </div>
      </div>

      {lockConflict && (
        <div className="conflict-bar">
          <div><b>🔒 硬锁冲突 ({lockConflict.lockedBlockId})</b>：{lockConflict.message}</div>
          <div className="topbar-group">
            {lockConflict.resolutions.map((res) => (
              <button
                key={res}
                type="button"
                className={`btn btn-xs ${res === 'cancel' ? '' : res === 'unlock_temp' ? 'btn-danger' : 'btn-primary'}`}
                disabled={busy}
                onClick={() => void onResolveLockConflict(res)}
              >
                {res === 'shrink_target' ? '自动避让收缩' : res === 'unlock_temp' ? '临时解锁执行' : '取消'}
              </button>
            ))}
          </div>
        </div>
      )}
    </main>
  );
}
