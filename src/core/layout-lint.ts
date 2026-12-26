/**
 * Deterministic layout linter powered by `sfnt-metrics.ts`.
 * Checks mixed CJK/English wrapping with 12% PowerPoint safety margin,
 * reports `overflow_px`, sibling `collision_pairs`, canvas out-of-bounds, and CFF `.otf` fonts.
 */

import { existsSync } from 'node:fs';
import type {
  BBox,
  BlockIR,
  CanvasSize,
  CollisionPair,
  DeckIR,
  DiagnosticItem,
  LintReport,
  OverflowMetric,
  SlideIR,
} from '../types/ir.ts';
import { getOverlapBBox } from './lock-guard.ts';
import {
  findSystemFontPath,
  getLineHeightPx,
  isCjkCodePoint,
  loadSfntFont,
  measureCharAdvancePx,
  measureTextWidthPx,
} from './sfnt-metrics.ts';
import type { ParsedSfntFont } from './sfnt-metrics.ts';

export const POWERPOINT_SAFETY_MARGIN = 1.12;
const PT_TO_PX = 96 / 72;
const DEFAULT_H_PADDING_PX = 8;
const DEFAULT_V_PADDING_PX = 4;

export interface LayoutLintOptions {
  readonly fontSearchDirs?: readonly string[];
  readonly fontMap?: Readonly<Record<string, string>>;
  readonly safetyMargin?: number;
}

export interface WrapResult {
  readonly lines: readonly string[];
  readonly maxLineWidthPx: number;
}

function measureUnitWidth(text: string, font: ParsedSfntFont | null, fontSizePx: number, margin: number): number {
  if (font) return measureTextWidthPx(font, text, fontSizePx) * margin;
  let width = 0;
  for (const ch of text) {
    width += fontSizePx * (isCjkCodePoint(ch.codePointAt(0) ?? 0x20) ? 1.0 : 0.56);
  }
  return width * margin;
}

function measureCharWidth(ch: string, font: ParsedSfntFont | null, fontSizePx: number, margin: number): number {
  const cp = ch.codePointAt(0) ?? 0x20;
  return (font ? measureCharAdvancePx(font, cp, fontSizePx) : fontSizePx * (isCjkCodePoint(cp) ? 1.0 : 0.56)) * margin;
}

function tokenizeMixedParagraph(paragraph: string): string[] {
  const tokens: string[] = [];
  let buf = '';
  const flush = (): void => {
    if (buf.length > 0) {
      tokens.push(buf);
      buf = '';
    }
  };
  for (const ch of paragraph) {
    const cp = ch.codePointAt(0) ?? 0x20;
    if (ch === ' ' || ch === '\t' || isCjkCodePoint(cp)) {
      flush();
      tokens.push(ch);
    } else {
      buf += ch;
    }
  }
  flush();
  return tokens;
}

/** Wraps mixed CJK/English text cleanly using real SFNT advance widths + safety margin. */
export function wrapMixedText(
  text: string,
  maxWidthPx: number,
  font: ParsedSfntFont | null,
  fontSizePx: number,
  safetyMargin = POWERPOINT_SAFETY_MARGIN,
): WrapResult {
  const safeMaxW = Math.max(1, maxWidthPx);
  const lines: string[] = [];
  let maxLineWidthPx = 0;

  const commitLine = (line: string, width: number): void => {
    lines.push(line);
    maxLineWidthPx = Math.max(maxLineWidthPx, width);
  };

  const wrapOverlongToken = (token: string): { line: string; width: number } => {
    let line = '';
    let width = 0;
    for (const ch of token) {
      const cw = measureCharWidth(ch, font, fontSizePx, safetyMargin);
      if (line.length > 0 && width + cw > safeMaxW) {
        commitLine(line, width);
        line = ch;
        width = cw;
      } else {
        line += ch;
        width += cw;
      }
    }
    return { line, width };
  };

  for (const para of text.split(/\r?\n/)) {
    if (para.length === 0) {
      lines.push('');
      continue;
    }
    let curLine = '';
    let curW = 0;

    for (const token of tokenizeMixedParagraph(para)) {
      const tokenW = measureUnitWidth(token, font, fontSizePx, safetyMargin);
      if (curLine.length === 0) {
        if (tokenW <= safeMaxW || token.length <= 1) {
          curLine = token;
          curW = tokenW;
        } else {
          ({ line: curLine, width: curW } = wrapOverlongToken(token));
        }
      } else if (curW + tokenW <= safeMaxW) {
        curLine += token;
        curW += tokenW;
      } else {
        commitLine(curLine, curW);
        const trimmed = token === ' ' || token === '\t' ? '' : token;
        if (trimmed.length === 0) {
          curLine = '';
          curW = 0;
        } else if (tokenW <= safeMaxW || trimmed.length <= 1) {
          curLine = trimmed;
          curW = tokenW;
        } else {
          ({ line: curLine, width: curW } = wrapOverlongToken(trimmed));
        }
      }
    }
    if (curLine.length > 0 || lines.length === 0) commitLine(curLine, curW);
  }

  return { lines, maxLineWidthPx };
}

