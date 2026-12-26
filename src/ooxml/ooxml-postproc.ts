/**
 * Deterministic JSZip-based OOXML Morph Post-Processor & Leak Sanitizer.
 * 1. Enforces per-slide `!!` whitelist on `p:cNvPr/@name` via `pptwf:` `@descr` tags,
 *    and strips ALL leading `!!` from non-whitelisted elements (plain shapes, native charts, OMML).
 * 2. Injects OpenXML-valid `<mc:AlternateContent>` (`p159:morph` + `<mc:Fallback><p:fade/>`)
 *    strictly in `<p:sld>` schema child order while removing conflicting bare `<p:transition>`.
 * 3. Injects zero-opacity in-canvas Ghost anchor `<p:sp>` shapes with unique `id` & `ghost:true`.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import JSZip from 'jszip';
import { PPTWF_DESCR_PREFIX } from '../types/ir.ts';
import type {
  MorphGhostSpec, OoxmlLeakEntry, OoxmlPostProcResult, SlideMorphPlan,
} from '../types/morph.ts';
import { EMU_PER_PX, parseSemanticDescr, parseXmlAttrs, resolveRelTarget } from './bbox-extract.ts';
import { DEFAULT_MORPH_DURATION_MS } from './morph-flatten.ts';

export interface MorphPostProcInput {
  readonly slides?: readonly SlideMorphPlan[];
  readonly whitelistBySlide?: ReadonlyMap<number, ReadonlyMap<string, string>>;
  readonly morphSlideNumbers?: readonly number[];
  readonly flattenedCardIds?: readonly string[];
}

const MC_NS = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const P159_NS = 'http://schemas.microsoft.com/office/powerpoint/2015/09/main';
const P14_NS = 'http://schemas.microsoft.com/office/powerpoint/2010/main';

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function setXmlAttr(attrText: string, attrName: string, newValue: string): string {
  const escaped = escapeXmlAttr(newValue);
  const re = new RegExp(`(\\b${attrName}\\s*=\\s*)(?:"[^"]*"|'[^']*')`);
  return re.test(attrText)
    ? attrText.replace(re, `$1"${escaped}"`)
    : `${attrText.replace(/\s+$/, '')} ${attrName}="${escaped}"`;
}

async function resolveOrderedSlidePaths(zip: JSZip): Promise<string[]> {
  const presXml = await zip.file('ppt/presentation.xml')?.async('string');
  const relsXml = await zip.file('ppt/_rels/presentation.xml.rels')?.async('string');
  if (presXml && relsXml) {
    const idToTarget = new Map<string, string>();
    for (const m of relsXml.matchAll(/<Relationship\b([^>]*)\/>/g)) {
      const a = parseXmlAttrs(m[1]);
      if (a['Id'] && a['Target']) idToTarget.set(a['Id'], resolveRelTarget('ppt/presentation.xml', a['Target']));
    }
    const ordered: string[] = [];
    for (const m of presXml.matchAll(/<p:sldId\b([^>]*)\/>/g)) {
      const target = idToTarget.get(parseXmlAttrs(m[1])['r:id'] ?? '');
      if (target && zip.file(target)) ordered.push(target);
    }
    if (ordered.length > 0) return ordered;
  }
  return Object.keys(zip.files)
    .filter((p) => /^ppt\/slides\/slide\d+\.xml$/i.test(p))
    .sort((a, b) => Number(a.match(/\d+/)?.[0] ?? 0) - Number(b.match(/\d+/)?.[0] ?? 0));
}

function collectUsedShapeIds(slideXml: string): { readonly ids: Set<number>; readonly maxId: number } {
  const ids = new Set<number>();
  let maxId = 0;
  for (const m of slideXml.matchAll(/<p:cNvPr\b([^>]*)\/?>/g)) {
    const num = Number(parseXmlAttrs(m[1])['id']);
    if (Number.isInteger(num) && num >= 0) {
      ids.add(num);
      if (num > maxId) maxId = num;
    }
  }
  return { ids, maxId };
}

function buildGhostShapeXml(ghost: MorphGhostSpec, shapeId: number): string {
  const x = Math.round(ghost.bbox.x * EMU_PER_PX);
  const y = Math.round(ghost.bbox.y * EMU_PER_PX);
  const cx = Math.max(EMU_PER_PX, Math.round(ghost.bbox.w * EMU_PER_PX));
  const cy = Math.max(EMU_PER_PX, Math.round(ghost.bbox.h * EMU_PER_PX));
  const descr = `${PPTWF_DESCR_PREFIX}${JSON.stringify({ b: ghost.ghostBlockId, e: 'ghost', ghost: true })}`;
  return (
    `<p:sp><p:nvSpPr>` +
    `<p:cNvPr id="${shapeId}" name="${escapeXmlAttr(ghost.morphName)}" descr="${escapeXmlAttr(descr)}"/>` +
    `<p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>` +
    `<a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    `<a:prstGeom prst="${escapeXmlAttr(ghost.preset)}"><a:avLst/></a:prstGeom>` +
    `<a:noFill/><a:ln w="0"><a:solidFill><a:srgbClr val="FFFFFF"><a:alpha val="0"/></a:srgbClr></a:solidFill></a:ln>` +
    `</p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="zh-CN"/></a:p></p:txBody></p:sp>`
  );
}

function buildMorphAlternateContentXml(durationMs: number): string {
  const dur = Math.max(50, Math.min(60000, Math.round(durationMs)));
  return (
    `<mc:AlternateContent xmlns:mc="${MC_NS}">` +
    `<mc:Choice xmlns:p159="${P159_NS}" Requires="p159">` +
    `<p:transition spd="med" xmlns:p14="${P14_NS}" p14:dur="${dur}"><p159:morph option="byObject"/></p:transition>` +
    `</mc:Choice><mc:Fallback><p:transition spd="med"><p:fade/></p:transition></mc:Fallback></mc:AlternateContent>`
  );
}

function sanitizeSlideNames(
  slideXml: string,
  slideNumber: number,
  whitelist: ReadonlyMap<string, string>,
  leaksOut: OoxmlLeakEntry[],
): { readonly xml: string; readonly appliedCount: number; readonly strippedCount: number } {
  let appliedCount = 0;
  let strippedCount = 0;
  const updated = slideXml.replace(/<p:cNvPr\b([^>]*?)(\/?)>/g, (full, rawAttrs: string, selfClose: string) => {
    const attrs = parseXmlAttrs(rawAttrs);
    const shapeId = attrs['id'] ?? '';
    const currentName = attrs['name'] ?? '';
    const blockId = parseSemanticDescr(attrs['descr'])?.b;

    if (blockId && whitelist.has(blockId)) {
      const targetName = whitelist.get(blockId)!;
      appliedCount += 1;
      return currentName === targetName ? full : `<p:cNvPr${setXmlAttr(rawAttrs, 'name', targetName)}${selfClose}>`;
    }
    if (currentName.startsWith('!!')) {
      const cleaned = currentName.replace(/^!+/, '').trim() || blockId || `shape_${shapeId || 'sanitized'}`;
      strippedCount += 1;
      leaksOut.push({
        slideNumber, shapeId, ...(blockId ? { blockId } : {}), originalName: currentName, sanitizedName: cleaned,
      });
      return `<p:cNvPr${setXmlAttr(rawAttrs, 'name', cleaned)}${selfClose}>`;
    }
    return full;
  });
  return { xml: updated, appliedCount, strippedCount };
}

function injectGhostsIntoSlide(
  slideXml: string,
  ghosts: readonly MorphGhostSpec[],
): { readonly xml: string; readonly injectedCount: number } {
  if (ghosts.length === 0) return { xml: slideXml, injectedCount: 0 };
  const closeIdx = slideXml.lastIndexOf('</p:spTree>');
  if (closeIdx < 0) return { xml: slideXml, injectedCount: 0 };

  const { ids, maxId } = collectUsedShapeIds(slideXml);
  let nextId = Math.max(9000, maxId + 1);
  const fragments: string[] = [];

  for (const ghost of ghosts) {
    if (slideXml.includes(`&quot;b&quot;:&quot;${ghost.ghostBlockId}&quot;`) || slideXml.includes(`"b":"${ghost.ghostBlockId}"`)) {
      continue;
    }
    while (ids.has(nextId)) nextId += 1;
    ids.add(nextId);
    fragments.push(buildGhostShapeXml(ghost, nextId));
    nextId += 1;
  }
  if (fragments.length === 0) return { xml: slideXml, injectedCount: 0 };
  return { xml: `${slideXml.slice(0, closeIdx)}${fragments.join('')}${slideXml.slice(closeIdx)}`, injectedCount: fragments.length };
}

function injectMorphTransitionIntoSlide(
  slideXml: string,
  durationMs: number,
): { readonly xml: string; readonly removedBareCount: number } {
  const cSldCloseTag = '</p:cSld>';
  const cSldEnd = slideXml.lastIndexOf(cSldCloseTag);
  const sldClose = slideXml.lastIndexOf('</p:sld>');
  if (cSldEnd < 0 || sldClose < cSldEnd) return { xml: slideXml, removedBareCount: 0 };

  const splitAt = cSldEnd + cSldCloseTag.length;
  const head = slideXml.slice(0, splitAt);
  let tail = slideXml.slice(splitAt, sldClose);
  const footer = slideXml.slice(sldClose);

  tail = tail.replace(/<mc:AlternateContent\b[\s\S]*?<\/mc:AlternateContent>/g, (blk) =>
    /<p:transition\b|<p159:morph\b/.test(blk) ? '' : blk,
  );
  let removedBareCount = 0;
  tail = tail.replace(/<p:transition\b[^>]*\/>|<p:transition\b[^>]*>[\s\S]*?<\/p:transition>/g, () => {
    removedBareCount += 1;
    return '';
  });

  const transitionXml = buildMorphAlternateContentXml(durationMs);
  const clrEnd = /<\/p:clrMapOvr>|<p:clrMapOvr\b[^>]*\/>/.exec(tail);
  let insertIdx: number;
  if (clrEnd) {
    insertIdx = clrEnd.index + clrEnd[0].length;
  } else {
    const afterSlot = /<p:(?:timing|extLst)\b/.exec(tail);
    insertIdx = afterSlot ? afterSlot.index : tail.length;
  }
  return { xml: `${head}${tail.slice(0, insertIdx)}${transitionXml}${tail.slice(insertIdx)}${footer}`, removedBareCount };
}

/** Runs deterministic OOXML Morph sanitization and injection on an already-loaded JSZip archive. */
export async function postProcessMorphPptxInZip(
  zip: JSZip,
  plan: MorphPostProcInput,
  pptxPathLabel = '<in-memory.pptx>',
): Promise<OoxmlPostProcResult> {
  const slidePaths = await resolveOrderedSlidePaths(zip);
  const planBySlide = new Map<number, SlideMorphPlan>((plan.slides ?? []).map((s) => [s.slideNumber, s]));
  const morphSlides = new Set<number>(plan.morphSlideNumbers ?? []);
  for (const sp of plan.slides ?? []) if (sp.enableMorphTransition) morphSlides.add(sp.slideNumber);

  let modified = false;
  let appliedMorphNameCount = 0;
  let strippedLeakCount = 0;
  let removedBareTransitionCount = 0;
  let injectedGhostCount = 0;
  const strippedLeaks: OoxmlLeakEntry[] = [];
  const morphTransitionSlides: number[] = [];

  for (let i = 0; i < slidePaths.length; i += 1) {
    const slideNumber = i + 1;
    const slidePath = slidePaths[i];
    const originalXml = await zip.file(slidePath)?.async('string');
    if (!originalXml) continue;

    const slidePlan = planBySlide.get(slideNumber);
    const whitelist = plan.whitelistBySlide?.get(slideNumber) ?? slidePlan?.whitelist ?? new Map<string, string>();

    let xml = originalXml;
    const nameRes = sanitizeSlideNames(xml, slideNumber, whitelist, strippedLeaks);
    xml = nameRes.xml;
    appliedMorphNameCount += nameRes.appliedCount;
    strippedLeakCount += nameRes.strippedCount;

    if (slidePlan && slidePlan.ghosts.length > 0) {
      const ghostRes = injectGhostsIntoSlide(xml, slidePlan.ghosts);
      xml = ghostRes.xml;
      injectedGhostCount += ghostRes.injectedCount;
    }
    if (morphSlides.has(slideNumber)) {
      const transRes = injectMorphTransitionIntoSlide(xml, slidePlan?.morphDurationMs ?? DEFAULT_MORPH_DURATION_MS);
      xml = transRes.xml;
      removedBareTransitionCount += transRes.removedBareCount;
      morphTransitionSlides.push(slideNumber);
    }
    if (xml !== originalXml) {
      zip.file(slidePath, xml);
      modified = true;
    }
  }

  return {
    pptxPath: pptxPathLabel, modified, slideCount: slidePaths.length, appliedMorphNameCount,
    strippedLeakCount, strippedLeaks, morphTransitionSlides, removedBareTransitionCount,
    injectedGhostCount, flattenedCardIds: [...(plan.flattenedCardIds ?? [])],
  };
}

/** Deterministic file-level OOXML Morph post-processor & leak sanitizer for a `.pptx` on disk. */
export async function postProcessMorphPptx(
  pptxPath: string,
  plan: MorphPostProcInput,
): Promise<OoxmlPostProcResult> {
  const zip = await JSZip.loadAsync(readFileSync(pptxPath));
  const result = await postProcessMorphPptxInZip(zip, plan, pptxPath);
  if (result.modified) {
    writeFileSync(pptxPath, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  }
  return result;
}
