/**
 * M3 6-dimension scientific preflight gate, mixed CJK/English speaking pacing budget,
 * and cross-slide Morph link & tier degradation analyzer.
 */

import { existsSync } from 'node:fs';
import { extname } from 'node:path';
import type { BlockIR, DeckIR, LintReport, SlideIR, TargetHost, TemplateManifest } from '../types/ir.ts';
import type {
  CitationCoverageSummary, MorphLinkEntry, MorphLinkOccurrence, MorphLinkReport, MorphLinkStatus,
  MorphTier, PacingBudgetReport, PreflightCheckItem, PreflightDimension, PreflightReport,
  PreflightSeverity, SlidePacingEntry,
} from '../types/morph.ts';
import { inspectTemplate, type InspectTemplateOptions } from '../ooxml/template-inspect.ts';
import { assertValidDeckIR, flattenSlideBlocks } from './ir-schema.ts';
import { lintDeckLayout, type LayoutLintOptions } from './layout-lint.ts';

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const LATIN_RE = /[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g;
const VISUAL_DWELL: Readonly<Record<string, number>> = { chart: 12, table: 10, math: 9, svg: 7 };
const LINK_COLORS = ['#0F62FE', '#007D79', '#8A3FFC', '#D12771', '#0E6027', '#B28600', '#BA4E00', '#005D5D'] as const;

export interface PreflightOptions {
  readonly budgetSeconds?: number; readonly targetHost?: TargetHost; readonly lintOptions?: LayoutLintOptions;
  readonly lintReport?: LintReport; readonly templateManifest?: TemplateManifest;
  readonly templatePath?: string; readonly inspectTemplateOptions?: InspectTemplateOptions;
}

const countTokens = (s: string) => s ? { cjk: s.match(CJK_RE)?.length ?? 0, latin: s.match(LATIN_RE)?.length ?? 0 } : { cjk: 0, latin: 0 };
const budgetSeverity = (actual: number, budget: number): PreflightSeverity => actual > budget ? 'error' : actual > budget * 0.9 ? 'warn' : 'pass';

function stableMorphColor(morphId: string): string {
  let h = 2166136261;
  for (let i = 0; i < morphId.length; i += 1) h = Math.imul(h ^ morphId.charCodeAt(i), 16777619);
  return LINK_COLORS[(h >>> 0) % LINK_COLORS.length] ?? '#0F62FE';
}

function makeCheck(
  dimension: PreflightDimension, title: string, severity: PreflightSeverity, summary: string,
  details: readonly string[], affectedSlideIds?: readonly string[], affectedBlockIds?: readonly string[],
): PreflightCheckItem {
  return {
    id: `preflight-${dimension}`, dimension, title, severity, summary, details,
    ...(affectedSlideIds?.length ? { affectedSlideIds } : {}),
    ...(affectedBlockIds?.length ? { affectedBlockIds } : {}),
  };
}

/** Estimates speaking time for one slide: ~220 CJK chars/min + ~135 English words/min + visual dwell. */
export function estimateSlidePacing(slide: SlideIR, targetMinutes?: number, slideIndex = 0): SlidePacingEntry {
  const parts: string[] = [];
  let visualElementCount = 0;
  let visualSec = 0;
  let hasText = false;
  for (const blk of flattenSlideBlocks(slide)) {
    if (blk.text?.value) { parts.push(blk.text.value); hasText = true; }
    if (blk.table) parts.push(blk.table.headers.join(' '), ...blk.table.rows.map((r) => r.join(' ')));
    if (blk.chart?.title) parts.push(blk.chart.title);
    if (blk.svg?.altText) parts.push(blk.svg.altText);
    const dwell = VISUAL_DWELL[blk.kind];
    if (dwell !== undefined) { visualElementCount += 1; visualSec += dwell; }
  }
  if (!hasText && slide.title) parts.push(slide.title);

  const body = countTokens(parts.join(' '));
  const notes = countTokens(slide.speakerNotes ?? '');
  const cjkCharCount = body.cjk + notes.cjk;
  const latinWordCount = body.latin + notes.latin;
  const estimatedSeconds = Math.max(8, Math.round(6 + (cjkCharCount / 220) * 60 + (latinWordCount / 135) * 60 + visualSec));

  let severity: PreflightSeverity = 'pass';
  let hint: string | undefined;
  if (targetMinutes !== undefined && Number.isFinite(targetMinutes) && targetMinutes > 0) {
    const targetSec = targetMinutes * 60;
    severity = budgetSeverity(estimatedSeconds, targetSec);
    if (severity === 'error') hint = `预估 ${estimatedSeconds}s 超出目标 ${Math.round(targetSec)}s`;
    else if (severity === 'warn') hint = `预估 ${estimatedSeconds}s 接近上限 ${Math.round(targetSec)}s (>90%)`;
  } else if (estimatedSeconds > 150) {
    severity = 'error'; hint = `单页 ${estimatedSeconds}s 过密，建议拆分`;
  } else if (estimatedSeconds > 95) {
    severity = 'warn'; hint = `单页 ${estimatedSeconds}s 偏长，建议精简`;
  }

  return {
    slideIndex, slideId: slide.slideId, title: slide.title ?? slide.slideId,
    cjkCharCount, latinWordCount, visualElementCount, notesWordCount: notes.cjk + notes.latin,
    estimatedSeconds, severity, ...(hint ? { hint } : {}),
  };
}

/** Estimates whole-deck speaking time and checks against an optional defense budget in seconds. */
export function estimateDeckPacing(deck: DeckIR, budgetSeconds?: number): PacingBudgetReport {
  const hasBudget = budgetSeconds !== undefined && Number.isFinite(budgetSeconds) && budgetSeconds > 0;
  const perSlideMin = hasBudget && deck.slides.length > 0 ? Math.max(15, (budgetSeconds / deck.slides.length) * 1.3) / 60 : undefined;
  const slides = deck.slides.map((s, idx) => estimateSlidePacing(s, perSlideMin, idx));
  const totalEstimatedSeconds = slides.reduce((sum, s) => sum + s.estimatedSeconds, 0);

  if (hasBudget) {
    const budget = Math.round(budgetSeconds);
    const utilizationRatio = Number((totalEstimatedSeconds / budgetSeconds).toFixed(3));
    const deltaSeconds = totalEstimatedSeconds - budget;
    const severity = budgetSeverity(totalEstimatedSeconds, budgetSeconds);
    const pct = Math.round(utilizationRatio * 100);
    const summary = severity === 'error'
      ? `预估 ${totalEstimatedSeconds}s 超出预算 ${budget}s (+${deltaSeconds}s/${pct}%)`
      : severity === 'warn' ? `预估 ${totalEstimatedSeconds}s 接近预算 ${budget}s (${pct}%)`
        : `预估 ${totalEstimatedSeconds}s 符合预算 ${budget}s (${pct}%)`;
    return { totalEstimatedSeconds, budgetSeconds, utilizationRatio, deltaSeconds, severity, summary, slides };
  }
  return {
    totalEstimatedSeconds,
    severity: slides.some((s) => s.severity === 'error') ? 'warn' : 'pass',
    summary: `预估 ${totalEstimatedSeconds}s (${(totalEstimatedSeconds / 60).toFixed(1)} min，${slides.length} 页)`,
    slides,
  };
}

function resolveTargetHost(deck: DeckIR, explicit?: TargetHost): TargetHost {
  if (explicit) return explicit;
  if (deck.slides.some((s) => s.targetHost === 'wps')) return 'wps';
  return deck.slides.find((s) => s.targetHost !== undefined)?.targetHost ?? 'ppt365';
}

function classifyBlockTier(block: BlockIR, host: TargetHost): { readonly tier: MorphTier; readonly allowBang: boolean; readonly reason?: string } {
  if (block.kind === 'math') return { tier: 'tier3_unsupported', allowBang: false, reason: 'OMML 公式不支持 !! Morph' };
  if (block.kind === 'chart') {
    if (block.chart?.morphMode === 'static_vector_morph') {
      return host === 'wps'
        ? { tier: 'tier2_degraded', allowBang: true, reason: 'WPS 静态矢量 Morph 退化 Fade' }
        : { tier: 'tier1_native', allowBang: true };
    }
    return { tier: 'tier3_unsupported', allowBang: false, reason: 'Chart 默认 native_progressive 拒加 !!' };
  }
  if (block.kind === 'table') return { tier: 'tier2_degraded', allowBang: false, reason: 'Table 结构变化退化淡入淡出 (Tier-2)' };
  if (host === 'wps') return { tier: 'tier2_degraded', allowBang: true, reason: 'WPS 下 p159:morph 退化 Fade' };
  return { tier: 'tier1_native', allowBang: true };
}

/** Scans cross-slide `morphId` bindings, assigns stable link colors, and flags Tier-2/3 degradations & orphans. */
export function analyzeMorphLinks(deck: DeckIR, targetHost?: TargetHost): MorphLinkReport {
  const effectiveHost = resolveTargetHost(deck, targetHost);
  const grouped = new Map<string, MorphLinkOccurrence[]>();
  const flattenedCardIds = new Set<string>();
  const vectorMorphChartIds = new Set<string>();

  const visit = (blocks: readonly BlockIR[], slideIndex: number, slideId: string, host: TargetHost, parentBlockId?: string): void => {
    for (const blk of blocks) {
      const morphId = blk.morphId?.trim();
      if (morphId) {
        if (blk.kind === 'card') flattenedCardIds.add(blk.blockId);
        if (blk.kind === 'chart' && blk.chart?.morphMode === 'static_vector_morph') vectorMorphChartIds.add(blk.blockId);
        const cls = classifyBlockTier(blk, host);
        const partRole = blk.partRole?.trim() || undefined;
        const morphName = cls.allowBang ? (partRole ? `!!${morphId}__${partRole}` : `!!${morphId}`) : undefined;
        const list = grouped.get(morphId) ?? [];
        list.push({
          slideIndex, slideId, blockId: blk.blockId, kind: blk.kind, tier: cls.tier,
          ...(parentBlockId ? { parentBlockId } : {}), ...(partRole ? { partRole } : {}),
          ...(morphName ? { morphName } : {}), ...(blk.morphEnter ? { morphEnter: blk.morphEnter } : {}),
          ...(cls.reason ? { reason: cls.reason } : {}),
        });
        grouped.set(morphId, list);
      }
      if (blk.children?.length) visit(blk.children, slideIndex, slideId, host, blk.blockId);
    }
  };
  deck.slides.forEach((s, i) => visit(s.blocks, i, s.slideId, targetHost ?? s.targetHost ?? effectiveHost));

  const entries: MorphLinkEntry[] = [];
  const orphanMorphIds: string[] = [];
  const degradedMorphIds: string[] = [];
  const unsupportedMorphIds: string[] = [];
  const morphSlideSet = new Set<string>();
  let pairedCount = 0;

  for (const morphId of [...grouped.keys()].sort()) {
    const occs = grouped.get(morphId)!;
    const idxs = [...new Set(occs.map((o) => o.slideIndex))].sort((a, b) => a - b);
    const slideIds = idxs.map((i) => deck.slides[i]!.slideId);
    const transitions = idxs.slice(0, -1).flatMap((a, i) =>
      idxs[i + 1] === a + 1 ? [{ fromSlideId: deck.slides[a]!.slideId, toSlideId: deck.slides[a + 1]!.slideId }] : [],
    );
    const tier: MorphTier = occs.some((o) => o.tier === 'tier3_unsupported')
      ? 'tier3_unsupported' : occs.some((o) => o.tier === 'tier2_degraded') ? 'tier2_degraded' : 'tier1_native';
    const warnings = [...new Set(occs.map((o) => o.reason).filter((r): r is string => Boolean(r)))];
    const hasGhost = occs.some((o) => o.morphEnter === 'ghost' && o.slideIndex > 0);

    let status: MorphLinkStatus;
    if (tier === 'tier3_unsupported') { status = 'unsupported'; unsupportedMorphIds.push(morphId); }
    else if (idxs.length < 2 && !hasGhost) {
      status = 'orphan'; orphanMorphIds.push(morphId);
      if (tier === 'tier2_degraded') degradedMorphIds.push(morphId);
      warnings.push(`孤立锚点 "${morphId}" 仅在 ${slideIds[0]}`);
    } else if (idxs.length < 2 && hasGhost) {
      transitions.push({ fromSlideId: deck.slides[idxs[0]! - 1]!.slideId, toSlideId: slideIds[0]! });
      morphSlideSet.add(slideIds[0]!);
      if (tier === 'tier2_degraded') { status = 'degraded'; degradedMorphIds.push(morphId); }
      else { status = 'paired'; pairedCount += 1; }
    } else if (tier === 'tier2_degraded') {
      status = 'degraded'; degradedMorphIds.push(morphId);
      if (!transitions.length) warnings.push(`"${morphId}" 非相邻页`);
      else transitions.forEach((t) => morphSlideSet.add(t.toSlideId));
    } else if (transitions.length > 0) {
      status = 'paired'; pairedCount += 1; transitions.forEach((t) => morphSlideSet.add(t.toSlideId));
    } else {
      status = 'non_adjacent'; warnings.push(`"${morphId}" 非相邻页 (${slideIds.join('->')})`);
    }
    entries.push({ morphId, colorHex: stableMorphColor(morphId), status, tier, slideIds, pairedSlideTransitions: transitions, occurrences: occs, warnings });
  }

  return {
    deckId: deck.deckId, targetHost: effectiveHost, entries, pairedCount,
    orphanMorphIds, degradedMorphIds, unsupportedMorphIds,
    flattenedCardIds: [...flattenedCardIds].sort(), vectorMorphChartIds: [...vectorMorphChartIds].sort(),
    morphSlideIds: deck.slides.map((s) => s.slideId).filter((id) => morphSlideSet.has(id)),
  };
}

function buildCitationCheck(deck: DeckIR): { readonly summary: CitationCoverageSummary; readonly check: PreflightCheckItem } {
  let total = 0;
  let cited = 0;
  const missingBlockIds: string[] = [];
  const missingSlides = new Set<string>();
  const details: string[] = [];
  for (const s of deck.slides) {
    for (const b of flattenSlideBlocks(s)) {
      if (b.kind !== 'chart' && b.kind !== 'table' && b.kind !== 'math') continue;
      total += 1;
      if (b.sourceRef?.uri.trim()) cited += 1;
      else { missingBlockIds.push(b.blockId); missingSlides.add(s.slideId); details.push(`${s.slideId}/${b.blockId} (${b.kind}) 缺 sourceRef`); }
    }
  }
  const ratio = total === 0 ? 1 : Number((cited / total).toFixed(3));
  const msg = total === 0 ? '无科研数据块' : missingBlockIds.length === 0 ? `溯源 100% (${cited}/${total})`
    : `溯源 ${Math.round(ratio * 100)}% (${cited}/${total})，${missingBlockIds.length} 项缺 sourceRef`;
  return {
    summary: { totalResearchBlocks: total, citedBlocks: cited, missingBlockIds, ratio },
    check: makeCheck('citations', '科研数据溯源覆盖率', missingBlockIds.length > 0 ? 'warn' : 'pass', msg, details, [...missingSlides], missingBlockIds),
  };
}

function buildTemplateCheck(deck: DeckIR, manifest?: TemplateManifest, explicitPath?: string): { readonly check: PreflightCheckItem; readonly cffFonts: readonly string[] } {
  if (manifest) {
    const cffRisks = manifest.fontRisks.filter((r) => r.isCffOtf);
    const samples = manifest.sampleSlides.filter((s) => s.isClonableSample).length;
    const details = [
      ...(samples > 0 ? [`含 ${samples} 页假母版示例页 (Layout ${manifest.layouts.length})`] : []),
      ...(manifest.layouts.length === 0 ? ['未检出 slideLayout'] : []),
      ...cffRisks.map((r) => r.message),
    ];
    const sev: PreflightSeverity = manifest.hasCffFontRisk ? 'error' : samples > 0 || manifest.layouts.length === 0 ? 'warn' : 'pass';
    const msg = manifest.hasCffFontRisk ? `母版含 ${cffRisks.length} 处 CFF (.otf) 风险`
      : samples > 0 ? `母版含 ${samples} 页假母版示例页 (${manifest.layouts.length} 版式)` : `母版通过 (${manifest.format.toUpperCase()}，${manifest.layouts.length} 版式)`;
    return { cffFonts: cffRisks.map((r) => r.fontFamily), check: makeCheck('template', '母版体检摘要', sev, msg, details) };
  }
  const tplPath = explicitPath ?? deck.templatePath;
  if (!tplPath) return { cffFonts: [], check: makeCheck('template', '母版体检摘要', 'pass', '默认纯净画布', []) };
  const exists = existsSync(tplPath);
  const isPptx = extname(tplPath).toLowerCase() === '.pptx';
  const msg = !exists ? `母版不存在 (${tplPath})` : isPptx ? '已绑 .pptx 母版，请核查示例页与 CFF' : '已绑 .potx 母版';
  return { cffFonts: [], check: makeCheck('template', '母版体检摘要', !exists || isPptx ? 'warn' : 'pass', msg, [tplPath]) };
}

/** Runs the full 6-dimension deterministic preflight report synchronously. */
export function runPreflightCheck(deck: DeckIR, options: PreflightOptions = {}): PreflightReport {
  const validDeck = assertValidDeckIR(deck);
  const lint = options.lintReport ?? lintDeckLayout(validDeck, options.lintOptions);
  const morphLinks = analyzeMorphLinks(validDeck, options.targetHost);
  const pacing = estimateDeckPacing(validDeck, options.budgetSeconds);
  const citations = buildCitationCheck(validDeck);
  const tpl = buildTemplateCheck(validDeck, options.templateManifest, options.templatePath);
  const cffFonts = [...new Set([...lint.cffFonts, ...tpl.cffFonts])].sort();

  const bounds = lint.diagnostics.filter((d) => d.code === 'OUT_OF_BOUNDS');
  const layoutSev: PreflightSeverity = lint.overflows.length > 0 || lint.collision_pairs.length > 0 ? 'error' : bounds.length > 0 ? 'warn' : 'pass';
  const layoutCheck = makeCheck(
    'layout', 'SFNT 溢框与碰撞', layoutSev,
    layoutSev === 'error' ? `${lint.overflows.length} 溢框、${lint.collision_pairs.length} 碰撞` : layoutSev === 'warn' ? `${bounds.length} 处越界` : '零溢框、零碰撞',
    [...lint.overflows.map((o) => `${o.slideId}/${o.blockId} +${o.overflow_px}px`), ...lint.collision_pairs.map((c) => `${c.slideId}: ${c.blockIdA}/${c.blockIdB} ${c.overlapAreaPx}px²`), ...bounds.map((d) => d.message)],
    [...new Set([...lint.overflows.map((o) => o.slideId), ...lint.collision_pairs.map((c) => c.slideId)])],
    [...new Set([...lint.overflows.map((o) => o.blockId), ...lint.collision_pairs.flatMap((c) => [c.blockIdA, c.blockIdB])])],
  );

  const missFonts = lint.diagnostics.filter((d) => d.code === 'FONT_NOT_FOUND');
  const fontCheck = makeCheck(
    'fonts', '字体嵌入与 CFF (.otf)', cffFonts.length > 0 ? 'error' : missFonts.length > 0 ? 'warn' : 'pass',
    cffFonts.length > 0 ? `不可嵌入 CFF (.otf)：${cffFonts.join(', ')}` : missFonts.length > 0 ? `${missFonts.length} 字体未命中 TrueType` : '安全 TrueType (.ttf/.ttc)',
    [...cffFonts.map((f) => `"${f}" 为 CFF .otf，请换用 Microsoft YaHei/Arial`), ...missFonts.map((d) => d.message)],
  );

  const morphDetails = [
    ...(morphLinks.targetHost === 'wps' ? ['WPS 宿主：p159:morph 退化为 Fallback Fade'] : []),
    ...(morphLinks.flattenedCardIds.length > 0 ? [`已拍平拆组 ${morphLinks.flattenedCardIds.length} 卡片 (${morphLinks.flattenedCardIds.join(', ')})`] : []),
    ...morphLinks.entries.flatMap((e) => e.warnings),
  ];
  const hasMorphRisk = morphLinks.targetHost === 'wps' || morphLinks.orphanMorphIds.length > 0 || morphLinks.degradedMorphIds.length > 0 || morphLinks.unsupportedMorphIds.length > 0 || morphLinks.entries.some((e) => e.status === 'non_adjacent');
  const morphCheck = makeCheck(
    'morph', 'Morph 分级与退化', hasMorphRisk ? 'warn' : 'pass',
    hasMorphRisk ? `风险: 孤立 ${morphLinks.orphanMorphIds.length}/退化 ${morphLinks.degradedMorphIds.length}/不支持 ${morphLinks.unsupportedMorphIds.length} (${morphLinks.targetHost})` : `健康 (${morphLinks.pairedCount} 配对，拍平 ${morphLinks.flattenedCardIds.length} 卡片)`,
    [...new Set(morphDetails)], morphLinks.morphSlideIds,
  );

  const pacingCheck = makeCheck(
    'pacing', '答辩讲演计时预算', pacing.severity, pacing.summary,
    pacing.slides.filter((s) => s.hint).map((s) => `${s.slideId}: ${s.hint}`),
    pacing.slides.filter((s) => s.severity !== 'pass').map((s) => s.slideId),
  );

  const checks: readonly PreflightCheckItem[] = [layoutCheck, fontCheck, morphCheck, citations.check, pacingCheck, tpl.check];
  const errorCount = checks.filter((c) => c.severity === 'error').length;
  const warnCount = checks.filter((c) => c.severity === 'warn').length;
  return {
    ok: errorCount === 0, deckId: validDeck.deckId, targetHost: morphLinks.targetHost,
    severity: errorCount > 0 ? 'error' : warnCount > 0 ? 'warn' : 'pass',
    checkedAt: new Date().toISOString(), errorCount, warnCount, passCount: checks.length - errorCount - warnCount,
    checks, lint, cffFonts, flattenedCardIds: morphLinks.flattenedCardIds, morphLinks,
    citationCoverage: citations.summary, pacing,
    ...(options.templateManifest ? { templateHasCffRisk: options.templateManifest.hasCffFontRisk, templateSampleSlideCount: options.templateManifest.sampleSlides.length } : {}),
  };
}

/** Async wrapper that auto-inspects `templatePath` via `inspectTemplate` when manifest is omitted. */
export async function runPreflightWithTemplate(deck: DeckIR, options: PreflightOptions = {}): Promise<PreflightReport> {
  let templateManifest = options.templateManifest;
  const tplPath = options.templatePath ?? deck.templatePath;
  if (!templateManifest && tplPath && existsSync(tplPath)) {
    templateManifest = await inspectTemplate(tplPath, options.inspectTemplateOptions);
  }
  return runPreflightCheck(deck, { ...options, ...(templateManifest ? { templateManifest } : {}) });
}
