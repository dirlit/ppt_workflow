/**
 * Direct OOXML bounding-box extractor (JSZip-based, zero external XML parser).
 * Extracts a:xfrm / p:xfrm (with placeholder inheritance from slideLayout -> slideMaster)
 * and p:cNvPr/@descr semantic tags ("pptwf:{...}"), normalized 0..1 against p:sldSz.
 */

import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import JSZip from 'jszip';
import {
  PPTWF_DESCR_PREFIX,
  type BBox,
  type BBoxEntry,
  type SemanticDescrTag,
} from '../types/ir.ts';

export const EMU_PER_PX = 9525;
export const DEFAULT_SLIDE_CX_EMU = 12192000;
export const DEFAULT_SLIDE_CY_EMU = 6858000;

interface EmuRect { readonly x: number; readonly y: number; readonly w: number; readonly h: number; }
interface GroupXfrm {
  readonly offX: number; readonly offY: number; readonly extCx: number; readonly extCy: number;
  readonly chOffX: number; readonly chOffY: number; readonly chExtCx: number; readonly chExtCy: number;
}
interface PlaceholderMap {
  readonly byIdx: ReadonlyMap<string, EmuRect>;
  readonly byType: ReadonlyMap<string, EmuRect>;
}

const SHAPE_TAGS = new Set(['p:sp', 'p:pic', 'p:graphicFrame', 'p:cxnSp', 'p:grpSp']);

export function unescapeXml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&');
}

export function parseXmlAttrs(tagText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(tagText)) !== null) {
    attrs[match[1]] = unescapeXml(match[2] ?? match[3] ?? '');
  }
  return attrs;
}

export function resolveRelTarget(partPath: string, target: string): string {
  const clean = target.split('#')[0];
  if (clean.startsWith('/')) return clean.replace(/^\/+/, '');
  return posix.normalize(posix.join(posix.dirname(partPath), clean));
}

export function relsPathForPart(partPath: string): string {
  return posix.join(posix.dirname(partPath), '_rels', `${posix.basename(partPath)}.rels`);
}

export function formatSemanticDescr(tag: SemanticDescrTag): string {
  const payload = tag.e !== undefined ? { b: tag.b, e: tag.e } : { b: tag.b };
  return `${PPTWF_DESCR_PREFIX}${JSON.stringify(payload)}`;
}

export function parseSemanticDescr(descr: string | undefined): SemanticDescrTag | undefined {
  if (!descr) return undefined;
  const decoded = unescapeXml(descr).trim();
  if (!decoded.startsWith(PPTWF_DESCR_PREFIX)) return undefined;
  const body = decoded.slice(PPTWF_DESCR_PREFIX.length).trim();
  if (body.length === 0) return undefined;
  if (!body.startsWith('{')) return { b: body };
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec['b'] !== 'string' || rec['b'].trim().length === 0) return undefined;
    const e = typeof rec['e'] === 'string' && rec['e'].trim().length > 0 ? rec['e'] : undefined;
    return e !== undefined ? { b: rec['b'], e } : { b: rec['b'] };
  } catch {
    return undefined;
  }
}

function round6(val: number): number {
  return Math.round(val * 1_000_000) / 1_000_000;
}

function normalizePhType(rawType: string | undefined): string {
  if (!rawType || rawType === 'subTitle') return 'body';
  return rawType === 'ctrTitle' ? 'title' : rawType;
}

function parseDirectXfrm(xml: string): EmuRect | undefined {
  const inner = /<(?:a|p):xfrm\b[^>]*>([\s\S]*?)<\/(?:a|p):xfrm>/.exec(xml)?.[1];
  if (!inner) return undefined;
  const off = parseXmlAttrs(/<a:off\b([^>]*)\/>/.exec(inner)?.[1] ?? '');
  const ext = parseXmlAttrs(/<a:ext\b([^>]*)\/>/.exec(inner)?.[1] ?? '');
  const [x, y, w, h] = [off['x'], off['y'], ext['cx'], ext['cy']].map(Number);
  return [x, y, w, h].every(Number.isFinite) ? { x, y, w, h } : undefined;
}

function parseGroupXfrm(grpXml: string): GroupXfrm | undefined {
  const pr = /<p:grpSpPr\b[^>]*>([\s\S]*?)<\/p:grpSpPr>/.exec(grpXml)?.[1];
  const inner = pr ? /<a:xfrm\b[^>]*>([\s\S]*?)<\/a:xfrm>/.exec(pr)?.[1] : undefined;
  if (!inner) return undefined;
  const off = parseXmlAttrs(/<a:off\b([^>]*)\/>/.exec(inner)?.[1] ?? '');
  const ext = parseXmlAttrs(/<a:ext\b([^>]*)\/>/.exec(inner)?.[1] ?? '');
  const chOff = parseXmlAttrs(/<a:chOff\b([^>]*)\/>/.exec(inner)?.[1] ?? '');
  const chExt = parseXmlAttrs(/<a:chExt\b([^>]*)\/>/.exec(inner)?.[1] ?? '');
  const n = [off['x'], off['y'], ext['cx'], ext['cy'], chOff['x'], chOff['y'], chExt['cx'], chExt['cy']].map(Number);
  if (n.some((v) => !Number.isFinite(v))) return undefined;
  return {
    offX: n[0], offY: n[1], extCx: n[2], extCy: n[3],
    chOffX: n[4], chOffY: n[5], chExtCx: n[6], chExtCy: n[7],
  };
}

