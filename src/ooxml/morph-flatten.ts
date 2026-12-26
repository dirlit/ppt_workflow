/**
 * M3 Tiered Morph Planner & Selective Compile-Time Flattener.
 * - Tier-1 (`text`, `shape`, `svg`, bound `card`, explicit `static_vector_morph` charts) -> `!!` whitelist.
 * - Bound `card` blocks are selectively flattened preserving `parentBlockId` & `partRole`; unbound cards stay intact.
 * - Tier-3 (`chart` default `native_progressive`, `math` OMML) are strictly refused `!!`.
 * - Tier-2 (`table`) emits degradation warnings. Plans on-demand Ghost anchors & orphan `morphId` detection.
 */

import type {
  BBox, BlockIR, ChartContent, DeckIR, DiagnosticItem, MorphEnterMode, ShapePreset, SlideIR, TargetHost,
} from '../types/ir.ts';
import type {
  FlattenedMorphPlan, MorphAnchorSpec, MorphGhostSpec, MorphTier, SlideMorphPlan,
} from '../types/morph.ts';

export const DEFAULT_MORPH_DURATION_MS = 700;
const CHART_PALETTE = ['#0F62FE', '#198038', '#8A3FFC', '#FA4D56', '#007D79', '#B28600'] as const;

interface GhostCand {
  readonly slideIndex: number; readonly slideId: string; readonly blockId: string; readonly morphId: string;
  readonly partRole?: string; readonly morphName: string; readonly bbox: BBox; readonly preset: ShapePreset;
}
interface SlideDraft {
  readonly slideIndex: number; readonly slideNumber: number; readonly slideId: string;
  readonly morphDurationMs: number; readonly targetHost: TargetHost;
  readonly whitelist: Map<string, string>; readonly anchors: MorphAnchorSpec[];
  readonly tier1Names: Set<string>; readonly ghostCands: GhostCand[]; readonly ghosts: MorphGhostSpec[];
}

/** Classifies a BlockIR into M3 Morph Tier-1 / Tier-2 / Tier-3. */
export function classifyBlockMorphTier(block: BlockIR): { readonly tier: MorphTier; readonly reason?: string } {
  if (block.kind === 'chart') {
    return block.chart?.morphMode === 'static_vector_morph'
      ? { tier: 'tier1_native', reason: 'Chart opted into static_vector_morph and decomposed into Tier-1 vector shapes.' }
      : { tier: 'tier3_unsupported', reason: 'Native OOXML chart (native_progressive) cannot Morph natively; !! prefix rejected.' };
  }
  if (block.kind === 'math') return { tier: 'tier3_unsupported', reason: 'Native OMML equation (<m:oMath>) does not support Morph; !! prefix forbidden.' };
  if (block.kind === 'table') return { tier: 'tier2_degraded', reason: 'Table Morph degrades to cross-fade if row/column structure changes across slides.' };
  return { tier: 'tier1_native' };
}

function sanitizeRole(raw: string): string {
  return raw.trim().replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 32) || 'part';
}

function makeSafeBlockId(base: string, suffix: string, usedIds: Set<string>): string {
  const cleanSuf = suffix.replace(/[^A-Za-z0-9._-]/g, '_');
  const prefix = base.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, Math.max(4, 58 - cleanSuf.length)) || 'blk';
  let id = `${prefix}__${cleanSuf}`.slice(0, 64);
  for (let seq = 2; usedIds.has(id); seq += 1) {
    id = `${prefix.slice(0, Math.max(4, 62 - cleanSuf.length - String(seq).length - 1))}__${cleanSuf}_${seq}`;
  }
  usedIds.add(id);
  return id;
}

function allocateMorphName(morphId: string, partRole: string | undefined, used: Set<string>): { readonly morphName: string; readonly resolvedRole?: string } {
  const safe = morphId.trim().replace(/^!+/, '');
  if (!partRole) {
    let name = `!!${safe}`;
    for (let seq = 2; used.has(name); seq += 1) name = `!!${safe}__p${seq}`;
    used.add(name);
    return { morphName: name };
  }
  const base = sanitizeRole(partRole);
  let role = base;
  let name = `!!${safe}__${role}`;
  for (let seq = 2; used.has(name); seq += 1) { role = `${base}_${seq}`; name = `!!${safe}__${role}`; }
  used.add(name);
  return { morphName: name, resolvedRole: role };
}

