/**
 * Zero-dependency pure TypeScript SFNT (TrueType / TTC / OpenType CFF) metrics parser.
 * Parses `head`, `hhea`, `OS/2`, `maxp`, `cmap` (format 4 & 12 for CJK), and `hmtx`
 * to compute exact CJK/Latin advance widths & line heights, plus CFF `.otf` detection.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const TAG_OTTO = 0x4f54544f; // 'OTTO' (CFF OpenType)
const TAG_TTCF = 0x74746366; // 'ttcf' (TrueType Collection)
const TAG_TTF_V1 = 0x00010000;
const TAG_TRUE = 0x74727565; // 'true'

export interface SfntTableEntry {
  readonly tag: string;
  readonly offset: number;
  readonly length: number;
}

export interface ParsedSfntFont {
  readonly sourcePath?: string;
  readonly sfntVersion: 'TTF' | 'TTC' | 'OTTO';
  readonly isCffOtf: boolean;
  readonly hasParsedTables: boolean;
  readonly unitsPerEm: number;
  readonly ascender: number;
  readonly descender: number;
  readonly lineGap: number;
  readonly winAscent?: number;
  readonly winDescent?: number;
  readonly numGlyphs: number;
  readonly numberOfHMetrics: number;
  getGlyphId(codePoint: number): number;
  getAdvanceWidthUnits(glyphId: number): number;
}

export class SfntParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SfntParseError';
  }
}

export function isCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x2e80 && cp <= 0x2eff) ||
    (cp >= 0x3000 && cp <= 0x30ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff00 && cp <= 0xffef) ||
    (cp >= 0x20000 && cp <= 0x2fa1f)
  );
}

/** Fast magic check for CFF OpenType (`OTTO`) fonts unsupported by PowerPoint embedding. */
export function isCffFontBuffer(buf: Uint8Array): boolean {
  if (buf.byteLength < 4) return false;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const magic = view.getUint32(0, false);
  if (magic === TAG_OTTO) return true;
  if (magic === TAG_TTCF && buf.byteLength >= 16) {
    const firstOff = view.getUint32(12, false);
    return firstOff + 4 <= buf.byteLength && view.getUint32(firstOff, false) === TAG_OTTO;
  }
  return false;
}

function readTag4(view: DataView, off: number): string {
  return String.fromCharCode(view.getUint8(off), view.getUint8(off + 1), view.getUint8(off + 2), view.getUint8(off + 3));
}

function lookupFormat12(view: DataView, sub: number, cp: number): number {
  if (sub + 16 > view.byteLength) return 0;
  let lo = 0;
  let hi = view.getUint32(sub + 12, false) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const pos = sub + 16 + mid * 12;
    if (pos + 12 > view.byteLength) return 0;
    const start = view.getUint32(pos, false);
    const end = view.getUint32(pos + 4, false);
    if (cp > end) lo = mid + 1;
    else if (cp < start) hi = mid - 1;
    else return view.getUint32(pos + 8, false) + (cp - start);
  }
  return 0;
}

function lookupFormat4(view: DataView, sub: number, cp: number): number {
  if (cp > 0xffff || sub + 14 > view.byteLength) return 0;
  const segCountX2 = view.getUint16(sub + 6, false);
  const endBase = sub + 14;
  const startBase = endBase + segCountX2 + 2;
  const deltaBase = startBase + segCountX2;
  const rangeBase = deltaBase + segCountX2;
  if (rangeBase + segCountX2 > view.byteLength) return 0;

  let lo = 0;
  let hi = (segCountX2 >>> 1) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const endCode = view.getUint16(endBase + mid * 2, false);
    if (cp > endCode) {
      lo = mid + 1;
    } else {
      const startCode = view.getUint16(startBase + mid * 2, false);
      if (cp < startCode) {
        hi = mid - 1;
      } else {
        const rangePos = rangeBase + mid * 2;
        const rangeOff = view.getUint16(rangePos, false);
        const idDelta = view.getInt16(deltaBase + mid * 2, false);
        if (rangeOff === 0) return (cp + idDelta) & 0xffff;
        const glyphPos = rangePos + rangeOff + (cp - startCode) * 2;
        if (glyphPos + 2 > view.byteLength) return 0;
        const raw = view.getUint16(glyphPos, false);
        return raw === 0 ? 0 : (raw + idDelta) & 0xffff;
      }
    }
  }
  return 0;
}