function applyGroupTransform(rect: EmuRect, gx: GroupXfrm): EmuRect {
  const sx = gx.chExtCx !== 0 ? gx.extCx / gx.chExtCx : 1;
  const sy = gx.chExtCy !== 0 ? gx.extCy / gx.chExtCy : 1;
  return {
    x: Math.round(gx.offX + (rect.x - gx.chOffX) * sx),
    y: Math.round(gx.offY + (rect.y - gx.chOffY) * sy),
    w: Math.round(rect.w * sx),
    h: Math.round(rect.h * sy),
  };
}

function extractDirectShapeNodes(containerXml: string): Array<{ tag: string; xml: string }> {
  const results: Array<{ tag: string; xml: string }> = [];
  const tagRe = /<(\/?)([a-zA-Z_][\w:.-]*)(\s[^<>]*?)?(\/?)>/g;
  let depth = 0;
  let activeTag: string | null = null;
  let activeStart = -1;
  let match: RegExpExecArray | null;

  while ((match = tagRe.exec(containerXml)) !== null) {
    const isClose = match[1] === '/';
    const tagName = match[2];
    const isSelfClose = match[4] === '/';
    if (!isClose) {
      if (depth === 0 && SHAPE_TAGS.has(tagName)) {
        if (isSelfClose) { results.push({ tag: tagName, xml: match[0] }); continue; }
        activeTag = tagName;
        activeStart = match.index;
      }
      if (!isSelfClose) depth += 1;
    } else {
      depth = Math.max(0, depth - 1);
      if (depth === 0 && activeTag === tagName && activeStart >= 0) {
        results.push({ tag: activeTag, xml: containerXml.slice(activeStart, tagRe.lastIndex) });
        activeTag = null;
        activeStart = -1;
      }
    }
  }
  return results;
}

function extractSpTreeInner(xml: string): string {
  const start = xml.indexOf('<p:spTree');
  const openEnd = start >= 0 ? xml.indexOf('>', start) : -1;
  const close = xml.lastIndexOf('</p:spTree>');
  return openEnd >= 0 && close > openEnd ? xml.slice(openEnd + 1, close) : '';
}

function buildPlaceholderMap(xml: string): PlaceholderMap {
  const byIdx = new Map<string, EmuRect>();
  const byType = new Map<string, EmuRect>();
  for (const node of extractDirectShapeNodes(extractSpTreeInner(xml))) {
    const phMatch = /<p:ph\b([^>]*)\/?>/.exec(node.xml);
    const xfrm = phMatch ? parseDirectXfrm(node.xml) : undefined;
    if (!phMatch || !xfrm) continue;
    const attrs = parseXmlAttrs(phMatch[1]);
    if (attrs['idx'] !== undefined) byIdx.set(attrs['idx'], xfrm);
    const normType = normalizePhType(attrs['type']);
    if (!byType.has(normType)) byType.set(normType, xfrm);
  }
  return { byIdx, byType };
}

async function findRelByTypeSuffix(
  zip: JSZip,
  partPath: string,
  suffix: string,
): Promise<string | undefined> {
  const relsXml = await zip.file(relsPathForPart(partPath))?.async('string');
  if (!relsXml) return undefined;
  for (const m of relsXml.matchAll(/<Relationship\b([^>]*)\/>/g)) {
    const attrs = parseXmlAttrs(m[1]);
    if (attrs['Type']?.endsWith(suffix) && attrs['Target']) {
      return resolveRelTarget(partPath, attrs['Target']);
    }
  }
  return undefined;
}

