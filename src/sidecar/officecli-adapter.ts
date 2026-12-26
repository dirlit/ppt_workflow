/**
 * Clean-Room unidirectional OfficeCLI compiler adapter.
 * Compiles DeckIR (single slide slice or full deck) from a blank base or read-only
 * template (.pptx/.potx) via atomic OfficeCLI batch, emits p:cNvPr/@descr semantic tags,
 * exports single-page HTML, flushes/closes resident cleanly, and returns SlideRenderManifest.
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import JSZip from 'jszip';
import type {
  BlockIR,
  DeckIR,
  ShapePreset,
  SlideIR,
  SlideRenderManifest,
  TextContent,
} from '../types/ir.ts';
import { extractSlideBBoxes, formatSemanticDescr } from '../ooxml/bbox-extract.ts';
import { buildChartCommands, embedNativeChartWorkbooksInZip, type CompiledChartRef, type OfficeCliBatchCommand } from './compile-chart.ts';
import { applyMathOmmlStylingInZip, buildMathCommands, type CompiledMathRef } from './compile-math.ts';
import { buildSvgCommands, createSvgTempWorkspace, type SvgTempWorkspace } from './compile-svg.ts';
import { resolveVerifiedSidecarBinary } from './officecli-bin.ts';

export interface CompileOptions {
  readonly binaryPath?: string;
  readonly lockPath?: string;
  readonly outputPptxPath: string;
  readonly templatePath?: string;
  readonly locale?: string;
  readonly verifyBinaryHash?: boolean;
}

export interface RenderSlideOptions extends CompileOptions {
  readonly slideIndex: number;
  readonly outputHtmlPath: string;
}

export interface BuildDeckResult {
  readonly deckId: string;
  readonly pptxPath: string;
  readonly slideCount: number;
  readonly elapsedMs: number;
}

interface SlideCompileAccum {
  readonly charts: CompiledChartRef[];
  readonly maths: CompiledMathRef[];
  svgWorkspace?: SvgTempWorkspace;
  svgAssetCount: number;
}

const DEFAULT_LOCALE = 'zh-CN';
const PT_PER_PX = 0.75; // 96 DPI -> 72 / 96 = 0.75pt per px (exact 9525 EMU)
const TEMPLATE_MAIN_CT = 'application/vnd.openxmlformats-officedocument.presentationml.template.main+xml';
const PRESENTATION_MAIN_CT = 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml';

function pxToPt(px: number): string {
  return `${Math.round(px * PT_PER_PX * 1000) / 1000}pt`;
}

function normalizeHex(hex: string | undefined): string | undefined {
  const trimmed = hex?.trim();
  if (!trimmed) return undefined;
  return trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
}

function applyTextProps(props: Record<string, string>, text: TextContent): void {
  props['text'] = text.value;
  props['font'] = text.fontFamily;
  props['font.ea'] = text.fontFamily;
  props['size'] = `${text.fontSizePt}pt`;
  if (text.bold !== undefined) props['bold'] = String(text.bold);
  if (text.italic !== undefined) props['italic'] = String(text.italic);
  const color = normalizeHex(text.colorHex);
  if (color) props['color'] = color;
  if (text.align) props['align'] = text.align;
  if (text.lineHeight !== undefined) props['lineSpacing'] = `${text.lineHeight}x`;
  if (text.paddingPx !== undefined) props['margin'] = pxToPt(text.paddingPx);
}

function flattenBlocksPreOrder(blocks: readonly BlockIR[]): BlockIR[] {
  const flat: BlockIR[] = [];
  const visit = (list: readonly BlockIR[]): void => {
    for (const block of list) {
      flat.push(block);
      if (block.children?.length) visit(block.children);
    }
  };
  visit(blocks);
  return flat;
}

function buildBlockCommand(block: BlockIR, slidePath: string, id: string): OfficeCliBatchCommand {
  const baseGeom: Record<string, string> = {
    id,
    name: block.morphId ? `!!${block.morphId}` : block.blockId,
    x: pxToPt(block.bbox.x),
    y: pxToPt(block.bbox.y),
    width: pxToPt(Math.max(block.bbox.w, 1)),
    height: pxToPt(Math.max(block.bbox.h, 1)),
  };

  if (block.kind === 'table' && block.table) {
    const headers = block.table.headers;
    const allRows: readonly (readonly string[])[] =
      headers.length > 0 ? [headers, ...block.table.rows] : block.table.rows;
    const colCount = Math.max(headers.length, ...block.table.rows.map((r) => r.length), 1);
    const tblProps: Record<string, string> = {
      ...baseGeom,
      rows: String(Math.max(allRows.length, 1)),
      cols: String(colCount),
    };
    if (headers.length > 0) tblProps['firstRow'] = 'true';
    for (let r = 0; r < allRows.length; r += 1) {
      for (let c = 0; c < colCount; c += 1) {
        tblProps[`r${r + 1}c${c + 1}`] = allRows[r][c] ?? '';
      }
    }
    return { command: 'add', parent: slidePath, type: 'table', props: tblProps };
  }

  if (block.kind === 'text') {
    const txtProps: Record<string, string> = { ...baseGeom };
    if (block.text) applyTextProps(txtProps, block.text);
    const fill = normalizeHex(block.shape?.fillHex);
    if (fill) txtProps['fill'] = fill;
    return { command: 'add', parent: slidePath, type: 'textbox', props: txtProps };
  }

  const preset: ShapePreset = block.shape?.preset ?? (block.kind === 'card' ? 'roundRect' : 'rect');
  const shpProps: Record<string, string> = {
    ...baseGeom,
    geometry: preset,
    fill: normalizeHex(block.shape?.fillHex) ?? (preset === 'line' ? 'none' : '#FFFFFF'),
  };
  const stroke = normalizeHex(block.shape?.strokeHex);
  if (stroke) {
    const swPt = Math.max(0.5, (block.shape?.strokeWidthPx ?? 1) * PT_PER_PX);
    shpProps['line'] = `${stroke}:${Math.round(swPt * 100) / 100}`;
  } else {
    shpProps['line'] = 'none';
  }
  if (block.text) applyTextProps(shpProps, block.text);
  return { command: 'add', parent: slidePath, type: 'shape', props: shpProps };
}

function buildSlideCommands(
  slide: SlideIR,
  slideNum: number,
  hasTemplate: boolean,
  accum: SlideCompileAccum,
): OfficeCliBatchCommand[] {
  const cmds: OfficeCliBatchCommand[] = [];
  const slideProps: Record<string, string> = {};
  if (hasTemplate && slide.layoutName) slideProps['layout'] = slide.layoutName;
  const bg = normalizeHex(slide.backgroundHex);
  if (bg) slideProps['background'] = bg;

  cmds.push({
    command: 'add',
    parent: '/',
    type: 'slide',
    ...(Object.keys(slideProps).length > 0 ? { props: slideProps } : {}),
  });

  const slidePath = `/slide[${slideNum}]`;
  if (slide.speakerNotes?.trim()) {
    cmds.push({ command: 'set', path: slidePath, props: { notes: slide.speakerNotes } });
  }

  let nextId = 101;
  for (const block of flattenBlocksPreOrder(slide.blocks)) {
    const id = String(nextId++);
    if (block.kind === 'chart' && block.chart) {
      cmds.push(...buildChartCommands(block, slidePath, id));
      accum.charts.push({ slideNumber: slideNum, shapeId: id, blockId: block.blockId, chart: block.chart });
      continue;
    }
    if (block.kind === 'math' && block.math) {
      cmds.push(...buildMathCommands(block, slidePath, id));
      accum.maths.push({ slideNumber: slideNum, shapeId: id, blockId: block.blockId, math: block.math });
      continue;
    }
    if (block.kind === 'svg' && block.svg) {
      accum.svgWorkspace ??= createSvgTempWorkspace();
      cmds.push(...buildSvgCommands(block, slidePath, id, accum.svgWorkspace.dir, accum.svgAssetCount++));
      continue;
    }
    cmds.push(buildBlockCommand(block, slidePath, id));
    const role = block.partRole ?? (block.kind === 'card' ? 'card' : undefined);
    const descr = formatSemanticDescr(role !== undefined ? { b: block.blockId, e: role } : { b: block.blockId });
    cmds.push({
      command: 'raw-set',
      part: slidePath,
      xpath: `//p:cNvPr[@id='${id}']`,
      action: 'setattr',
      xml: `descr=${descr}`,
    });
  }
  return cmds;
}

function runOfficeCli(exe: string, args: readonly string[], stdin?: string): string {
  try {
    return execFileSync(exe, [...args], {
      input: stdin,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const detail = `${e.stdout ?? ''}\n${e.stderr ?? ''}`.trim() || e.message || String(err);
    throw new Error(`OfficeCLI failed (${args[0] ?? 'cmd'}): ${detail}`);
  }
}

function safeCloseResident(exe: string, pptxPath: string): void {
  try {
    execFileSync(exe, ['close', pptxPath, '--json'], { encoding: 'utf8', windowsHide: true });
  } catch {
    // No active resident for this file is a safe no-op.
  }
}

async function prepareFromReadOnlyTemplate(templatePath: string, outputPptxPath: string): Promise<number> {
  const zip = await JSZip.loadAsync(readFileSync(templatePath));
  const presXml = (await zip.file('ppt/presentation.xml')?.async('string')) ?? '';
  const existingSlideCount = (presXml.match(/<p:sldId\b/g) ?? []).length;

  const ctFile = zip.file('[Content_Types].xml');
  const ctXml = ctFile ? await ctFile.async('string') : '';
  const isPotx = extname(templatePath).toLowerCase() === '.potx' || ctXml.includes(TEMPLATE_MAIN_CT);

  if (isPotx && ctFile) {
    zip.file('[Content_Types].xml', ctXml.replace(TEMPLATE_MAIN_CT, PRESENTATION_MAIN_CT));
    writeFileSync(outputPptxPath, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  } else {
    copyFileSync(templatePath, outputPptxPath);
  }
  return existingSlideCount;
}

async function compileSlidesInternal(
  deck: DeckIR,
  slides: readonly SlideIR[],
  options: CompileOptions,
  htmlTarget?: { readonly slideNumber: number; readonly outputHtmlPath: string },
): Promise<{ pptxPath: string; elapsedMs: number }> {
  const t0 = performance.now();
  const exe = resolveVerifiedSidecarBinary({
    binaryPath: options.binaryPath,
    lockPath: options.lockPath,
    verifyHash: options.verifyBinaryHash,
  });
  const outputPptxPath = resolve(options.outputPptxPath);
  mkdirSync(dirname(outputPptxPath), { recursive: true });
  if (htmlTarget) mkdirSync(dirname(resolve(htmlTarget.outputHtmlPath)), { recursive: true });

  const effectiveTemplate = options.templatePath ?? deck.templatePath;
  let existingSlidesToStrip = 0;
  const accum: SlideCompileAccum = { charts: [], maths: [], svgAssetCount: 0 };

  try {
    if (effectiveTemplate) {
      existingSlidesToStrip = await prepareFromReadOnlyTemplate(resolve(effectiveTemplate), outputPptxPath);
    } else {
      runOfficeCli(exe, ['create', outputPptxPath, '--force', '--locale', options.locale ?? DEFAULT_LOCALE, '--json']);
    }

    const batchCommands: OfficeCliBatchCommand[] = [];
    for (let i = existingSlidesToStrip; i >= 1; i -= 1) {
      batchCommands.push({ command: 'remove', path: `/slide[${i}]` });
    }
    batchCommands.push({
      command: 'set',
      path: '/',
      props: { slideWidth: pxToPt(deck.canvas.widthPx), slideHeight: pxToPt(deck.canvas.heightPx) },
    });
    for (let i = 0; i < slides.length; i += 1) {
      batchCommands.push(...buildSlideCommands(slides[i], i + 1, Boolean(effectiveTemplate), accum));
    }

    const rawOut = runOfficeCli(exe, ['batch', outputPptxPath, '--json'], JSON.stringify(batchCommands));
    const parsed = JSON.parse(rawOut) as { success?: boolean; message?: string; data?: { summary?: { failed?: number } } };
    if (!parsed.success || (parsed.data?.summary?.failed ?? 0) > 0) {
      throw new Error(`OfficeCLI batch failed: ${parsed.message ?? rawOut}`);
    }

    if (accum.charts.length > 0 || accum.maths.length > 0) {
      safeCloseResident(exe, outputPptxPath);
      const zip = await JSZip.loadAsync(readFileSync(outputPptxPath));
      const chartsMod = await embedNativeChartWorkbooksInZip(zip, accum.charts);
      const mathsMod = await applyMathOmmlStylingInZip(zip, accum.maths);
      if (chartsMod || mathsMod) {
        writeFileSync(outputPptxPath, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
      }
    }

    if (htmlTarget) {
      runOfficeCli(exe, ['view', outputPptxPath, 'html', '--page', String(htmlTarget.slideNumber), '-o', resolve(htmlTarget.outputHtmlPath)]);
    }
  } finally {
    safeCloseResident(exe, outputPptxPath);
    accum.svgWorkspace?.cleanup();
  }

  return { pptxPath: outputPptxPath, elapsedMs: Math.round(performance.now() - t0) };
}

export async function compileDeckToPptx(deck: DeckIR, options: CompileOptions): Promise<BuildDeckResult> {
  const { pptxPath, elapsedMs } = await compileSlidesInternal(deck, deck.slides, options);
  return { deckId: deck.deckId, pptxPath, slideCount: deck.slides.length, elapsedMs };
}

export async function renderSlideSlice(deck: DeckIR, options: RenderSlideOptions): Promise<SlideRenderManifest> {
  const slide = deck.slides[options.slideIndex];
  if (!slide) {
    throw new Error(`slideIndex ${options.slideIndex} out of range for deck "${deck.deckId}" (${deck.slides.length} slides).`);
  }
  const htmlPath = resolve(options.outputHtmlPath);
  const { pptxPath, elapsedMs } = await compileSlidesInternal(deck, [slide], options, {
    slideNumber: 1,
    outputHtmlPath: htmlPath,
  });
  const bboxes = await extractSlideBBoxes(pptxPath, 1);
  return {
    deckId: deck.deckId,
    slideId: slide.slideId,
    slideIndex: options.slideIndex,
    canvas: deck.canvas,
    pptxPath,
    htmlPath,
    bboxes,
    elapsedMs,
  };
}

export async function exportSlideHtml(
  pptxPath: string,
  slideNumber: number,
  outputHtmlPath: string,
  options?: { readonly binaryPath?: string; readonly lockPath?: string; readonly verifyBinaryHash?: boolean },
): Promise<string> {
  const exe = resolveVerifiedSidecarBinary({
    binaryPath: options?.binaryPath,
    lockPath: options?.lockPath,
    verifyHash: options?.verifyBinaryHash,
  });
  const resolvedPptx = resolve(pptxPath);
  const resolvedHtml = resolve(outputHtmlPath);
  mkdirSync(dirname(resolvedHtml), { recursive: true });
  try {
    runOfficeCli(exe, ['view', resolvedPptx, 'html', '--page', String(slideNumber), '-o', resolvedHtml]);
  } finally {
    safeCloseResident(exe, resolvedPptx);
  }
  return resolvedHtml;
}