function buildCmapLookup(view: DataView, cmapOffset: number, cmapLength: number): (cp: number) => number {
  if (cmapLength < 4 || cmapOffset + 4 > view.byteLength) return () => 0;
  const numTables = view.getUint16(cmapOffset + 2, false);
  let f12: number | null = null;
  let f4: number | null = null;

  for (let i = 0; i < numTables; i++) {
    const rec = cmapOffset + 4 + i * 8;
    if (rec + 8 > view.byteLength) break;
    const pid = view.getUint16(rec, false);
    const eid = view.getUint16(rec + 2, false);
    const sub = cmapOffset + view.getUint32(rec + 4, false);
    if (sub + 2 > view.byteLength) continue;
    const fmt = view.getUint16(sub, false);
    if (fmt === 12 && (pid === 3 || pid === 0) && (f12 === null || (pid === 3 && eid === 10))) f12 = sub;
    if (fmt === 4 && (pid === 3 || pid === 0) && (f4 === null || (pid === 3 && eid === 1))) f4 = sub;
  }

  return (cp: number): number => {
    if (f12 !== null) {
      const g12 = lookupFormat12(view, f12, cp);
      if (g12 !== 0) return g12;
    }
    return f4 !== null ? lookupFormat4(view, f4, cp) : 0;
  };
}

function makeFallbackCffFont(sourcePath?: string): ParsedSfntFont {
  return {
    ...(sourcePath !== undefined ? { sourcePath } : {}),
    sfntVersion: 'OTTO',
    isCffOtf: true,
    hasParsedTables: false,
    unitsPerEm: 1000,
    ascender: 880,
    descender: -120,
    lineGap: 0,
    numGlyphs: 0,
    numberOfHMetrics: 0,
    getGlyphId: () => 0,
    getAdvanceWidthUnits: () => 600,
  };
}

export function parseSfntBuffer(buf: Uint8Array, sourcePath?: string): ParsedSfntFont {
  if (buf.byteLength < 4) throw new SfntParseError('Buffer too small to contain SFNT header');
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const topMagic = view.getUint32(0, false);

  let sfntVersion: 'TTF' | 'TTC' | 'OTTO';
  let fontOffset = 0;
  if (topMagic === TAG_TTCF) {
    if (buf.byteLength < 16) throw new SfntParseError('Truncated TTC collection header');
    sfntVersion = 'TTC';
    fontOffset = view.getUint32(12, false);
  } else if (topMagic === TAG_OTTO) {
    sfntVersion = 'OTTO';
  } else if (topMagic === TAG_TTF_V1 || topMagic === TAG_TRUE) {
    sfntVersion = 'TTF';
  } else {
    throw new SfntParseError(`Unsupported SFNT signature: 0x${topMagic.toString(16)}`);
  }

  if (fontOffset + 12 > buf.byteLength) {
    if (sfntVersion === 'OTTO') return makeFallbackCffFont(sourcePath);
    throw new SfntParseError('Truncated SFNT offset table');
  }

  let isCffOtf = topMagic === TAG_OTTO || view.getUint32(fontOffset, false) === TAG_OTTO;
  const numTables = view.getUint16(fontOffset + 4, false);
  if (fontOffset + 12 + numTables * 16 > buf.byteLength) {
    if (isCffOtf) return makeFallbackCffFont(sourcePath);
    throw new SfntParseError('Truncated SFNT table directory');
  }

  const tables = new Map<string, SfntTableEntry>();
  for (let i = 0; i < numTables; i++) {
    const rec = fontOffset + 12 + i * 16;
    const tag = readTag4(view, rec);
    tables.set(tag, { tag, offset: view.getUint32(rec + 8, false), length: view.getUint32(rec + 12, false) });
    if (tag === 'CFF ' || tag === 'CFF2') isCffOtf = true;
  }

  const head = tables.get('head');
  const hhea = tables.get('hhea');
  const hmtx = tables.get('hmtx');
  if (!head || !hhea || !hmtx || head.offset + 20 > buf.byteLength || hhea.offset + 36 > buf.byteLength) {
    if (isCffOtf) return makeFallbackCffFont(sourcePath);
    throw new SfntParseError('Missing required SFNT tables (head, hhea, or hmtx)');
  }

  const unitsPerEm = view.getUint16(head.offset + 18, false) || 1000;
  const ascender = view.getInt16(hhea.offset + 4, false);
  const descender = view.getInt16(hhea.offset + 6, false);
  const lineGap = view.getInt16(hhea.offset + 8, false);
  const numberOfHMetrics = view.getUint16(hhea.offset + 34, false);
  const maxp = tables.get('maxp');
  const numGlyphs = maxp && maxp.offset + 6 <= buf.byteLength ? view.getUint16(maxp.offset + 4, false) : numberOfHMetrics;
  const os2 = tables.get('OS/2');
  const hasWin = os2 !== undefined && os2.length >= 78 && os2.offset + 78 <= buf.byteLength;
  const winAscent = hasWin ? view.getUint16(os2.offset + 74, false) : undefined;
  const winDescent = hasWin ? view.getUint16(os2.offset + 76, false) : undefined;
  const cmap = tables.get('cmap');
  const getGlyphId = cmap ? buildCmapLookup(view, cmap.offset, cmap.length) : () => 0;

  const getAdvanceWidthUnits = (glyphId: number): number => {
    if (numberOfHMetrics <= 0) return Math.round(unitsPerEm * 0.6);
    const idx = glyphId >= 0 && glyphId < numberOfHMetrics ? glyphId : numberOfHMetrics - 1;
    const pos = hmtx.offset + idx * 4;
    return pos + 2 <= view.byteLength ? view.getUint16(pos, false) : Math.round(unitsPerEm * 0.6);
  };

  return {
    ...(sourcePath !== undefined ? { sourcePath } : {}),
    sfntVersion,
    isCffOtf,
    hasParsedTables: true,
    unitsPerEm,
    ascender,
    descender,
    lineGap,
    ...(winAscent !== undefined ? { winAscent } : {}),
    ...(winDescent !== undefined ? { winDescent } : {}),
    numGlyphs,
    numberOfHMetrics,
    getGlyphId,
    getAdvanceWidthUnits,
  };
}