function resolveFont(
  fontFamily: string,
  explicitPath: string | undefined,
  options: LayoutLintOptions,
): ParsedSfntFont | null {
  const mappedPath = explicitPath ?? options.fontMap?.[fontFamily] ?? findSystemFontPath(fontFamily, options.fontSearchDirs);
  return mappedPath && existsSync(mappedPath) ? loadSfntFont(mappedPath) : null;
}

interface FlatNode {
  readonly block: BlockIR;
  readonly ancestorIds: ReadonlySet<string>;
}

function flattenWithAncestors(blocks: readonly BlockIR[], ancestors: readonly string[] = []): FlatNode[] {
  const out: FlatNode[] = [];
  for (const block of blocks) {
    out.push({ block, ancestorIds: new Set(ancestors) });
    if (block.children && block.children.length > 0) {
      out.push(...flattenWithAncestors(block.children, [...ancestors, block.blockId]));
    }
  }
  return out;
}

function checkCanvasBounds(slideId: string, block: BlockIR, canvas: CanvasSize, diagnostics: DiagnosticItem[]): void {
  const { x, y, w, h } = block.bbox;
  if (x < 0 || y < 0 || x + w > canvas.widthPx || y + h > canvas.heightPx) {
    diagnostics.push({
      code: 'OUT_OF_BOUNDS',
      severity: 'warning',
      category: 'bounds',
      slideId,
      blockId: block.blockId,
      message: `Block "${block.blockId}" bbox (${x},${y},${w}x${h}) exceeds ${canvas.widthPx}x${canvas.heightPx} canvas`,
    });
  }
}

function checkSlideCollisions(slide: SlideIR, collisions: CollisionPair[], diagnostics: DiagnosticItem[]): void {
  const nodes = flattenWithAncestors(slide.blocks);
  for (let i = 0; i < nodes.length; i++) {
    const nodeA = nodes[i];
    if (!nodeA) continue;
    for (let j = i + 1; j < nodes.length; j++) {
      const nodeB = nodes[j];
      if (!nodeB) continue;
      if (nodeA.ancestorIds.has(nodeB.block.blockId) || nodeB.ancestorIds.has(nodeA.block.blockId)) continue;
      const overlap: BBox | null = getOverlapBBox(nodeA.block.bbox, nodeB.block.bbox);
      if (overlap) {
        const overlapAreaPx = Math.round(overlap.w * overlap.h);
        collisions.push({
          slideId: slide.slideId,
          blockIdA: nodeA.block.blockId,
          blockIdB: nodeB.block.blockId,
          overlapAreaPx,
          overlapBBox: overlap,
        });
        diagnostics.push({
          code: 'BLOCK_COLLISION',
          severity: 'error',
          category: 'collision',
          slideId: slide.slideId,
          blockId: nodeA.block.blockId,
          relatedBlockId: nodeB.block.blockId,
          message: `Blocks "${nodeA.block.blockId}" and "${nodeB.block.blockId}" overlap by ${overlapAreaPx}px²`,
        });
      }
    }
  }
}

