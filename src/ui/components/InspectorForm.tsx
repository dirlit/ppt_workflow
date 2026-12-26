import { useEffect, useMemo, useState } from 'react';
import katex from 'katex';
import type { BlockIR, ChartKind, DeckPatchOp, ShapePreset, SlideIR, SourceRef } from '../../types/ir.ts';
import type { MorphLinkReport } from '../../types/morph.ts';
import { MorphBindPanel } from './MorphBindPanel.tsx';

export type ByokProviderChoice = 'openai' | 'gemini' | 'anthropic';

export interface InMemoryByokState {
  readonly provider: ByokProviderChoice;
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKey: string;
}

export interface InspectorFormProps {
  readonly slide: SlideIR | null;
  readonly selectedBlock: BlockIR | null;
  readonly morphLinks: MorphLinkReport | null;
  readonly byok: InMemoryByokState;
  readonly busy: boolean;
  readonly onByokChange: (next: InMemoryByokState) => void;
  readonly onApplyPatches: (ops: readonly DeckPatchOp[], summary: string) => Promise<void>;
  readonly onGlobalAiInstruct: (instruction: string) => Promise<void>;
  readonly onExportSlice: (slideId: string) => Promise<void>;
}

const DEFAULT_MODELS: Record<ByokProviderChoice, string> = {
  openai: 'gpt-4o-mini',
  gemini: 'gemini-2.5-flash',
  anthropic: 'claude-3-5-sonnet-latest',
};

function computeTwoColOps(slide: SlideIR, ratio: '4:6' | '5:5' | '6:4' | 'swap'): readonly DeckPatchOp[] {
  const candidates = slide.blocks.filter((b) => b.bbox.y >= 110);
  if (candidates.length < 2) return [];
  const [left, right] = [...candidates].sort((a, b) => a.bbox.x - b.bbox.x);
  if (ratio === 'swap') {
    return [
      { op: 'block_patch', slideId: slide.slideId, blockId: left.blockId, patch: { bbox: right.bbox } },
      { op: 'block_patch', slideId: slide.slideId, blockId: right.blockId, patch: { bbox: left.bbox } },
    ];
  }
  const margin = 48;
  const gutter = 32;
  const usableW = 1280 - margin * 2 - gutter;
  const leftW = Math.round((usableW * (ratio === '4:6' ? 0.4 : ratio === '6:4' ? 0.6 : 0.5)) / 8) * 8;
  const topY = Math.min(left.bbox.y, right.bbox.y);
  const sharedH = Math.max(left.bbox.h, right.bbox.h);
  return [
    { op: 'block_patch', slideId: slide.slideId, blockId: left.blockId, patch: { bbox: { x: margin, y: topY, w: leftW, h: sharedH } } },
    { op: 'block_patch', slideId: slide.slideId, blockId: right.blockId, patch: { bbox: { x: margin + leftW + gutter, y: topY, w: usableW - leftW, h: sharedH } } },
  ];
}

