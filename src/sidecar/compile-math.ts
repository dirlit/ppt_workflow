/**
 * Native OOXML OMML Math compiler for OfficeCLI v1.0.166+.
 * Compiles LaTeX expressions via OfficeCLI `add equation` into native `<a14:m><m:oMath>`
 * nodes with `pptwf:` `@descr` tagging and OpenXML-valid display alignment & run styling.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import JSZip from 'jszip';
import type { BlockIR, MathContent } from '../types/ir.ts';
import { formatSemanticDescr, parseXmlAttrs } from '../ooxml/bbox-extract.ts';
import type { OfficeCliBatchCommand } from './compile-chart.ts';

export interface CompiledMathRef {
  readonly slideNumber: number;
  readonly shapeId: string;
  readonly blockId: string;
  readonly math: MathContent;
}

const PT_PER_PX = 0.75;

function pxToPt(px: number): string {
  return `${Math.round(px * PT_PER_PX * 1000) / 1000}pt`;
}

function normalizeHex(hex: string | undefined): string | undefined {
  const trimmed = hex?.trim();
  if (!trimmed) return undefined;
  return trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
}

function stripHex6(hex: string | undefined): string | undefined {
  const clean = (hex ?? '').trim().replace(/^#/, '');
  return /^[0-9a-fA-F]{6,8}$/.test(clean) ? clean.slice(0, 6).toUpperCase() : undefined;
}

/** Strips outer LaTeX math delimiters (`$$...$$`, `$...$`, `\[...\]`, `\(...\)`) for OfficeCLI FormulaParser. */
export function normalizeLatexFormula(rawLatex: string): string {
  const trimmed = rawLatex.trim();
  if (trimmed.startsWith('$$') && trimmed.endsWith('$$') && trimmed.length > 4) {
    return trimmed.slice(2, -2).trim();
  }
  if (trimmed.startsWith('$') && trimmed.endsWith('$') && trimmed.length > 2) {
    return trimmed.slice(1, -1).trim();
  }
  if (trimmed.startsWith('\\[') && trimmed.endsWith('\\]') && trimmed.length > 4) {
    return trimmed.slice(2, -2).trim();
  }
  if (trimmed.startsWith('\\(') && trimmed.endsWith('\\)') && trimmed.length > 4) {
    return trimmed.slice(2, -2).trim();
  }
  return trimmed;
}

/** Builds OfficeCLI batch commands to emit a native OMML `<m:oMath>` equation + `pptwf:` `@descr`. */
export function buildMathCommands(
  block: BlockIR,
  slidePath: string,
  shapeId: string,
): OfficeCliBatchCommand[] {
  const math = block.math;
  if (!math) throw new Error(`Math block "${block.blockId}" is missing math content.`);

  const formula = normalizeLatexFormula(math.latex);
  if (formula.length === 0) throw new Error(`Math block "${block.blockId}" has empty LaTeX formula.`);

  const setProps: Record<string, string> = {
    name: block.morphId ? `!!${block.morphId}` : block.blockId,
  };
  if (math.fontSizePt !== undefined) setProps['size'] = `${math.fontSizePt}pt`;
  const color = normalizeHex(math.colorHex);
  if (color) setProps['color'] = color;

  const role = block.partRole;
  const descr = formatSemanticDescr(role !== undefined ? { b: block.blockId, e: role } : { b: block.blockId });

  return [
    {
      command: 'add',
      parent: slidePath,
      type: 'equation',
      props: {
        id: shapeId,
        formula,
        x: pxToPt(block.bbox.x),
        y: pxToPt(block.bbox.y),
        width: pxToPt(Math.max(block.bbox.w, 1)),
        height: pxToPt(Math.max(block.bbox.h, 1)),
      },
    },
    { command: 'set', path: `${slidePath}/shape[@id=${shapeId}]`, props: setProps },
    { command: 'raw-set', part: slidePath, xpath: `//p:cNvPr[@id='${shapeId}']`, action: 'setattr', xml: `descr=${descr}` },
  ];
}

function buildOmmlRunRPr(math: MathContent): string | undefined {
  const sz = math.fontSizePt !== undefined ? Math.round(math.fontSizePt * 100) : undefined;
  const hex = stripHex6(math.colorHex);
  if (sz === undefined && hex === undefined) return undefined;
  const szAttr = sz !== undefined ? ` sz="${sz}"` : '';
  if (hex) {
    return `<a:rPr lang="en-US"${szAttr}><a:solidFill><a:srgbClr val="${hex}" /></a:solidFill></a:rPr>`;
  }
  return `<a:rPr lang="en-US"${szAttr} />`;
}

function styleEquationShapeXml(shapeXml: string, math: MathContent): string {
  let out = shapeXml;
  const algn = math.displayMode === false ? 'l' : 'ctr';
  if (!out.includes('<a:pPr')) {
    out = out.replace(/(<a:p\b[^>]*>)(<mc:AlternateContent\b)/, `$1<a:pPr algn="${algn}" />$2`);
  }
  const runRPr = buildOmmlRunRPr(math);
  if (runRPr) {
    out = out.replace(/<m:r>(<m:rPr>[\s\S]*?<\/m:rPr>)?(<m:t\b)/g, (_, mRPr: string | undefined, mT: string) =>
      `<m:r>${mRPr ?? ''}${runRPr}${mT}`,
    );
  }
  return out;
}

/** Applies schema-valid `<a:pPr>` alignment and `<m:r>/<a:rPr>` font/color styling inside `.pptx` zip. */
export async function applyMathOmmlStylingInZip(
  zip: JSZip,
  maths: readonly CompiledMathRef[],
): Promise<boolean> {
  if (maths.length === 0) return false;
  let modified = false;

  const bySlide = new Map<number, CompiledMathRef[]>();
  for (const ref of maths) {
    const list = bySlide.get(ref.slideNumber);
    if (list) list.push(ref);
    else bySlide.set(ref.slideNumber, [ref]);
  }

  for (const [slideNum, refs] of bySlide) {
    const slidePart = `ppt/slides/slide${slideNum}.xml`;
    const slideXml = await zip.file(slidePart)?.async('string');
    if (!slideXml) continue;

    const refById = new Map(refs.map((r) => [r.shapeId, r.math]));
    const updatedXml = slideXml.replace(/<p:sp\b[\s\S]*?<\/p:sp>/g, (spXml) => {
      const cNvPr = /<p:cNvPr\b([^>]*)\/?>/.exec(spXml);
      if (!cNvPr) return spXml;
      const id = parseXmlAttrs(cNvPr[1])['id'];
      const math = id ? refById.get(id) : undefined;
      if (!math) return spXml;
      const styled = styleEquationShapeXml(spXml, math);
      if (styled !== spXml) modified = true;
      return styled;
    });

    if (updatedXml !== slideXml) zip.file(slidePart, updatedXml);
  }
  return modified;
}

/** Standalone helper to apply OMML alignment & font/color styling to a saved `.pptx` file. */
export async function applyMathOmmlStyling(
  pptxPath: string,
  maths: readonly CompiledMathRef[],
): Promise<void> {
  if (maths.length === 0) return;
  const zip = await JSZip.loadAsync(readFileSync(pptxPath));
  if (await applyMathOmmlStylingInZip(zip, maths)) {
    writeFileSync(pptxPath, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  }
}
