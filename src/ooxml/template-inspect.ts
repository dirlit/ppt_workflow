/**
 * Read-only OOXML template (.pptx / .potx) inspector.
 * Extracts Theme clrScheme/fontScheme, slide size, true slideLayouts vs sample slides,
 * and flags embedded or referenced CFF OpenType (.otf / OTTO) non-embeddable font risks.
 */

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { extname, join, posix } from 'node:path';
import JSZip from 'jszip';
import type {
  FontRiskItem,
  TemplateLayoutInfo,
  TemplateManifest,
  TemplateSampleSlideInfo,
  ThemeColorScheme,
  ThemeFontScheme,
} from '../types/ir.ts';
import {
  DEFAULT_SLIDE_CX_EMU,
  DEFAULT_SLIDE_CY_EMU,
  EMU_PER_PX,
  parseXmlAttrs,
  relsPathForPart,
  resolveRelTarget,
  unescapeXml,
} from './bbox-extract.ts';

export interface InspectTemplateOptions {
  readonly extraFontFiles?: readonly string[];
  readonly checkSystemFonts?: boolean;
}

const COLOR_SLOTS = [
  'dk1', 'lt1', 'dk2', 'lt2',
  'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6',
  'hlink', 'folHlink',
] as const;

const KNOWN_CFF_FONT_PATTERNS: readonly RegExp[] = [
  /\.otf$/i,
  /\bsource\s+han\b/i,
  /思源(?:黑体|宋体|柔黑)/,
  /\bnoto\s+(?:sans|serif)\s+cjk\b/i,
  /\badobe\s+(?:song|heiti|fangsong|kaiti|myungjo|gothic)\b/i,
  /\b(?:minion|myriad|garamond|caslon)\s+pro\b/i,
  /\bkozuka\b/i,
  /\bhiragino\b/i,
];

export function isCffOtfBuffer(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x4f && bytes[1] === 0x54 && bytes[2] === 0x54 && bytes[3] === 0x4f;
}

function readFirstFourBytes(filePath: string): Uint8Array | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(4);
    return readSync(fd, buf, 0, 4, 0) === 4 ? buf : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parseColorScheme(themeXml: string): ThemeColorScheme {
  const m = /<a:clrScheme\b([^>]*)>([\s\S]*?)<\/a:clrScheme>/.exec(themeXml);
  if (!m) return { name: 'Default', colors: {} };
  const attrs = parseXmlAttrs(m[1]);
  const colors: Record<string, string> = {};
  for (const slot of COLOR_SLOTS) {
    const body = new RegExp(`<a:${slot}\\b[^>]*>([\\s\\S]*?)</a:${slot}>`).exec(m[2])?.[1];
    if (!body) continue;
    const srgb = /<a:srgbClr\b[^>]*\bval=["']([0-9a-fA-F]{6})["']/.exec(body);
    if (srgb) {
      colors[slot] = `#${srgb[1].toUpperCase()}`;
      continue;
    }
    const sysHex = parseXmlAttrs(/<a:sysClr\b([^>]*)\/>/.exec(body)?.[1] ?? '')['lastClr'];
    if (sysHex && /^[0-9a-fA-F]{6}$/.test(sysHex)) colors[slot] = `#${sysHex.toUpperCase()}`;
  }
  return { name: attrs['name'] ?? 'Theme', colors };
}

function parseFontScheme(themeXml: string): ThemeFontScheme {
  const m = /<a:fontScheme\b([^>]*)>([\s\S]*?)<\/a:fontScheme>/.exec(themeXml);
  if (!m) return { name: 'Default', majorLatin: 'Calibri', minorLatin: 'Calibri' };
  const attrs = parseXmlAttrs(m[1]);
  const majorBody = /<a:majorFont\b[^>]*>([\s\S]*?)<\/a:majorFont>/.exec(m[2])?.[1] ?? '';
  const minorBody = /<a:minorFont\b[^>]*>([\s\S]*?)<\/a:minorFont>/.exec(m[2])?.[1] ?? '';
  const pick = (frag: string, tag: string): string | undefined => {
    const tf = parseXmlAttrs(new RegExp(`<a:${tag}\\b([^>]*)\\/>`).exec(frag)?.[1] ?? '')['typeface']?.trim();
    return tf && tf.length > 0 ? tf : undefined;
  };
  const majorEastAsian = pick(majorBody, 'ea');
  const minorEastAsian = pick(minorBody, 'ea');
  return {
    name: attrs['name'] ?? 'Theme',
    majorLatin: pick(majorBody, 'latin') ?? 'Calibri',
    ...(majorEastAsian ? { majorEastAsian } : {}),
    minorLatin: pick(minorBody, 'latin') ?? 'Calibri',
    ...(minorEastAsian ? { minorEastAsian } : {}),
  };
}

function collectSystemOtfFontStems(): ReadonlyMap<string, string> {
  const stems = new Map<string, string>();
  const dirs = [
    process.env['WINDIR'] ? join(process.env['WINDIR'], 'Fonts') : undefined,
    process.env['LOCALAPPDATA'] ? join(process.env['LOCALAPPDATA'], 'Microsoft', 'Windows', 'Fonts') : undefined,
  ].filter((d): d is string => Boolean(d && existsSync(d)));

  for (const dir of dirs) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.toLowerCase().endsWith('.otf')) continue;
      const fullPath = join(dir, name);
      const header = readFirstFourBytes(fullPath);
      if (header && isCffOtfBuffer(header)) {
        stems.set(name.slice(0, -4).toLowerCase().replace(/[\s_-]+/g, ''), fullPath);
      }
    }
  }
  return stems;
}