async function resolveSlidePaths(zip: JSZip): Promise<string[]> {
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

async function readSlideSizeEmu(zip: JSZip): Promise<{ cx: number; cy: number }> {
  const presXml = await zip.file('ppt/presentation.xml')?.async('string');
  const attrs = presXml ? parseXmlAttrs(/<p:sldSz\b([^>]*)\/>/.exec(presXml)?.[1] ?? '') : {};
  const cx = Number(attrs['cx']);
  const cy = Number(attrs['cy']);
  return {
    cx: Number.isFinite(cx) && cx > 0 ? cx : DEFAULT_SLIDE_CX_EMU,
    cy: Number.isFinite(cy) && cy > 0 ? cy : DEFAULT_SLIDE_CY_EMU,
  };
}

function resolveInheritedXfrm(
  nodeXml: string,
  layoutPh?: PlaceholderMap,
  masterPh?: PlaceholderMap,
): EmuRect | undefined {
  const direct = parseDirectXfrm(nodeXml);
  if (direct) return direct;
  const phMatch = /<p:ph\b([^>]*)\/?>/.exec(nodeXml);
  if (!phMatch) return undefined;
  const attrs = parseXmlAttrs(phMatch[1]);
  if (attrs['idx'] !== undefined) {
    const byIdx = layoutPh?.byIdx.get(attrs['idx']) ?? masterPh?.byIdx.get(attrs['idx']);
    if (byIdx) return byIdx;
  }
  const normType = normalizePhType(attrs['type']);
  return layoutPh?.byType.get(normType) ?? masterPh?.byType.get(normType);
}

function collectEntriesFromContainer(
  containerXml: string,
  slideSize: { cx: number; cy: number },
  layoutPh: PlaceholderMap | undefined,
  masterPh: PlaceholderMap | undefined,
  groupChain: readonly GroupXfrm[],
  out: BBoxEntry[],
): void {
  for (const node of extractDirectShapeNodes(containerXml)) {
    if (node.tag === 'p:grpSp') {
      const openEnd = node.xml.indexOf('>');
      const closeStart = node.xml.lastIndexOf('</p:grpSp>');
      if (openEnd >= 0 && closeStart > openEnd) {
        const gx = parseGroupXfrm(node.xml);
        const nextChain = gx ? [gx, ...groupChain] : groupChain;
        collectEntriesFromContainer(node.xml.slice(openEnd + 1, closeStart), slideSize, layoutPh, masterPh, nextChain, out);
      }
      continue;
    }
    const cNvPrMatch = /<p:cNvPr\b([^>]*)\/?>/.exec(node.xml);
    let rect = cNvPrMatch ? resolveInheritedXfrm(node.xml, layoutPh, masterPh) : undefined;
    if (!cNvPrMatch || !rect) continue;
    for (const gx of groupChain) rect = applyGroupTransform(rect, gx);

    const attrs = parseXmlAttrs(cNvPrMatch[1]);
    const tag = parseSemanticDescr(attrs['descr']);
    const norm: BBox = {
      x: round6(rect.x / slideSize.cx),
      y: round6(rect.y / slideSize.cy),
      w: round6(rect.w / slideSize.cx),
      h: round6(rect.h / slideSize.cy),
    };
    out.push({
      shapeId: attrs['id'] ?? '',
      shapeName: attrs['name'] ?? '',
      ...(tag ? { blockId: tag.b } : {}),
      ...(tag?.e !== undefined ? { elementRole: tag.e } : {}),
      norm,
      emu: rect,
    });
  }
}

async function extractFromSlidePart(
  zip: JSZip,
  slidePartPath: string,
  slideSize: { cx: number; cy: number },
): Promise<readonly BBoxEntry[]> {
  const slideXml = await zip.file(slidePartPath)?.async('string');
  if (!slideXml) throw new Error(`Slide part not found in package: ${slidePartPath}`);
  const layoutPath = await findRelByTypeSuffix(zip, slidePartPath, '/slideLayout');
  const layoutXml = layoutPath ? await zip.file(layoutPath)?.async('string') : undefined;
  const masterPath = layoutPath ? await findRelByTypeSuffix(zip, layoutPath, '/slideMaster') : undefined;
  const masterXml = masterPath ? await zip.file(masterPath)?.async('string') : undefined;

  const entries: BBoxEntry[] = [];
  collectEntriesFromContainer(
    extractSpTreeInner(slideXml),
    slideSize,
    layoutXml ? buildPlaceholderMap(layoutXml) : undefined,
    masterXml ? buildPlaceholderMap(masterXml) : undefined,
    [],
    entries,
  );
  return entries;
}

export async function extractSlideBBoxes(pptxPath: string, slideIndex = 1): Promise<readonly BBoxEntry[]> {
  if (!Number.isInteger(slideIndex) || slideIndex < 1) {
    throw new Error(`slideIndex must be a 1-based positive integer, got ${slideIndex}`);
  }
  const zip = await JSZip.loadAsync(readFileSync(pptxPath));
  const slidePaths = await resolveSlidePaths(zip);
  const targetPath = slidePaths[slideIndex - 1];
  if (!targetPath) {
    throw new Error(`Slide index ${slideIndex} out of range (package has ${slidePaths.length} slides).`);
  }
  return extractFromSlidePart(zip, targetPath, await readSlideSizeEmu(zip));
}

export async function extractAllSlideBBoxes(pptxPath: string): Promise<ReadonlyMap<number, readonly BBoxEntry[]>> {
  const zip = await JSZip.loadAsync(readFileSync(pptxPath));
  const slidePaths = await resolveSlidePaths(zip);
  const slideSize = await readSlideSizeEmu(zip);
  const result = new Map<number, readonly BBoxEntry[]>();
  for (let i = 0; i < slidePaths.length; i += 1) {
    result.set(i + 1, await extractFromSlidePart(zip, slidePaths[i], slideSize));
  }
  return result;
}
