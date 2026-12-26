import { useEffect, useState } from 'react';
import type { SlideIR } from '../../types/ir.ts';
import type { ExemplarSlide } from '../../types/morph.ts';

export interface ExemplarDrawerProps {
  readonly open: boolean;
  readonly streamId: string | null;
  readonly activeSlide: SlideIR | null;
  readonly exemplars: readonly ExemplarSlide[];
  readonly busy: boolean;
  readonly onSaveCurrent: (input: { readonly title: string; readonly tags: readonly string[] }) => Promise<void>;
  readonly onDelete: (exemplarId: string) => Promise<void>;
  readonly onApply: (exemplarId: string) => Promise<void>;
  readonly onClose: () => void;
}

function summarizeKinds(slide: SlideIR): string {
  const counts = new Map<string, number>();
  for (const blk of slide.blocks) counts.set(blk.kind, (counts.get(blk.kind) ?? 0) + 1);
  return [...counts.entries()].map(([k, n]) => `${k}×${n}`).join(' · ') || '空版式';
}

export function ExemplarDrawer(props: ExemplarDrawerProps) {
  const { open, streamId, activeSlide, exemplars, busy, onSaveCurrent, onDelete, onApply, onClose } = props;
  const [titleDraft, setTitleDraft] = useState('');
  const [tagsDraft, setTagsDraft] = useState('');

  useEffect(() => {
    if (open && activeSlide) {
      setTitleDraft(activeSlide.title || activeSlide.slideId);
    }
  }, [open, activeSlide]);

  if (!open) return null;

  async function handleSave() {
    const title = titleDraft.trim() || activeSlide?.title || '未命名范式页';
    const tags = tagsDraft
      .split(/[,，\s]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    await onSaveCurrent({ title, tags });
    setTagsDraft('');
  }

  return (
    <div className="snapshot-drawer exemplar-drawer" role="region" aria-label="范式页收藏库">
      <div className="section-header">
        <h2 className="section-title">本流范式库 ({exemplars.length})</h2>
        <button type="button" className="btn btn-xs" onClick={onClose}>关闭</button>
      </div>

      {/* Save Current Satisfactory Slide */}
      <section className="section-card">
        <div className="section-header">
          <span className="field-label">一键收藏当前页为本流范式</span>
          {streamId && <span className="badge badge-info">{streamId}</span>}
        </div>
        {activeSlide ? (
          <>
            <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
              源页面：<b className="tabular">{activeSlide.slideId}</b> · {activeSlide.blocks.length} 区块 ({summarizeKinds(activeSlide)})
            </div>
            <input
              className="input"
              placeholder="范式标题（如 消融实验左图右公式）"
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
            />
            <input
              className="input"
              placeholder="标签（逗号分隔，如 双栏, 图表, 答辩）"
              value={tagsDraft}
              onChange={(e) => setTagsDraft(e.target.value)}
            />
            <button
              type="button"
              className="btn btn-primary btn-xs"
              disabled={busy || !streamId}
              onClick={() => void handleSave()}
            >
              ★ 收藏当前页到范式库
            </button>
          </>
        ) : (
          <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>请先选中一页幻灯片后再收藏。</div>
        )}
      </section>

      {/* Saved Exemplars List */}
      {exemplars.length === 0 ? (
        <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '8px 2px' }}>
          当前工作流暂无收藏范式，可将满意页面存入此处以便一键复用。
        </div>
      ) : (
        exemplars.map((ex) => (
          <div key={ex.exemplarId} className="section-card">
            <div className="section-header">
              <b style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {ex.title}
              </b>
              <span className="tabular" style={{ fontSize: 11, color: 'var(--text-muted)' }}>{ex.blockCount} 块</span>
            </div>
            <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
              {summarizeKinds(ex.slide)} · {ex.createdAt.slice(0, 10)}
            </div>
            {ex.tags.length > 0 && (
              <div className="tag-row">
                {ex.tags.map((tag) => <span key={tag} className="badge badge-info">{tag}</span>)}
              </div>
            )}
            <div className="field-grid-2">
              <button
                type="button"
                className="btn btn-primary btn-xs"
                disabled={busy}
                onClick={() => void onApply(ex.exemplarId)}
              >
                + 插入复用
              </button>
              <button
                type="button"
                className="btn btn-danger btn-xs"
                disabled={busy}
                onClick={() => void onDelete(ex.exemplarId)}
              >
                删除
              </button>
            </div>
          </div>
        ))
      )}
    </div>
  );
}