function matchCffFamily(family: string, systemOtfStems: ReadonlyMap<string, string>): string | undefined {
  for (const re of KNOWN_CFF_FONT_PATTERNS) {
    if (re.test(family)) return `Matched CFF/OTF pattern (${family})`;
  }
  const sysPath = systemOtfStems.get(family.toLowerCase().replace(/[\s_-]+/g, ''));
  return sysPath ? `Resolved to system CFF .otf file (${sysPath})` : undefined;
}

function countTopShapes(slideXml: string): number {
  const start = slideXml.indexOf('<p:spTree');
  const close = slideXml.lastIndexOf('</p:spTree>');
  if (start < 0 || close <= start) return 0;
  const inner = slideXml.slice(slideXml.indexOf('>', start) + 1, close);
  return (inner.match(/<p:(?:sp|pic|graphicFrame|grpSp|cxnSp)\b/g) ?? []).length;
}

async function resolveThemePath(zip: JSZip): Promise<string | undefined> {
  const masterRels = await zip.file('ppt/slideMasters/_rels/slideMaster1.xml.rels')?.async('string');
  if (masterRels) {
    for (const m of masterRels.matchAll(/<Relationship\b([^>]*)\/>/g)) {
      const a = parseXmlAttrs(m[1]);
      if (a['Type']?.endsWith('/theme') && a['Target']) {
        const target = resolveRelTarget('ppt/slideMasters/slideMaster1.xml', a['Target']);
        if (zip.file(target)) return target;
      }
    }
  }
  if (zip.file('ppt/theme/theme1.xml')) return 'ppt/theme/theme1.xml';
  return Object.keys(zip.files).find((p) => /^ppt\/theme\/theme\d+\.xml$/i.test(p));
}