function clampGhostBBox(target: BBox, canvasW: number, canvasH: number): BBox {
  const w = Math.max(8, Math.min(Math.round(target.w), canvasW));
  const h = Math.max(8, Math.min(Math.round(target.h), canvasH));
  return { x: Math.max(0, Math.min(Math.round(target.x), canvasW - w)), y: Math.max(0, Math.min(Math.round(target.y + 24), canvasH - h)), w, h };
}

function makeVec(base: BlockIR, blockId: string, partRole: string, bbox: BBox, preset: ShapePreset, fillHex: string, strokeHex?: string): BlockIR {
  return {
    blockId, kind: 'shape', bbox, locked: base.locked, partRole,
    ...(base.morphId ? { morphId: base.morphId } : {}), ...(base.morphEnter ? { morphEnter: base.morphEnter } : {}),
    shape: { preset, fillHex, ...(strokeHex ? { strokeHex, strokeWidthPx: 1 } : {}) },
  };
}

function buildChartPrimitives(block: BlockIR, chart: ChartContent, usedIds: Set<string>): BlockIR[] {
  const hasTitle = Boolean(chart.title?.trim());
  const padTop = hasTitle ? 36 : 16;
  const plotX = block.bbox.x + 24;
  const plotY = block.bbox.y + padTop;
  const plotW = Math.max(24, block.bbox.w - 40);
  const plotH = Math.max(24, block.bbox.h - padTop - 24);
  const out: BlockIR[] = [{ ...makeVec(block, block.blockId, 'frame', block.bbox, 'roundRect', '#FFFFFF', '#E0E0E0'), ...(block.sourceRef ? { sourceRef: block.sourceRef } : {}) }];

  if (hasTitle && chart.title) {
    out.push({
      blockId: makeSafeBlockId(block.blockId, 'title', usedIds), kind: 'text',
      bbox: { x: block.bbox.x + 12, y: block.bbox.y + 6, w: Math.max(24, block.bbox.w - 24), h: 26 },
      locked: block.locked, partRole: 'title', ...(block.morphId ? { morphId: block.morphId } : {}), ...(block.morphEnter ? { morphEnter: block.morphEnter } : {}),
      text: { value: chart.title.trim(), fontFamily: 'Microsoft YaHei', fontSizePt: 13, bold: true, colorHex: '#161616' },
    });
  }

  const maxVal = Math.max(...chart.series.flatMap((s) => s.values.map(Math.abs)), 1);
  const nCats = Math.max(chart.categories.length, 1);
  const nSeries = Math.max(chart.series.length, 1);
  if (chart.chartKind === 'pie') {
    const vals = chart.series[0].values;
    const total = Math.max(vals.reduce((a, v) => a + Math.abs(v), 0), 1);
    let cursorX = plotX;
    vals.forEach((v, ci) => {
      const segW = Math.max(6, Math.round(plotW * (Math.abs(v) / total)) - 4);
      const x = Math.min(cursorX, plotX + plotW - segW);
      cursorX = x + segW + 4;
      const role = `slice_s0_c${ci}`;
      out.push(makeVec(block, makeSafeBlockId(block.blockId, role, usedIds), role, { x, y: Math.round(plotY + plotH * 0.25), w: segW, h: Math.max(16, Math.round(plotH * 0.5)) }, 'roundRect', CHART_PALETTE[ci % CHART_PALETTE.length]));
    });
    return out;
  }

  for (let si = 0; si < nSeries; si += 1) {
    const color = chart.series[si].colorHex ?? CHART_PALETTE[si % CHART_PALETTE.length];
    for (let ci = 0; ci < nCats; ci += 1) {
      const ratio = Math.max(0.05, Math.min(1, Math.abs(chart.series[si].values[ci] ?? 0) / maxVal));
      if (chart.chartKind === 'bar') {
        const slotW = plotW / nCats;
        const groupW = slotW * 0.72;
        const barW = Math.max(4, Math.round(groupW / nSeries - 2));
        const barH = Math.max(4, Math.round(plotH * ratio));
        const role = `bar_s${si}_c${ci}`;
        out.push(makeVec(block, makeSafeBlockId(block.blockId, role, usedIds), role, { x: Math.round(plotX + ci * slotW + (slotW - groupW) / 2 + si * (groupW / nSeries)), y: Math.round(plotY + plotH - barH), w: barW, h: barH }, 'rect', color));
      } else {
        const dot = Math.max(8, Math.min(16, Math.round(Math.min(plotW, plotH) * 0.06)));
        const xFrac = nCats > 1 ? ci / (nCats - 1) : 0.5;
        const role = `pt_s${si}_c${ci}`;
        out.push(makeVec(block, makeSafeBlockId(block.blockId, role, usedIds), role, { x: Math.round(plotX + xFrac * Math.max(0, plotW - dot)), y: Math.round(plotY + (1 - ratio) * Math.max(0, plotH - dot)), w: dot, h: dot }, 'ellipse', color));
      }
    }
  }
  return out;
}