const fontCache = new Map<string, { readonly mtimeMs: number; readonly size: number; readonly font: ParsedSfntFont }>();

export function clearFontCache(): void {
  fontCache.clear();
}

export function loadSfntFont(fontPath: string): ParsedSfntFont {
  const resolved = path.resolve(fontPath);
  const st = statSync(resolved);
  const cached = fontCache.get(resolved);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.font;
  const font = parseSfntBuffer(readFileSync(resolved), resolved);
  fontCache.set(resolved, { mtimeMs: st.mtimeMs, size: st.size, font });
  return font;
}

export function measureCharAdvancePx(font: ParsedSfntFont, codePoint: number, fontSizePx: number): number {
  if (!font.hasParsedTables) return fontSizePx * (isCjkCodePoint(codePoint) ? 1.0 : 0.56);
  const glyphId = font.getGlyphId(codePoint);
  if (glyphId === 0 && codePoint !== 0) return fontSizePx * (isCjkCodePoint(codePoint) ? 1.0 : 0.56);
  return (font.getAdvanceWidthUnits(glyphId) / font.unitsPerEm) * fontSizePx;
}

export function measureTextWidthPx(font: ParsedSfntFont, text: string, fontSizePx: number): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) width += measureCharAdvancePx(font, cp, fontSizePx);
  }
  return width;
}

export function getLineHeightPx(font: ParsedSfntFont, fontSizePx: number, lineHeightMultiplier?: number): number {
  const rawUnits =
    font.winAscent !== undefined && font.winDescent !== undefined && font.winAscent + font.winDescent > 0
      ? font.winAscent + font.winDescent
      : Math.max(font.unitsPerEm, font.ascender - font.descender + Math.max(0, font.lineGap));
  const naturalPx = (rawUnits / font.unitsPerEm) * fontSizePx;
  return lineHeightMultiplier !== undefined ? Math.max(naturalPx, fontSizePx * lineHeightMultiplier) : naturalPx;
}

const WINDOWS_FONT_MAP: Readonly<Record<string, readonly string[]>> = {
  'microsoft yahei': ['msyh.ttc', 'msyh.ttf'],
  '微软雅黑': ['msyh.ttc', 'msyh.ttf'],
  'msyh': ['msyh.ttc', 'msyh.ttf'],
  'microsoft yahei bold': ['msyhbd.ttc'],
  'dengxian': ['Deng.ttf', 'deng.ttf'],
  '等线': ['Deng.ttf', 'deng.ttf'],
  'simhei': ['simhei.ttf'],
  '黑体': ['simhei.ttf'],
  'simsun': ['simsun.ttc', 'simsunb.ttf'],
  '宋体': ['simsun.ttc', 'simsunb.ttf'],
  'segoe ui': ['segoeui.ttf'],
  'arial': ['arial.ttf'],
  'calibri': ['calibri.ttf'],
  'cambria': ['cambria.ttc'],
  'cambria math': ['cambria.ttc'],
  'consolas': ['consola.ttf'],
  'times new roman': ['times.ttf'],
  'georgia': ['georgia.ttf'],
  'verdana': ['verdana.ttf'],
};

/** Read-only locator mapping common font family names to Windows system font paths. */
export function findSystemFontPath(fontFamily: string, extraDirs: readonly string[] = []): string | null {
  const key = fontFamily.trim().toLowerCase();
  const compact = key.replace(/\s+/g, '');
  const candidates = WINDOWS_FONT_MAP[key] ?? [
    `${key}.ttf`, `${key}.ttc`, `${key}.otf`,
    `${compact}.ttf`, `${compact}.ttc`, `${compact}.otf`,
  ];
  const dirs: string[] = [...extraDirs, path.join(process.env.WINDIR ?? 'C:\\Windows', 'Fonts')];
  if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts'));

  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const fileName of candidates) {
      const fullPath = path.join(dir, fileName);
      if (existsSync(fullPath)) return fullPath;
    }
  }
  return null;
}