async function mapEmbeddedFontTypefaces(zip: JSZip, presXml: string): Promise<ReadonlyMap<string, string>> {
  const presRelsXml = (await zip.file('ppt/_rels/presentation.xml.rels')?.async('string')) ?? '';
  const rIdToPart = new Map<string, string>();
  for (const m of presRelsXml.matchAll(/<Relationship\b([^>]*)\/>/g)) {
    const a = parseXmlAttrs(m[1]);
    if (a['Id'] && a['Target']) rIdToPart.set(a['Id'], resolveRelTarget('ppt/presentation.xml', a['Target']));
  }
  const partToTypeface = new Map<string, string>();
  for (const em of presXml.matchAll(/<p:embeddedFont\b[^>]*>([\s\S]*?)<\/p:embeddedFont>/g)) {
    const fam = parseXmlAttrs(/<p:font\b([^>]*)\/>/.exec(em[1])?.[1] ?? '')['typeface'];
    if (!fam) continue;
    for (const ridMatch of em[1].matchAll(/\br:id=["']([^"']+)["']/g)) {
      const target = rIdToPart.get(ridMatch[1]);
      if (target) partToTypeface.set(target, fam);
    }
  }
  return partToTypeface;
}

export async function inspectTemplate(
  templatePath: string,
  options?: InspectTemplateOptions,
): Promise<TemplateManifest> {
  const zip = await JSZip.loadAsync(readFileSync(templatePath));
  const ctXml = (await zip.file('[Content_Types].xml')?.async('string')) ?? '';
  const isPotx =
    extname(templatePath).toLowerCase() === '.potx' ||
    ctXml.includes('presentationml.template.main+xml');

  const presXml = (await zip.file('ppt/presentation.xml')?.async('string')) ?? '';
  const szAttrs = parseXmlAttrs(/<p:sldSz\b([^>]*)\/>/.exec(presXml)?.[1] ?? '');
  const cx = Number(szAttrs['cx']) > 0 ? Number(szAttrs['cx']) : DEFAULT_SLIDE_CX_EMU;
  const cy = Number(szAttrs['cy']) > 0 ? Number(szAttrs['cy']) : DEFAULT_SLIDE_CY_EMU;

  const themePath = await resolveThemePath(zip);
  const themeXml = themePath ? ((await zip.file(themePath)?.async('string')) ?? '') : '';
  const colorScheme = parseColorScheme(themeXml);
  const fontScheme = parseFontScheme(themeXml);

  const layoutPaths = Object.keys(zip.files)
    .filter((p) => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/i.test(p))
    .sort((a, b) => Number(a.match(/\d+/)?.[0] ?? 0) - Number(b.match(/\d+/)?.[0] ?? 0));
  const layouts: TemplateLayoutInfo[] = [];
  for (const partPath of layoutPaths) {
    const xml = await zip.file(partPath)!.async('string');
    const layoutId = posix.basename(partPath, '.xml');
    const name =
      parseXmlAttrs(/<p:cSld\b([^>]*)>/.exec(xml)?.[1] ?? '')['name'] ||
      parseXmlAttrs(/<p:sldLayout\b([^>]*)>/.exec(xml)?.[1] ?? '')['type'] ||
      layoutId;
    const phTypes = new Set<string>();
    for (const pm of xml.matchAll(/<p:ph\b([^>]*)\/?>/g)) {
      phTypes.add(parseXmlAttrs(pm[1])['type'] ?? 'body');
    }
    layouts.push({ layoutId, name, partPath, placeholderTypes: [...phTypes] });
  }

  const slidePaths = Object.keys(zip.files)
    .filter((p) => /^ppt\/slides\/slide\d+\.xml$/i.test(p))
    .sort((a, b) => Number(a.match(/\d+/)?.[0] ?? 0) - Number(b.match(/\d+/)?.[0] ?? 0));
  const sampleSlides: TemplateSampleSlideInfo[] = [];
  const slideFonts = new Map<string, string>();
  for (let i = 0; i < slidePaths.length; i += 1) {
    const partPath = slidePaths[i];
    const xml = await zip.file(partPath)!.async('string');
    const relsXml = await zip.file(relsPathForPart(partPath))?.async('string');
    let layoutPath: string | undefined;
    if (relsXml) {
      for (const rm of relsXml.matchAll(/<Relationship\b([^>]*)\/>/g)) {
        const ra = parseXmlAttrs(rm[1]);
        if (ra['Type']?.endsWith('/slideLayout') && ra['Target']) {
          layoutPath = resolveRelTarget(partPath, ra['Target']);
          break;
        }
      }
    }
    const shapeCount = countTopShapes(xml);
    sampleSlides.push({
      slideNumber: i + 1,
      partPath,
      ...(layoutPath ? { layoutPath } : {}),
      shapeCount,
      isClonableSample: shapeCount > 0,
    });
    for (const tm of xml.matchAll(/\btypeface=["']([^"']+)["']/g)) {
      const fam = unescapeXml(tm[1]).trim();
      if (fam && !fam.startsWith('+') && !slideFonts.has(fam)) slideFonts.set(fam, partPath);
    }
  }

  const fontRisks: FontRiskItem[] = [];
  const seenRisk = new Set<string>();
  const addRisk = (item: FontRiskItem): void => {
    const key = `${item.source}|${item.fontFamily}|${item.partPath ?? ''}`;
    if (!seenRisk.has(key)) {
      seenRisk.add(key);
      fontRisks.push(item);
    }
  };

  const partToTypeface = await mapEmbeddedFontTypefaces(zip, presXml);
  for (const partPath of Object.keys(zip.files)) {
    if (!/^ppt\/fonts\//i.test(partPath) && !/\.(?:otf|ttf|ttc|fntdata|odttf)$/i.test(partPath)) continue;
    const entry = zip.file(partPath);
    if (!entry || entry.dir) continue;
    const bytes = await entry.async('uint8array');
    if (isCffOtfBuffer(bytes) || partPath.toLowerCase().endsWith('.otf')) {
      const fontFamily = partToTypeface.get(partPath) ?? posix.basename(partPath);
      addRisk({
        fontFamily,
        source: 'embedded',
        isCffOtf: true,
        partPath,
        message: `Embedded CFF OpenType (.otf/OTTO) font "${fontFamily}" cannot be safely embedded in PowerPoint.`,
      });
    }
  }

  for (const fontFile of options?.extraFontFiles ?? []) {
    const header = readFirstFourBytes(fontFile);
    if ((header && isCffOtfBuffer(header)) || fontFile.toLowerCase().endsWith('.otf')) {
      addRisk({
        fontFamily: posix.basename(fontFile.replace(/\\/g, '/')),
        source: 'embedded',
        isCffOtf: true,
        partPath: fontFile,
        message: `CFF OpenType (.otf/OTTO) font file "${fontFile}" is non-embeddable in PowerPoint.`,
      });
    }
  }

  const sysStems = options?.checkSystemFonts === false ? new Map<string, string>() : collectSystemOtfFontStems();
  const themeFonts = [
    fontScheme.majorLatin,
    fontScheme.majorEastAsian,
    fontScheme.minorLatin,
    fontScheme.minorEastAsian,
  ].filter((f): f is string => Boolean(f && !f.startsWith('+')));

  for (const fam of themeFonts) {
    const reason = matchCffFamily(fam, sysStems);
    if (reason) {
      addRisk({
        fontFamily: fam,
        source: 'theme',
        isCffOtf: true,
        ...(themePath ? { partPath: themePath } : {}),
        message: `Theme font "${fam}" has CFF/OTF embedding risk: ${reason}.`,
      });
    }
  }

  for (const [fam, slidePart] of slideFonts) {
    const reason = matchCffFamily(fam, sysStems);
    if (reason) {
      addRisk({
        fontFamily: fam,
        source: 'slide',
        isCffOtf: true,
        partPath: slidePart,
        message: `Slide font "${fam}" has CFF/OTF embedding risk: ${reason}.`,
      });
    }
  }

  return {
    templatePath,
    format: isPotx ? 'potx' : 'pptx',
    slideSizeEmu: { cx, cy },
    canvas: { widthPx: Math.round(cx / EMU_PER_PX), heightPx: Math.round(cy / EMU_PER_PX) },
    colorScheme,
    fontScheme,
    layouts,
    sampleSlides,
    fontRisks,
    hasCffFontRisk: fontRisks.some((r) => r.isCffOtf),
  };
}