function lintTextOrTableBlock(
  slideId: string,
  block: BlockIR,
  options: LayoutLintOptions,
  safetyMargin: number,
  diagnostics: DiagnosticItem[],
  overflows: OverflowMetric[],
  cffFontSet: Set<string>,
): void {
  const fontFamily = block.text?.fontFamily ?? block.table?.fontFamily;
  const fontPath = block.text?.fontPath ?? block.table?.fontPath;
  if (!fontFamily && !fontPath) return;

  const familyLabel = fontFamily ?? 'custom';
  const font = resolveFont(familyLabel, fontPath, options);

  if (!font) {
    diagnostics.push({
      code: 'FONT_NOT_FOUND',
      severity: 'warning',
      category: 'font',
      slideId,
      blockId: block.blockId,
      fontFamily: familyLabel,
      message: `Font "${familyLabel}" not found locally; using heuristic glyph widths`,
    });
  } else if (font.isCffOtf) {
    cffFontSet.add(familyLabel);
    diagnostics.push({
      code: 'CFF_OTF_UNSUPPORTED',
      severity: 'error',
      category: 'font',
      slideId,
      blockId: block.blockId,
      fontFamily: familyLabel,
      message: `Font "${familyLabel}" uses CFF/OTTO outlines unsupported by PowerPoint embedding; use TrueType (.ttf/.ttc)`,
    });
  }

  if (block.text) {
    const fontSizePx = block.text.fontSizePt * PT_TO_PX;
    const hPad = block.text.paddingPx ?? DEFAULT_H_PADDING_PX;
    const vPad = block.text.paddingPx ?? DEFAULT_V_PADDING_PX;
    const innerW = Math.max(1, block.bbox.w - hPad * 2);
    const availableH = Math.max(1, block.bbox.h - vPad * 2);

    const wrapped = wrapMixedText(block.text.value, innerW, font, fontSizePx, safetyMargin);
    const lineHeightPx = font
      ? getLineHeightPx(font, fontSizePx, block.text.lineHeight)
      : fontSizePx * (block.text.lineHeight ?? 1.32);
    const estimatedHeightPx = Math.ceil(wrapped.lines.length * lineHeightPx * safetyMargin);
    const overflowPx = Math.max(0, Math.ceil(estimatedHeightPx - availableH));

    if (overflowPx > 0) {
      overflows.push({
        slideId,
        blockId: block.blockId,
        overflow_px: overflowPx,
        estimatedHeightPx,
        availableHeightPx: Math.round(availableH),
        lineCount: wrapped.lines.length,
        fontFamily: familyLabel,
      });
      diagnostics.push({
        code: 'TEXT_OVERFLOW',
        severity: 'error',
        category: 'overflow',
        slideId,
        blockId: block.blockId,
        fontFamily: familyLabel,
        overflow_px: overflowPx,
        message: `Text in "${block.blockId}" overflows by +${overflowPx}px (${wrapped.lines.length} lines)`,
      });
    }
  }

  if (block.table) {
    const fontSizePx = (block.table.fontSizePt ?? 12) * PT_TO_PX;
    const lineHeightPx = font ? getLineHeightPx(font, fontSizePx, 1.25) : fontSizePx * 1.3;
    const colW = Math.max(16, block.bbox.w / Math.max(1, block.table.headers.length) - 8);
    let totalHeight = 0;
    let totalLines = 0;
    for (const row of [block.table.headers, ...block.table.rows]) {
      let maxRowLines = 1;
      for (const cell of row) {
        maxRowLines = Math.max(maxRowLines, wrapMixedText(cell, colW, font, fontSizePx, safetyMargin).lines.length);
      }
      totalLines += maxRowLines;
      totalHeight += maxRowLines * lineHeightPx + 8;
    }
    const estimatedHeightPx = Math.ceil(totalHeight * safetyMargin);
    const overflowPx = Math.max(0, Math.ceil(estimatedHeightPx - block.bbox.h));
    if (overflowPx > 0) {
      overflows.push({
        slideId,
        blockId: block.blockId,
        overflow_px: overflowPx,
        estimatedHeightPx,
        availableHeightPx: Math.round(block.bbox.h),
        lineCount: totalLines,
        fontFamily: familyLabel,
      });
      diagnostics.push({
        code: 'TABLE_OVERFLOW',
        severity: 'error',
        category: 'overflow',
        slideId,
        blockId: block.blockId,
        overflow_px: overflowPx,
        message: `Table "${block.blockId}" overflows by +${overflowPx}px`,
      });
    }
  }
}

export function lintDeckLayout(deck: DeckIR, options: LayoutLintOptions = {}): LintReport {
  const safetyMargin = options.safetyMargin ?? POWERPOINT_SAFETY_MARGIN;
  const diagnostics: DiagnosticItem[] = [];
  const overflows: OverflowMetric[] = [];
  const collisions: CollisionPair[] = [];
  const cffFontSet = new Set<string>();

  for (const slide of deck.slides) {
    for (const { block } of flattenWithAncestors(slide.blocks)) {
      checkCanvasBounds(slide.slideId, block, deck.canvas, diagnostics);
      lintTextOrTableBlock(slide.slideId, block, options, safetyMargin, diagnostics, overflows, cffFontSet);
    }
    checkSlideCollisions(slide, collisions, diagnostics);
  }

  return {
    ok: !diagnostics.some((d) => d.severity === 'error'),
    deckId: deck.deckId,
    diagnostics,
    overflows,
    collision_pairs: collisions,
    cffFonts: [...cffFontSet],
  };
}
