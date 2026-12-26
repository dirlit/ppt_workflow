/**
 * Native SVG vector compiler for OfficeCLI v1.0.166+.
 * Sanitizes SVG XML, writes temporary `.svg` assets strictly inside `os.tmpdir()`,
 * embeds them via OfficeCLI `add picture` (producing native `<asvg:svgBlip>` + PNG fallback),
 * attaches `pptwf:` `@descr`, and ensures deterministic cleanup in `finally`.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BlockIR } from '../types/ir.ts';
import { formatSemanticDescr } from '../ooxml/bbox-extract.ts';
import type { OfficeCliBatchCommand } from './compile-chart.ts';

export interface SvgTempWorkspace {
  readonly dir: string;
  cleanup(): void;
}

const PT_PER_PX = 0.75;
const SVG_ROOT_RE = /<svg\b([^>]*)>/i;
const SVG_DANGEROUS_RE = /<script\b|\bon[a-z]+\s*=|javascript\s*:/i;

function pxToPt(px: number): string {
  return `${Math.round(px * PT_PER_PX * 1000) / 1000}pt`;
}

/** Creates an isolated temporary directory under `os.tmpdir()` for SVG staging files. */
export function createSvgTempWorkspace(): SvgTempWorkspace {
  const dir = mkdtempSync(join(tmpdir(), 'pptwf-svg-'));
  let cleaned = false;
  return {
    dir,
    cleanup(): void {
      if (cleaned) return;
      cleaned = true;
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Best-effort cleanup of temp directory.
      }
    },
  };
}

/** Validates and normalizes SVG markup before writing to a temp `.svg` file. */
export function sanitizeSvgXml(
  rawSvg: string,
  fallbackWidthPx?: number,
  fallbackHeightPx?: number,
): string {
  const trimmed = rawSvg.trim();
  const rootMatch = SVG_ROOT_RE.exec(trimmed);
  if (!rootMatch) {
    throw new Error('Invalid SVG content: missing <svg> root element.');
  }
  if (SVG_DANGEROUS_RE.test(trimmed)) {
    throw new Error('Unsafe SVG content: <script>, event handlers, and javascript: URLs are forbidden.');
  }

  let attrs = rootMatch[1] ?? '';
  if (!/\bxmlns\s*=/i.test(attrs)) {
    attrs += ' xmlns="http://www.w3.org/2000/svg"';
  }
  const hasWidth = /\bwidth\s*=/i.test(attrs);
  const hasHeight = /\bheight\s*=/i.test(attrs);
  const hasViewBox = /\bviewBox\s*=/i.test(attrs);
  if (!hasWidth && !hasHeight && !hasViewBox) {
    const w = Math.max(1, Math.round(fallbackWidthPx ?? 320));
    const h = Math.max(1, Math.round(fallbackHeightPx ?? 180));
    attrs += ` width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"`;
  }

  return trimmed.replace(SVG_ROOT_RE, `<svg${attrs}>`);
}

/** Stages a sanitized `.svg` inside `tempDir` and returns OfficeCLI batch commands to embed it. */
export function buildSvgCommands(
  block: BlockIR,
  slidePath: string,
  shapeId: string,
  tempDir: string,
  assetIndex: number,
): OfficeCliBatchCommand[] {
  const svg = block.svg;
  if (!svg) throw new Error(`SVG block "${block.blockId}" is missing svg content.`);

  const normalizedSvg = sanitizeSvgXml(svg.svgXml, block.bbox.w, block.bbox.h);
  const safeId = block.blockId.replace(/[^A-Za-z0-9._-]/g, '_');
  const svgFilePath = join(tempDir, `asset-${assetIndex}-${safeId}.svg`);
  writeFileSync(svgFilePath, normalizedSvg, 'utf8');

  const role = block.partRole;
  const descr = formatSemanticDescr(role !== undefined ? { b: block.blockId, e: role } : { b: block.blockId });

  const cmds: OfficeCliBatchCommand[] = [
    {
      command: 'add',
      parent: slidePath,
      type: 'picture',
      props: {
        id: shapeId,
        name: block.morphId ? `!!${block.morphId}` : block.blockId,
        src: svgFilePath,
        x: pxToPt(block.bbox.x),
        y: pxToPt(block.bbox.y),
        width: pxToPt(Math.max(block.bbox.w, 1)),
        height: pxToPt(Math.max(block.bbox.h, 1)),
      },
    },
    {
      command: 'raw-set',
      part: slidePath,
      xpath: `//p:cNvPr[@id='${shapeId}']`,
      action: 'setattr',
      xml: `descr=${descr}`,
    },
  ];

  const alt = svg.altText?.replace(/\r?\n/g, ' ').trim();
  if (alt) {
    cmds.push({
      command: 'raw-set',
      part: slidePath,
      xpath: `//p:cNvPr[@id='${shapeId}']`,
      action: 'setattr',
      xml: `title=${alt}`,
    });
  }
  return cmds;
}