export function InspectorForm(props: InspectorFormProps) {
  const { slide, selectedBlock, morphLinks, byok, busy, onByokChange, onApplyPatches, onGlobalAiInstruct, onExportSlice } = props;
  const [globalPrompt, setGlobalPrompt] = useState('');
  const [notesDraft, setNotesDraft] = useState('');
  const [textDraft, setTextDraft] = useState('');
  const [fontSizeDraft, setFontSizeDraft] = useState(16);
  const [latexDraft, setLatexDraft] = useState('');
  const [displayMath, setDisplayMath] = useState(true);
  const [chartKind, setChartKind] = useState<ChartKind>('bar');
  const [chartTitle, setChartTitle] = useState('');
  const [chartCats, setChartCats] = useState('');
  const [chartSeries, setChartSeries] = useState<Array<{ name: string; values: string; colorHex: string }>>([]);
  const [tableHeaders, setTableHeaders] = useState<string[]>([]);
  const [tableRows, setTableRows] = useState<string[][]>([]);
  const [svgDraft, setSvgDraft] = useState('');
  const [shapePreset, setShapePreset] = useState<ShapePreset>('rect');
  const [shapeFill, setShapeFill] = useState('#F4F4F4');
  const [srcUri, setSrcUri] = useState('');
  const [srcLabel, setSrcLabel] = useState('');
  const [srcPage, setSrcPage] = useState('');

  useEffect(() => { setNotesDraft(slide?.speakerNotes ?? ''); }, [slide?.slideId, slide?.speakerNotes]);
  useEffect(() => {
    if (!selectedBlock) return;
    setTextDraft(selectedBlock.text?.value ?? '');
    setFontSizeDraft(selectedBlock.text?.fontSizePt ?? selectedBlock.math?.fontSizePt ?? 16);
    setLatexDraft(selectedBlock.math?.latex ?? '');
    setDisplayMath(selectedBlock.math?.displayMode ?? true);
    setChartKind(selectedBlock.chart?.chartKind ?? 'bar');
    setChartTitle(selectedBlock.chart?.title ?? '');
    setChartCats((selectedBlock.chart?.categories ?? []).join(', '));
    setChartSeries((selectedBlock.chart?.series ?? []).map((s) => ({
      name: s.name, values: s.values.join(', '), colorHex: s.colorHex ?? '#0F62FE',
    })));
    setTableHeaders([...(selectedBlock.table?.headers ?? [])]);
    setTableRows((selectedBlock.table?.rows ?? []).map((r) => [...r]));
    setSvgDraft(selectedBlock.svg?.svgXml ?? '');
    setShapePreset(selectedBlock.shape?.preset ?? 'rect');
    setShapeFill(selectedBlock.shape?.fillHex ?? '#F4F4F4');
    setSrcUri(selectedBlock.sourceRef?.uri ?? '');
    setSrcLabel(selectedBlock.sourceRef?.label ?? '');
    setSrcPage(selectedBlock.sourceRef?.page !== undefined ? String(selectedBlock.sourceRef.page) : '');
  }, [selectedBlock]);

  const katexHtml = useMemo(
    () => (latexDraft.trim() ? katex.renderToString(latexDraft, { displayMode: displayMath, throwOnError: false, strict: 'ignore' }) : ''),
    [latexDraft, displayMath],
  );

  if (!slide) {
    return <aside className="pane pane-right"><div className="pane-scroll"><div className="section-card">请先选择或创建工作流与页面。</div></div></aside>;
  }

  if (!selectedBlock) {
    return (
      <aside className="pane pane-right">
        <div className="pane-scroll">
          <section className="section-card">
            <h2 className="section-title">本流全局 AI 对话</h2>
            <textarea className="textarea" placeholder="输入全页改稿指令（例：将本页拆成左图右表 4:6 布局）" value={globalPrompt} onChange={(e) => setGlobalPrompt(e.target.value)} />
            <button type="button" className="btn btn-primary" disabled={busy || !globalPrompt.trim()} onClick={() => void onGlobalAiInstruct(globalPrompt.trim()).then(() => setGlobalPrompt(''))}>发送全页指令</button>
          </section>

          <section className="section-card">
            <div className="section-header">
              <h2 className="section-title">BYOK 模型配置</h2>
              <span className="badge badge-ok">仅内存 · 绝不落盘</span>
            </div>
            <div className="field-grid-2">
              <label className="field-row">
                <span className="field-label">协议</span>
                <select className="select" value={byok.provider} onChange={(e) => { const p = e.target.value as ByokProviderChoice; onByokChange({ ...byok, provider: p, model: DEFAULT_MODELS[p] }); }}>
                  <option value="openai">OpenAI</option>
                  <option value="gemini">Gemini</option>
                  <option value="anthropic">Anthropic</option>
                </select>
              </label>
              <label className="field-row">
                <span className="field-label">模型</span>
                <input className="input tabular" value={byok.model} onChange={(e) => onByokChange({ ...byok, model: e.target.value })} />
              </label>
            </div>
            <label className="field-row">
              <span className="field-label">API Key（仅当前会话内存）</span>
              <input type="password" className="input tabular" placeholder="sk-... / AIza..." value={byok.apiKey} onChange={(e) => onByokChange({ ...byok, apiKey: e.target.value })} />
            </label>
            <label className="field-row">
              <span className="field-label">Base URL（可选中转）</span>
              <input className="input tabular" placeholder="留空使用官方默认地址" value={byok.baseUrl} onChange={(e) => onByokChange({ ...byok, baseUrl: e.target.value })} />
            </label>
          </section>

          <section className="section-card">
            <h2 className="section-title">当前页演讲者备注</h2>
            <textarea className="textarea" rows={5} placeholder="输入答辩/汇报逐字稿..." value={notesDraft} onChange={(e) => setNotesDraft(e.target.value)} />
            <button type="button" className="btn btn-xs" disabled={busy} onClick={() => void onApplyPatches([{ op: 'slide_patch', slideId: slide.slideId, patch: { speakerNotes: notesDraft || null } }], '更新演讲者备注')}>保存备注</button>
          </section>
        </div>
      </aside>
    );
  }

  const sId = slide.slideId;
  const bId = selectedBlock.blockId;

  return (
    <aside className="pane pane-right">
      <div className="pane-scroll">
        <section className="section-card">
          <div className="section-header">
            <div><b className="tabular">{bId}</b> <span className="badge badge-info">{selectedBlock.kind}</span></div>
            <button
              type="button"
              className={`btn btn-xs ${selectedBlock.locked ? 'badge-lock' : ''}`}
              disabled={busy}
              onClick={() => void onApplyPatches([{ op: 'block_lock', slideId: sId, blockId: bId, locked: !selectedBlock.locked }], selectedBlock.locked ? `解锁 ${bId}` : `加锁 ${bId}`)}
            >
              {selectedBlock.locked ? '🔒 已加锁' : '🔓 未加锁'}
            </button>
          </div>
          <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
            x:{Math.round(selectedBlock.bbox.x)} y:{Math.round(selectedBlock.bbox.y)} w:{Math.round(selectedBlock.bbox.w)} h:{Math.round(selectedBlock.bbox.h)} px
          </div>
        </section>

        {(selectedBlock.kind === 'text' || selectedBlock.text) && (
          <section className="section-card">
            <h2 className="section-title">文本直改</h2>
            <textarea className="textarea" rows={4} value={textDraft} onChange={(e) => setTextDraft(e.target.value)} />
            <div className="field-grid-2">
              <label className="field-row">
                <span className="field-label">字号 (pt)</span>
                <input type="number" className="input tabular" value={fontSizeDraft} onChange={(e) => setFontSizeDraft(Number(e.target.value) || 14)} />
              </label>
              <button
                type="button" className="btn btn-primary" style={{ alignSelf: 'end' }} disabled={busy}
                onClick={() => void onApplyPatches([{ op: 'block_patch', slideId: sId, blockId: bId, patch: { text: { fontFamily: selectedBlock.text?.fontFamily ?? 'Microsoft YaHei', ...(selectedBlock.text ?? {}), value: textDraft, fontSizePt: fontSizeDraft } } }], `直改文本 ${bId}`)}
              >应用文本</button>
            </div>
          </section>
        )}

        {selectedBlock.kind === 'math' && (
          <section className="section-card">
            <div className="section-header">
              <h2 className="section-title">LaTeX 公式 (KaTeX 实时预览)</h2>
              <label style={{ fontSize: 11 }}><input type="checkbox" checked={displayMath} onChange={(e) => setDisplayMath(e.target.checked)} /> 块级</label>
            </div>
            <textarea className="textarea" rows={3} value={latexDraft} onChange={(e) => setLatexDraft(e.target.value)} />
            <div className="katex-preview" dangerouslySetInnerHTML={{ __html: katexHtml }} />
            <button
              type="button" className="btn btn-primary btn-xs" disabled={busy || !latexDraft.trim()}
              onClick={() => void onApplyPatches([{ op: 'block_patch', slideId: sId, blockId: bId, patch: { math: { latex: latexDraft, displayMode: displayMath, fontSizePt: fontSizeDraft } } }], `直改公式 ${bId}`)}
            >应用公式 (编译 OMML)</button>
          </section>
        )}

        {selectedBlock.kind === 'chart' && (
          <section className="section-card">
            <div className="section-header">
              <h2 className="section-title">原生图表数据系列</h2>
              <button type="button" className="btn btn-xs" onClick={() => setChartSeries((p) => [...p, { name: `S${p.length + 1}`, values: '0, 0, 0', colorHex: '#198038' }])}>+ 系列</button>
            </div>
            <div className="field-grid-2">
              <select className="select" value={chartKind} onChange={(e) => setChartKind(e.target.value as ChartKind)}>
                <option value="bar">柱状图</option><option value="line">折线图</option><option value="pie">饼图</option><option value="scatter">散点图</option>
              </select>
              <input className="input" placeholder="图表标题" value={chartTitle} onChange={(e) => setChartTitle(e.target.value)} />
            </div>
            <input className="input tabular" placeholder="分类 (逗号分隔)" value={chartCats} onChange={(e) => setChartCats(e.target.value)} />
            {chartSeries.map((s, idx) => (
              <div key={idx} className="field-grid-2">
                <input className="input" value={s.name} onChange={(e) => setChartSeries((p) => p.map((it, i) => (i === idx ? { ...it, name: e.target.value } : it)))} />
                <input className="input tabular" value={s.values} onChange={(e) => setChartSeries((p) => p.map((it, i) => (i === idx ? { ...it, values: e.target.value } : it)))} />
              </div>
            ))}
            <button
              type="button" className="btn btn-primary btn-xs" disabled={busy}
              onClick={() => {
                const categories = chartCats.split(',').map((c) => c.trim()).filter(Boolean);
                const series = chartSeries.map((s) => ({
                  name: s.name.trim() || 'Series',
                  values: s.values.split(',').map((v) => Number(v.trim())).filter((n) => Number.isFinite(n)),
                  colorHex: s.colorHex,
                }));
                void onApplyPatches([{ op: 'block_patch', slideId: sId, blockId: bId, patch: { chart: { chartKind, title: chartTitle || undefined, categories, series, morphMode: selectedBlock.chart?.morphMode ?? 'native_progressive' } } }], `更新图表 ${bId}`);
              }}
            >应用图表数据</button>
          </section>
        )}

        {selectedBlock.kind === 'table' && (
          <section className="section-card">
            <h2 className="section-title">表格单元格直改</h2>
            <table className="compact-table">
              <thead><tr>{tableHeaders.map((h, ci) => <th key={ci}><input value={h} onChange={(e) => setTableHeaders((p) => p.map((v, i) => (i === ci ? e.target.value : v)))} /></th>)}</tr></thead>
              <tbody>
                {tableRows.map((row, ri) => (
                  <tr key={ri}>{row.map((cell, ci) => <td key={ci}><input value={cell} onChange={(e) => setTableRows((p) => p.map((r, rI) => (rI === ri ? r.map((v, cI) => (cI === ci ? e.target.value : v)) : r)))} /></td>)}</tr>
                ))}
              </tbody>
            </table>
            <button type="button" className="btn btn-primary btn-xs" disabled={busy} onClick={() => void onApplyPatches([{ op: 'block_patch', slideId: sId, blockId: bId, patch: { table: { ...(selectedBlock.table ?? {}), headers: tableHeaders, rows: tableRows } } }], `直改表格 ${bId}`)}>应用表格</button>
          </section>
        )}

        {selectedBlock.kind === 'svg' && (
          <section className="section-card">
            <h2 className="section-title">矢量 SVG 源码</h2>
            <textarea className="textarea" rows={4} value={svgDraft} onChange={(e) => setSvgDraft(e.target.value)} />
            {svgDraft.includes('<svg') && !/<script/i.test(svgDraft) && (
              <div className="katex-preview"><img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgDraft)}`} alt={selectedBlock.svg?.altText ?? 'SVG'} style={{ maxWidth: '100%', maxHeight: 100 }} /></div>
            )}
            <button type="button" className="btn btn-primary btn-xs" disabled={busy || !svgDraft.includes('<svg')} onClick={() => void onApplyPatches([{ op: 'block_patch', slideId: sId, blockId: bId, patch: { svg: { svgXml: svgDraft } } }], `更新 SVG ${bId}`)}>应用 SVG</button>
          </section>
        )}

        {selectedBlock.kind === 'shape' && (
          <section className="section-card">
            <h2 className="section-title">图形样式</h2>
            <div className="field-grid-2">
              <select className="select" value={shapePreset} onChange={(e) => setShapePreset(e.target.value as ShapePreset)}>
                <option value="rect">矩形</option><option value="roundRect">圆角矩形</option><option value="ellipse">椭圆</option><option value="line">线条</option>
              </select>
              <input className="input tabular" value={shapeFill} onChange={(e) => setShapeFill(e.target.value)} />
            </div>
            <button type="button" className="btn btn-primary btn-xs" disabled={busy} onClick={() => void onApplyPatches([{ op: 'block_patch', slideId: sId, blockId: bId, patch: { shape: { ...(selectedBlock.shape ?? {}), preset: shapePreset, fillHex: shapeFill } } }], `更新图形 ${bId}`)}>应用图形</button>
          </section>
        )}

        <MorphBindPanel
          slide={slide} block={selectedBlock} morphLinks={morphLinks} busy={busy}
          onApplyPatches={onApplyPatches} onExportSlice={onExportSlice}
        />

        <section className="section-card">
          <div className="section-header">
            <h2 className="section-title">科研数据溯源 (sourceRef)</h2>
            {selectedBlock.sourceRef && <span className="badge badge-ok">已溯源</span>}
          </div>
          <input className="input tabular" placeholder="出处 URI / DOI / 论文路径 (必填)" value={srcUri} onChange={(e) => setSrcUri(e.target.value)} />
          <div className="field-grid-2">
            <input className="input" placeholder="简短标签 (如 Table 2)" value={srcLabel} onChange={(e) => setSrcLabel(e.target.value)} />
            <input type="number" className="input tabular" min={1} placeholder="页码" value={srcPage} onChange={(e) => setSrcPage(e.target.value)} />
          </div>
          <div className="field-grid-2">
            <button
              type="button" className="btn btn-primary btn-xs" disabled={busy || !srcUri.trim()}
              onClick={() => {
                const pageNum = srcPage.trim() ? Math.floor(Number(srcPage)) : undefined;
                const ref: SourceRef = {
                  uri: srcUri.trim(),
                  ...(srcLabel.trim() ? { label: srcLabel.trim() } : {}),
                  ...(pageNum !== undefined && Number.isInteger(pageNum) && pageNum >= 1 ? { page: pageNum } : {}),
                };
                void onApplyPatches([{ op: 'block_patch', slideId: sId, blockId: bId, patch: { sourceRef: ref } }], `保存溯源 ${bId}`);
              }}
            >保存溯源</button>
            <button
              type="button" className="btn btn-xs" disabled={busy || !selectedBlock.sourceRef}
              onClick={() => void onApplyPatches([{ op: 'block_patch', slideId: sId, blockId: bId, patch: { sourceRef: null } }], `清除溯源 ${bId}`)}
            >清除</button>
          </div>
        </section>

        <section className="section-card">
          <h2 className="section-title">结构化版式比例预设</h2>
          <div className="field-grid-2">
            {(['4:6', '5:5', '6:4', 'swap'] as const).map((preset) => (
              <button key={preset} type="button" className="btn btn-xs" disabled={busy} onClick={() => { const ops = computeTwoColOps(slide, preset); if (ops.length > 0) void onApplyPatches(ops, `版式调整 ${preset}`); }}>
                {preset === 'swap' ? '⇄ 互换左右栏' : `左右 ${preset}`}
              </button>
            ))}
          </div>
        </section>
      </div>
    </aside>
  );
}
