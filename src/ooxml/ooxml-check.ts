/**
 * Black-box OOXML (.pptx) package unpack validator.
 * Checks ZIP integrity, XML well-formedness, <p:sld>/<p:cSld> child order (including M3
 * <mc:AlternateContent> Morph transitions and dual-transition mutual exclusion),
 * zero dangling .rels targets, per-slide p:cNvPr/@id uniqueness, pptwf: @descr integrity,
 * and optional M3 Morph whitelist / leak / transition assertions.
 */

import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import JSZip from 'jszip';
import { PPTWF_DESCR_PREFIX, type DiagnosticItem, type OoxmlCheckResult } from '../types/ir.ts';
import { parseSemanticDescr, parseXmlAttrs, resolveRelTarget } from './bbox-extract.ts';

export interface OoxmlCheckOptions {
  readonly expectedBlockIds?: readonly string[];
  /** 1-based slideNumber -> Map<blockId, exact whitelisted `!!...` shape name>. */
  readonly morphWhitelistBySlide?: ReadonlyMap<number, ReadonlyMap<string, string>>;
  /** 1-based slideNumbers that must contain valid `p159:morph` + `<mc:Fallback><p:fade/>`. */
  readonly requireMorphSlides?: readonly number[];
}

const REQUIRED_PARTS = ['[Content_Types].xml', '_rels/.rels', 'ppt/presentation.xml'] as const;
const SLD_CHILD_SLOTS: Readonly<Record<string, number>> = {
  cSld: 0, clrMapOvr: 1, transition: 2, AlternateContent: 2, timing: 3, extLst: 4,
};
const CSLD_CHILD_SLOTS: Readonly<Record<string, number>> = {
  bg: 0, spTree: 1, custDataLst: 2, controls: 3, extLst: 4,
};

function ooxmlErr(code: string, message: string, extra?: { readonly path?: string; readonly blockId?: string }): DiagnosticItem {
  return { code, severity: 'error', category: 'ooxml', message, ...extra };
}

function localName(tag: string): string {
  const idx = tag.indexOf(':');
  return idx >= 0 ? tag.slice(idx + 1) : tag;
}

function stripXmlNonMarkup(xml: string): string {
  return xml
    .replace(/^\uFEFF/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '');
}

function validateXmlWellFormed(xml: string, partPath: string): DiagnosticItem | undefined {
  const stripped = stripXmlNonMarkup(xml);
  const stack: string[] = [];
  for (let i = 0; i < stripped.length;) {
    const lt = stripped.indexOf('<', i);
    if (lt < 0) break;
    const gt = stripped.indexOf('>', lt + 1);
    if (gt < 0) return ooxmlErr('OOXML_MALFORMED_XML', `Unclosed XML tag bracket in ${partPath}.`, { path: partPath });
    const raw = stripped.slice(lt + 1, gt).trim();
    if (raw.length === 0) return ooxmlErr('OOXML_MALFORMED_XML', `Empty XML tag <> in ${partPath}.`, { path: partPath });
    if (raw.startsWith('/')) {
      const closeName = raw.slice(1).trim();
      const expected = stack.pop();
      if (expected !== closeName) {
        return ooxmlErr('OOXML_MALFORMED_XML', `Mismatched closing tag </${closeName}> (expected </${expected ?? 'EOF'}>) in ${partPath}.`, { path: partPath });
      }
    } else if (!raw.endsWith('/')) {
      const nameMatch = /^([a-zA-Z_][\w:.-]*)/.exec(raw);
      if (!nameMatch) return ooxmlErr('OOXML_MALFORMED_XML', `Invalid XML tag "<${raw.slice(0, 24)}>" in ${partPath}.`, { path: partPath });
      stack.push(nameMatch[1]);
    }
    i = gt + 1;
  }
  if (stack.length > 0) return ooxmlErr('OOXML_MALFORMED_XML', `Unclosed XML element(s) [${stack.join(', ')}] in ${partPath}.`, { path: partPath });
  return undefined;
}

