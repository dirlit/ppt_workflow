/**
 * Black-box OOXML (.pptx) package unpack validator.
 * Checks ZIP integrity, XML well-formedness, <p:sld>/<p:cSld> child order,
 * zero dangling .rels targets, per-slide p:cNvPr/@id uniqueness, and pptwf: @descr integrity.
 */

import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import JSZip from 'jszip';
import {
  PPTWF_DESCR_PREFIX,
  type DiagnosticItem,
  type OoxmlCheckResult,
} from '../types/ir.ts';
import { parseSemanticDescr, parseXmlAttrs } from './bbox-extract.ts';

export interface OoxmlCheckOptions {
  readonly expectedBlockIds?: readonly string[];
}

const REQUIRED_PARTS = ['[Content_Types].xml', '_rels/.rels', 'ppt/presentation.xml'] as const;
const SLD_CHILD_ORDER = ['cSld', 'clrMapOvr', 'transition', 'timing', 'extLst'] as const;
const CSLD_CHILD_ORDER = ['bg', 'spTree', 'custDataLst', 'controls', 'extLst'] as const;

function ooxmlErr(
  code: string,
  message: string,
  extra?: { readonly path?: string; readonly blockId?: string },
): DiagnosticItem {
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
  let i = 0;
  while (i < stripped.length) {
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
        return ooxmlErr(
          'OOXML_MALFORMED_XML',
          `Mismatched closing tag </${closeName}> (expected </${expected ?? 'EOF'}>) in ${partPath}.`,
          { path: partPath },
        );
      }
    } else if (!raw.endsWith('/')) {
      const nameMatch = /^([a-zA-Z_][\w:.-]*)/.exec(raw);
      if (!nameMatch) {
        return ooxmlErr('OOXML_MALFORMED_XML', `Invalid XML tag "<${raw.slice(0, 24)}>" in ${partPath}.`, { path: partPath });
      }
      stack.push(nameMatch[1]);
    }
    i = gt + 1;
  }
  if (stack.length > 0) {
    return ooxmlErr('OOXML_MALFORMED_XML', `Unclosed XML element(s) [${stack.join(', ')}] in ${partPath}.`, { path: partPath });
  }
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
      if (!isClose && name === targetLocalName) {
        if (isSelfClose) return [];
        inside = true;
        depth = 0;
      }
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
  allowedOrder: readonly string[],
  requiredChild: string,
  containerLabel: string,
  partPath: string,
  issues: DiagnosticItem[],
): void {
  if (!children) {
    issues.push(ooxmlErr('OOXML_SLIDE_CHILD_ORDER', `Missing <${containerLabel}> element in ${partPath}.`, { path: partPath }));
    return;
  }
  let maxIdx = -1;
  const seen = new Set<string>();
  for (const child of children) {
    const idx = allowedOrder.indexOf(child);
    if (idx < 0) {
      issues.push(ooxmlErr('OOXML_SLIDE_CHILD_ORDER', `Unexpected child <${child}> in <${containerLabel}> (${partPath}).`, { path: partPath }));
      continue;
    }
    if (seen.has(child)) {
      issues.push(ooxmlErr('OOXML_SLIDE_CHILD_ORDER', `Duplicate child <${child}> in <${containerLabel}> (${partPath}).`, { path: partPath }));
    }
    if (idx < maxIdx) {
      issues.push(ooxmlErr('OOXML_SLIDE_CHILD_ORDER', `Illegal child order in <${containerLabel}>: <${child}> out of sequence (${partPath}).`, { path: partPath }));
    }
    seen.add(child);
    maxIdx = Math.max(maxIdx, idx);
  }
  if (!seen.has(requiredChild)) {
    issues.push(ooxmlErr('OOXML_SLIDE_CHILD_ORDER', `Required child <${requiredChild}> missing from <${containerLabel}> (${partPath}).`, { path: partPath }));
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

export async function checkOoxmlPackage(
  pptxPath: string,
  options?: OoxmlCheckOptions,
): Promise<OoxmlCheckResult> {
  const issues: DiagnosticItem[] = [];
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(readFileSync(pptxPath));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      pptxPath,
      slideCount: 0,
      taggedBlockIds: [],
      issues: [ooxmlErr('OOXML_INVALID_ZIP', `Failed to unpack OOXML ZIP archive: ${detail}`, { path: pptxPath })],
    };
  }

  for (const required of REQUIRED_PARTS) {
    if (!zip.file(required)) {
      issues.push(ooxmlErr('OOXML_MISSING_PART', `Required OOXML part missing: ${required}`, { path: required }));
    }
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
        if (seenIds.has(id)) {
          issues.push(ooxmlErr('OOXML_DUPLICATE_REL_ID', `Duplicate relationship Id "${id}" in ${relsPath}.`, { path: relsPath }));
        }
        seenIds.add(id);
      }
      if (attrs['TargetMode'] === 'External' || target.length === 0) continue;
      const resolved = resolveRelsTargetPath(relsPath, target);
      if (resolved.startsWith('..') || !fileSet.has(resolved)) {
        issues.push(
          ooxmlErr(
            'OOXML_DANGLING_REL',
            `Dangling relationship ${id || '(no Id)'} -> "${target}" (resolved "${resolved}") missing from package.`,
            { path: relsPath },
          ),
        );
      }
    }
  }

  const slideParts = allFiles
    .filter((p) => /^ppt\/slides\/slide\d+\.xml$/i.test(p))
    .sort((a, b) => Number(a.match(/\d+/)?.[0] ?? 0) - Number(b.match(/\d+/)?.[0] ?? 0));
  const taggedBlockIds: string[] = [];
  const seenBlockIds = new Set<string>();

  for (const slidePath of slideParts) {
    const xml = await zip.file(slidePath)!.async('string');
    validateSequenceOrder(extractDirectChildLocalNames(xml, 'sld'), SLD_CHILD_ORDER, 'cSld', 'p:sld', slidePath, issues);
    validateSequenceOrder(extractDirectChildLocalNames(xml, 'cSld'), CSLD_CHILD_ORDER, 'spTree', 'p:cSld', slidePath, issues);

    const seenIds = new Set<string>();
    for (const cm of xml.matchAll(/<p:cNvPr\b([^>]*)\/?>/g)) {
      const attrs = parseXmlAttrs(cm[1]);
      const id = attrs['id'];
      if (!id || !/^\d+$/.test(id)) {
        issues.push(ooxmlErr('OOXML_INVALID_CNVPR_ID', `Invalid p:cNvPr/@id "${id ?? ''}" in ${slidePath}.`, { path: slidePath }));
      } else if (seenIds.has(id)) {
        issues.push(ooxmlErr('OOXML_DUPLICATE_CNVPR_ID', `Duplicate p:cNvPr/@id="${id}" in ${slidePath}.`, { path: slidePath }));
      } else {
        seenIds.add(id);
      }

      const rawDescr = attrs['descr'];
      if (rawDescr && rawDescr.trim().startsWith(PPTWF_DESCR_PREFIX)) {
        const parsed = parseSemanticDescr(rawDescr);
        if (!parsed) {
          issues.push(
            ooxmlErr('OOXML_INVALID_SEMANTIC_TAG', `Malformed @descr tag "${rawDescr}" on id=${id ?? '?'} in ${slidePath}.`, {
              path: slidePath,
            }),
          );
        } else if (!seenBlockIds.has(parsed.b)) {
          seenBlockIds.add(parsed.b);
          taggedBlockIds.push(parsed.b);
        }
      }
    }
  }

  for (const expectedId of options?.expectedBlockIds ?? []) {
    if (!seenBlockIds.has(expectedId)) {
      issues.push(
        ooxmlErr('OOXML_MISSING_SEMANTIC_TAG', `Expected blockId "${expectedId}" not found in p:cNvPr/@descr.`, {
          blockId: expectedId,
        }),
      );
    }
  }

  return {
    ok: issues.every((i) => i.severity !== 'error'),
    pptxPath,
    slideCount: slideParts.length,
    taggedBlockIds,
    issues,
  };
}