/** Decomposes a `static_vector_morph` chart block into named Tier-1 static vector shapes. */
export function decomposeChartToVectorBlocks(block: BlockIR, usedIds?: Set<string>): readonly BlockIR[] {
  if (block.kind !== 'chart' || !block.chart) return [block];
  const ids = usedIds ?? new Set<string>([block.blockId]);
  ids.add(block.blockId);
  return buildChartPrimitives(block, block.chart, ids);
}

/** Plans tiered Morph flattening, whitelists, ghost anchors, and transition flags for a deck. */
export function planDeckMorph(deck: DeckIR): FlattenedMorphPlan {
  const usedIds = new Set<string>();
  const collectIds = (list: readonly BlockIR[]): void => { for (const b of list) { usedIds.add(b.blockId); if (b.children?.length) collectIds(b.children); } };
  for (const s of deck.slides) collectIds(s.blocks);

  const compiledSlides: SlideIR[] = [];
  const flattenedCardIds: string[] = [];
  const unflattenedCardIds: string[] = [];
  const vectorMorphChartIds: string[] = [];
  const parentByFlattenedBlockId = new Map<string, string>();
  const allAnchors: MorphAnchorSpec[] = [];
  const diagnostics: DiagnosticItem[] = [];
  const drafts: SlideDraft[] = [];

  for (let slideIndex = 0; slideIndex < deck.slides.length; slideIndex += 1) {
    const slide = deck.slides[slideIndex];
    const slideNumber = slideIndex + 1;
    const whitelist = new Map<string, string>();
    const usedNames = new Set<string>();
    const anchors: MorphAnchorSpec[] = [];
    const tier1Names = new Set<string>();
    const ghostCands: GhostCand[] = [];
    const outBlocks: BlockIR[] = [];

    const register = (blk: BlockIR, morphId: string, partRole: string | undefined, parentId: string | undefined, enter: MorphEnterMode | undefined): string | undefined => {
      const { tier, reason } = classifyBlockMorphTier(blk);
      if (tier === 'tier3_unsupported') {
        const spec: MorphAnchorSpec = { slideIndex, slideNumber, slideId: slide.slideId, blockId: blk.blockId, kind: blk.kind, morphId, tier, whitelisted: false, bbox: blk.bbox, reason, ...(parentId ? { parentBlockId: parentId } : {}), ...(partRole ? { partRole } : {}) };
        anchors.push(spec); allAnchors.push(spec);
        diagnostics.push({ code: blk.kind === 'math' ? 'MORPH_TIER3_OMML_FORBIDDEN' : 'MORPH_TIER3_CHART_NATIVE', severity: 'warning', category: 'ooxml', slideId: slide.slideId, blockId: blk.blockId, message: reason ?? `Block "${blk.blockId}" is Tier-3 unsupported.` });
        return undefined;
      }
      const alloc = allocateMorphName(morphId, partRole, usedNames);
      whitelist.set(blk.blockId, alloc.morphName);
      if (tier === 'tier1_native') tier1Names.add(alloc.morphName);
      else diagnostics.push({ code: 'MORPH_TIER2_DEGRADED', severity: 'warning', category: 'ooxml', slideId: slide.slideId, blockId: blk.blockId, message: reason ?? `Block "${blk.blockId}" is Tier-2 degraded.` });
      const spec: MorphAnchorSpec = { slideIndex, slideNumber, slideId: slide.slideId, blockId: blk.blockId, kind: blk.kind, morphId, morphName: alloc.morphName, tier, whitelisted: true, bbox: blk.bbox, ...(parentId ? { parentBlockId: parentId } : {}), ...(alloc.resolvedRole ? { partRole: alloc.resolvedRole } : {}), ...(reason ? { reason } : {}) };
      anchors.push(spec); allAnchors.push(spec);
      if (tier === 'tier1_native' && enter === 'ghost') {
        ghostCands.push({ slideIndex, slideId: slide.slideId, blockId: blk.blockId, morphId, morphName: alloc.morphName, bbox: blk.bbox, preset: blk.shape?.preset ?? (blk.kind === 'card' ? 'roundRect' : 'rect'), ...(alloc.resolvedRole ? { partRole: alloc.resolvedRole } : {}) });
      }
      return alloc.resolvedRole;
    };

    const emitVectorChart = (blk: BlockIR, morphId: string | undefined, parentId: string | undefined, enter: MorphEnterMode | undefined, sink: BlockIR[]): void => {
      vectorMorphChartIds.push(blk.blockId);
      for (const prim of buildChartPrimitives(blk, blk.chart!, usedIds)) {
        const owner = prim.blockId === blk.blockId ? parentId : blk.blockId;
        if (owner) parentByFlattenedBlockId.set(prim.blockId, owner);
        if (morphId) { const role = register(prim, morphId, prim.partRole, owner, enter); sink.push(role ? { ...prim, partRole: role } : prim); }
        else sink.push(prim);
      }
    };

    const flattenCard = (card: BlockIR, rootId: string, morphId: string, enter: MorphEnterMode | undefined, counts: Map<string, number>): void => {
      const frameRole = sanitizeRole(card.partRole ?? 'frame');
      const frame: BlockIR = { blockId: card.blockId, kind: 'shape', bbox: card.bbox, locked: card.locked, morphId, partRole: frameRole, shape: card.shape ?? { preset: 'roundRect', fillHex: '#FFFFFF' }, ...(enter ? { morphEnter: enter } : {}), ...(card.sourceRef ? { sourceRef: card.sourceRef } : {}), ...(card.text ? { text: card.text } : {}) };
      const parentOfFrame = card.blockId === rootId ? undefined : rootId;
      if (parentOfFrame) parentByFlattenedBlockId.set(card.blockId, parentOfFrame);
      const rFrame = register(frame, morphId, frameRole, parentOfFrame, enter);
      outBlocks.push(rFrame ? { ...frame, partRole: rFrame } : frame);
      for (const child of card.children ?? []) {
        const cMorph = child.morphId ?? morphId;
        const cEnter = child.morphEnter ?? enter;
        if (child.kind === 'card') { flattenCard(child, rootId, cMorph, cEnter, counts); continue; }
        if (child.kind === 'chart' && child.chart?.morphMode === 'static_vector_morph') { emitVectorChart(child, cMorph, rootId, cEnter, outBlocks); continue; }
        parentByFlattenedBlockId.set(child.blockId, rootId);
        const n = (counts.get(child.kind) ?? 0) + 1;
        counts.set(child.kind, n);
        const role = child.partRole ?? `${child.kind}_${n}`;
        const lifted: BlockIR = { ...child, children: undefined, morphId: cMorph, partRole: role, ...(cEnter ? { morphEnter: cEnter } : {}) };
        const rChild = register(lifted, cMorph, role, rootId, cEnter);
        outBlocks.push(rChild ? { ...lifted, partRole: rChild } : lifted);
      }
    };

    const visitUnbound = (card: BlockIR): BlockIR => {
      if (!card.children?.length) return card;
      const mapped: BlockIR[] = [];
      for (const ch of card.children) {
        if (ch.kind === 'chart' && ch.chart?.morphMode === 'static_vector_morph') { emitVectorChart(ch, ch.morphId, card.blockId, ch.morphEnter, mapped); continue; }
        if (ch.morphId) register(ch, ch.morphId, ch.partRole, card.blockId, ch.morphEnter);
        mapped.push(ch.kind === 'card' ? visitUnbound(ch) : ch);
      }
      return { ...card, children: mapped };
    };

    for (const blk of slide.blocks) {
      if (blk.kind === 'card') {
        if (blk.morphId) { flattenedCardIds.push(blk.blockId); flattenCard(blk, blk.blockId, blk.morphId, blk.morphEnter, new Map()); }
        else { unflattenedCardIds.push(blk.blockId); outBlocks.push(visitUnbound(blk)); }
      } else if (blk.kind === 'chart' && blk.chart?.morphMode === 'static_vector_morph') {
        emitVectorChart(blk, blk.morphId, undefined, blk.morphEnter, outBlocks);
      } else if (blk.morphId) {
        const r = register(blk, blk.morphId, blk.partRole, undefined, blk.morphEnter);
        outBlocks.push(r && blk.partRole !== r ? { ...blk, partRole: r } : blk);
      } else outBlocks.push(blk);
    }

    compiledSlides.push({ ...slide, blocks: outBlocks });
    drafts.push({ slideIndex, slideNumber, slideId: slide.slideId, morphDurationMs: slide.morphDurationMs ?? DEFAULT_MORPH_DURATION_MS, targetHost: slide.targetHost ?? 'ppt365', whitelist, anchors, tier1Names, ghostCands, ghosts: [] });
  }

  const allGhosts: MorphGhostSpec[] = [];
  const ghostPairedIds = new Set<string>();
  const morphSlideNumbers: number[] = [];
  for (let i = 1; i < drafts.length; i += 1) {
    const prev = drafts[i - 1];
    const curr = drafts[i];
    const prevGhostNames = new Set<string>();
    for (const c of curr.ghostCands) {
      if (prev.tier1Names.has(c.morphName) || prevGhostNames.has(c.morphName)) continue;
      const ghostBlockId = makeSafeBlockId(`ghost_s${prev.slideNumber}`, c.blockId, usedIds);
      const spec: MorphGhostSpec = { slideIndex: prev.slideIndex, slideNumber: prev.slideNumber, slideId: prev.slideId, ghostBlockId, targetSlideId: curr.slideId, targetBlockId: c.blockId, morphId: c.morphId, morphName: c.morphName, preset: c.preset, bbox: clampGhostBBox(c.bbox, deck.canvas.widthPx, deck.canvas.heightPx), ...(c.partRole ? { partRole: c.partRole } : {}) };
      prev.ghosts.push(spec); prev.whitelist.set(ghostBlockId, c.morphName);
      prevGhostNames.add(c.morphName); ghostPairedIds.add(c.morphId); allGhosts.push(spec);
    }
    if ([...curr.tier1Names].some((n) => prev.tier1Names.has(n) || prevGhostNames.has(n))) morphSlideNumbers.push(curr.slideNumber);
  }

  const slidesByMorphId = new Map<string, Set<number>>();
  for (const a of allAnchors) {
    if (!a.whitelisted) continue;
    const set = slidesByMorphId.get(a.morphId) ?? new Set<number>();
    set.add(a.slideIndex); slidesByMorphId.set(a.morphId, set);
  }
  const orphanMorphIds: string[] = [];
  for (const [morphId, slideSet] of slidesByMorphId) {
    if (slideSet.size <= 1 && !ghostPairedIds.has(morphId)) {
      orphanMorphIds.push(morphId);
      const first = allAnchors.find((a) => a.morphId === morphId && a.whitelisted);
      diagnostics.push({ code: 'MORPH_ORPHAN_ID', severity: 'warning', category: 'ooxml', ...(first ? { slideId: first.slideId, blockId: first.blockId } : {}), message: `morphId "${morphId}" appears on only one slide and has no cross-slide pair.` });
    }
  }

  const morphSet = new Set(morphSlideNumbers);
  const whitelistBySlide = new Map<number, ReadonlyMap<string, string>>();
  const slides: SlideMorphPlan[] = drafts.map((d) => {
    whitelistBySlide.set(d.slideNumber, d.whitelist);
    return { slideIndex: d.slideIndex, slideNumber: d.slideNumber, slideId: d.slideId, enableMorphTransition: morphSet.has(d.slideNumber), morphDurationMs: d.morphDurationMs, targetHost: d.targetHost, whitelist: d.whitelist, anchors: d.anchors, ghosts: d.ghosts };
  });

  return {
    deckId: deck.deckId, compiledDeck: { ...deck, slides: compiledSlides }, slides, whitelistBySlide,
    morphSlideNumbers, flattenedCardIds, unflattenedCardIds, vectorMorphChartIds,
    parentByFlattenedBlockId, orphanMorphIds, ghosts: allGhosts, anchors: allAnchors, diagnostics,
  };
}