function extractDirectChildLocalNames(xml: string, targetLocalName: string): string[] | undefined {
  const stripped = stripXmlNonMarkup(xml);
  const tagRe = /<(\/?)([a-zA-Z_][\w:.-]*)(?:\s[^<>]*?)?(\/?)>/g;
  let inside = false;
  let depth = 0;
  const children: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(stripped)) !== null) {
    const isClose = m[1] === '/';
    const name = localName(m[2]);
    const isSelfClose = m[3] === '/';
    if (!inside) {
      if (!isClose && name === targetLocalName) { if (isSelfClose) return []; inside = true; depth = 0; }
      continue;
    }
    if (!isClose) {
      if (depth === 0) children.push(name);
      if (!isSelfClose) depth += 1;
    } else {
      if (depth === 0 && name === targetLocalName) return children;
      depth = Math.max(0, depth - 1);
    }
  }
  return inside ? children : undefined;
}

function validateSequenceOrder(
  children: readonly string[] | undefined,
  slotMap: Readonly<Record<string, number>>,
  requiredChild: string,
  containerLabel: string,
  partPath: string,
  issues: DiagnosticItem[],
): void {
  if (!children) {
    issues.push(ooxmlErr('OOXML_SLIDE_CHILD_ORDER', `Missing <${containerLabel}> element in ${partPath}.`, { path: partPath }));
    return;
  }
  let maxSlot = -1;
  const seenNames = new Set<string>();
  const seenSlots = new Set<number>();
  for (const child of children) {
    const slot = slotMap[child];
    if (slot === undefined) {
      issues.push(ooxmlErr('OOXML_SLIDE_CHILD_ORDER', `Unexpected child <${child}> in <${containerLabel}> (${partPath}).`, { path: partPath }));
      continue;
    }
    if (seenNames.has(child)) {
      issues.push(ooxmlErr('OOXML_SLIDE_CHILD_ORDER', `Duplicate child <${child}> in <${containerLabel}> (${partPath}).`, { path: partPath }));
    } else if (seenSlots.has(slot) && containerLabel === 'p:sld' && slot === 2) {
      issues.push(ooxmlErr('OOXML_DUAL_TRANSITION', `<p:sld> cannot contain both bare <p:transition> and <mc:AlternateContent> transition (${partPath}).`, { path: partPath }));
    }
    if (slot < maxSlot) {
      issues.push(ooxmlErr('OOXML_SLIDE_CHILD_ORDER', `Illegal child order in <${containerLabel}>: <${child}> out of sequence (${partPath}).`, { path: partPath }));
    }
    seenNames.add(child);
    seenSlots.add(slot);
    maxSlot = Math.max(maxSlot, slot);
  }
  if (!seenNames.has(requiredChild)) {
    issues.push(ooxmlErr('OOXML_SLIDE_CHILD_ORDER', `Required child <${requiredChild}> missing from <${containerLabel}> (${partPath}).`, { path: partPath }));
  }
}

function validateRequiredMorphTransition(slideXml: string, slidePath: string, issues: DiagnosticItem[]): void {
  const cSldEnd = slideXml.lastIndexOf('</p:cSld>');
  const sldClose = slideXml.lastIndexOf('</p:sld>');
  const tail = cSldEnd >= 0 && sldClose > cSldEnd ? slideXml.slice(cSldEnd + '</p:cSld>'.length, sldClose) : '';
  const altMatch = /<mc:AlternateContent\b[\s\S]*?<\/mc:AlternateContent>/.exec(tail);
  if (!altMatch) {
    issues.push(ooxmlErr('OOXML_MORPH_TRANSITION_INVALID', `Required Morph <mc:AlternateContent> missing in ${slidePath}.`, { path: slidePath }));
    return;
  }
  const block = altMatch[0];
  const hasChoice = /<mc:Choice\b[^>]*\bRequires="p159"[\s\S]*?<p159:morph\b[\s\S]*?<\/mc:Choice>/.test(block);
  const hasFallbackFade = /<mc:Fallback\b[^>]*>[\s\S]*?<p:transition\b[\s\S]*?<p:fade\b[\s\S]*?<\/mc:Fallback>/.test(block);
  if (!hasChoice || !hasFallbackFade) {
    issues.push(ooxmlErr('OOXML_MORPH_TRANSITION_INVALID', `Morph transition in ${slidePath} requires <mc:Choice Requires="p159"><p:transition><p159:morph/></p:transition></mc:Choice> and <mc:Fallback><p:transition><p:fade/></p:transition></mc:Fallback>.`, { path: slidePath }));
  }
}

function resolveRelsTargetPath(relsPath: string, target: string): string {
  const clean = target.split('#')[0];
  if (clean.startsWith('/')) return clean.replace(/^\/+/, '');
  const normalized = relsPath.replace(/\\/g, '/');
  let ownerDir = '';
  if (normalized !== '_rels/.rels') {
    const dir = posix.dirname(normalized);
    ownerDir = dir.endsWith('/_rels') ? dir.slice(0, -'/_rels'.length) : dir === '_rels' ? '' : dir;
  }
  return posix.normalize(ownerDir ? posix.join(ownerDir, clean) : clean);
}

async function resolveOrderedSlides(zip: JSZip, allFiles: readonly string[]): Promise<string[]> {
  const presXml = await zip.file('ppt/presentation.xml')?.async('string');
  const relsXml = await zip.file('ppt/_rels/presentation.xml.rels')?.async('string');
  if (presXml && relsXml) {
    const map = new Map<string, string>();
    for (const m of relsXml.matchAll(/<Relationship\b([^>]*)\/>/g)) {
      const a = parseXmlAttrs(m[1]);
      if (a['Id'] && a['Target']) map.set(a['Id'], resolveRelTarget('ppt/presentation.xml', a['Target']));
    }
    const ordered: string[] = [];
    for (const m of presXml.matchAll(/<p:sldId\b([^>]*)\/>/g)) {
      const target = map.get(parseXmlAttrs(m[1])['r:id'] ?? '');
      if (target && zip.file(target)) ordered.push(target);
    }
    if (ordered.length > 0) return ordered;
  }
  return allFiles
    .filter((p) => /^ppt\/slides\/slide\d+\.xml$/i.test(p))
    .sort((a, b) => Number(a.match(/\d+/)?.[0] ?? 0) - Number(b.match(/\d+/)?.[0] ?? 0));
}

export async function checkOoxmlPackage(pptxPath: string, options?: OoxmlCheckOptions): Promise<OoxmlCheckResult> {
  const issues: DiagnosticItem[] = [];
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(readFileSync(pptxPath));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, pptxPath, slideCount: 0, taggedBlockIds: [], issues: [ooxmlErr('OOXML_INVALID_ZIP', `Failed to unpack OOXML ZIP archive: ${detail}`, { path: pptxPath })] };
  }

  for (const req of REQUIRED_PARTS) {
    if (!zip.file(req)) issues.push(ooxmlErr('OOXML_MISSING_PART', `Required OOXML part missing: ${req}`, { path: req }));
  }
  const allFiles = Object.keys(zip.files).filter((p) => !zip.files[p].dir);
  const fileSet = new Set(allFiles);

  for (const partPath of allFiles) {
    if (!partPath.endsWith('.xml') && !partPath.endsWith('.rels')) continue;
    const xmlIssue = validateXmlWellFormed(await zip.file(partPath)!.async('string'), partPath);
    if (xmlIssue) issues.push(xmlIssue);
  }

  for (const relsPath of allFiles.filter((p) => p.endsWith('.rels'))) {
    const xml = await zip.file(relsPath)!.async('string');
    const seenIds = new Set<string>();
    for (const m of xml.matchAll(/<Relationship\b([^>]*)\/>/g)) {
      const attrs = parseXmlAttrs(m[1]);
      const id = attrs['Id'] ?? '';
      const target = attrs['Target'] ?? '';
      if (id.length > 0) {
        if (seenIds.has(id)) issues.push(ooxmlErr('OOXML_DUPLICATE_REL_ID', `Duplicate relationship Id "${id}" in ${relsPath}.`, { path: relsPath }));
        seenIds.add(id);
      }
      if (attrs['TargetMode'] === 'External' || target.length === 0) continue;
      const resolved = resolveRelsTargetPath(relsPath, target);
      if (resolved.startsWith('..') || !fileSet.has(resolved)) {
        issues.push(ooxmlErr('OOXML_DANGLING_REL', `Dangling relationship ${id || '(no Id)'} -> "${target}" (resolved "${resolved}") missing from package.`, { path: relsPath }));
      }
    }
  }

  const slideParts = await resolveOrderedSlides(zip, allFiles);
  const requiredMorphSet = new Set<number>(options?.requireMorphSlides ?? []);
  const checkWhitelist = options?.morphWhitelistBySlide !== undefined;
  const taggedBlockIds: string[] = [];
  const seenBlockIds = new Set<string>();

  for (let i = 0; i < slideParts.length; i += 1) {
    const slideNumber = i + 1;
    const slidePath = slideParts[i];
    const xml = await zip.file(slidePath)!.async('string');
    validateSequenceOrder(extractDirectChildLocalNames(xml, 'sld'), SLD_CHILD_SLOTS, 'cSld', 'p:sld', slidePath, issues);
    validateSequenceOrder(extractDirectChildLocalNames(xml, 'cSld'), CSLD_CHILD_SLOTS, 'spTree', 'p:cSld', slidePath, issues);
    if (requiredMorphSet.has(slideNumber)) validateRequiredMorphTransition(xml, slidePath, issues);

    const slideWhitelist = options?.morphWhitelistBySlide?.get(slideNumber);
    const seenIds = new Set<string>();
    for (const cm of xml.matchAll(/<p:cNvPr\b([^>]*)\/?>/g)) {
      const attrs = parseXmlAttrs(cm[1]);
      const id = attrs['id'];
      const shapeName = attrs['name'] ?? '';
      if (!id || !/^\d+$/.test(id)) issues.push(ooxmlErr('OOXML_INVALID_CNVPR_ID', `Invalid p:cNvPr/@id "${id ?? ''}" in ${slidePath}.`, { path: slidePath }));
      else if (seenIds.has(id)) issues.push(ooxmlErr('OOXML_DUPLICATE_CNVPR_ID', `Duplicate p:cNvPr/@id="${id}" in ${slidePath}.`, { path: slidePath }));
      else seenIds.add(id);

      const rawDescr = attrs['descr'];
      const hasPrefix = Boolean(rawDescr && rawDescr.trim().startsWith(PPTWF_DESCR_PREFIX));
      const parsed = hasPrefix ? parseSemanticDescr(rawDescr) : undefined;
      if (hasPrefix) {
        if (!parsed) issues.push(ooxmlErr('OOXML_INVALID_SEMANTIC_TAG', `Malformed @descr tag "${rawDescr}" on id=${id ?? '?'} in ${slidePath}.`, { path: slidePath }));
        else if (!seenBlockIds.has(parsed.b)) { seenBlockIds.add(parsed.b); taggedBlockIds.push(parsed.b); }
      }

      if (checkWhitelist) {
        const expected = parsed ? slideWhitelist?.get(parsed.b) : undefined;
        if (shapeName.startsWith('!!') && expected !== shapeName) {
          issues.push(ooxmlErr('OOXML_MORPH_LEAK', `Non-whitelisted "!!" shape name "${shapeName}" on id=${id ?? '?'} in ${slidePath}.`, { path: slidePath, ...(parsed ? { blockId: parsed.b } : {}) }));
        } else if (expected !== undefined && shapeName !== expected) {
          issues.push(ooxmlErr('OOXML_MORPH_NAME_MISMATCH', `Whitelisted block "${parsed!.b}" expected "${expected}" but got "${shapeName}" in ${slidePath}.`, { path: slidePath, blockId: parsed!.b }));
        }
      }
    }
  }

  for (const expectedId of options?.expectedBlockIds ?? []) {
    if (!seenBlockIds.has(expectedId)) {
      issues.push(ooxmlErr('OOXML_MISSING_SEMANTIC_TAG', `Expected blockId "${expectedId}" not found in p:cNvPr/@descr.`, { blockId: expectedId }));
    }
  }

  return { ok: issues.every((i) => i.severity !== 'error'), pptxPath, slideCount: slideParts.length, taggedBlockIds, issues };
}
