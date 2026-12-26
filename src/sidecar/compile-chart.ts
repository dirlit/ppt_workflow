/**
 * Native OOXML Chart compiler for OfficeCLI v1.0.166+.
 * Emits OfficeCLI `add chart` + `@descr` commands, then relocates charts to canonical
 * `ppt/charts/chartN.xml` backed by embedded `ppt/embeddings/chartN.xlsx` + `<c:externalData>`.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import JSZip from 'jszip';
import type { BlockIR, ChartContent, ChartKind } from '../types/ir.ts';
import { formatSemanticDescr, parseXmlAttrs, relsPathForPart, resolveRelTarget } from '../ooxml/bbox-extract.ts';

export interface OfficeCliBatchCommand {
  readonly command: string;
  readonly path?: string;
  readonly parent?: string;
  readonly type?: string;
  readonly props?: Record<string, string>;
  readonly part?: string;
  readonly xpath?: string;
  readonly action?: string;
  readonly xml?: string;
}

export interface CompiledChartRef {
  readonly slideNumber: number;
  readonly shapeId: string;
  readonly blockId: string;
  readonly chart: ChartContent;
}

const PT_PER_PX = 0.75;
const DEFAULT_COLORS = ['0F62FE', '198038', '8A3FFC', 'FA4D56', '007D79', 'B28600', '1192E8', '9F1853'] as const;
const CHART_TYPE_MAP: Readonly<Record<ChartKind, string>> = { bar: 'column', line: 'line', pie: 'pie', scatter: 'scatter' };
const XLSX_CT = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PKG_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/package';
const XML_HDR = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

const pxToPt = (px: number): string => `${Math.round(px * PT_PER_PX * 1000) / 1000}pt`;

function stripHex6(hex: string | undefined, fallback: string): string {
  const clean = (hex ?? '').trim().replace(/^#/, '');
  return /^[0-9a-fA-F]{6,8}$/.test(clean) ? clean.slice(0, 6).toUpperCase() : fallback;
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function excelCol(zeroIdx: number): string {
  let n = zeroIdx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function resolveScatterX(categories: readonly string[]): number[] {
  return categories.map((cat, idx) => {
    const t = cat.trim();
    const num = Number(t);
    return t.length > 0 && Number.isFinite(num) ? num : idx + 1;
  });
}

/** Builds OfficeCLI batch commands to create a native chart + `pptwf:` `@descr` tag. */
export function buildChartCommands(block: BlockIR, slidePath: string, shapeId: string): OfficeCliBatchCommand[] {
  const chart = block.chart;
  if (!chart) throw new Error(`Chart block "${block.blockId}" is missing chart content.`);

  const catTokens = chart.chartKind === 'scatter'
    ? resolveScatterX(chart.categories).map(String)
    : chart.categories.map((c) => c.replace(/,/g, ';'));
  const legendPos = chart.showLegend === false
    ? 'none'
    : chart.showLegend === true || chart.series.length > 1 || chart.chartKind === 'pie' ? 'bottom' : 'none';

  const props: Record<string, string> = {
    id: shapeId,
    name: block.morphId ? `!!${block.morphId}` : block.blockId,
    chartType: CHART_TYPE_MAP[chart.chartKind],
    x: pxToPt(block.bbox.x),
    y: pxToPt(block.bbox.y),
    width: pxToPt(Math.max(block.bbox.w, 1)),
    height: pxToPt(Math.max(block.bbox.h, 1)),
    categories: catTokens.join(','),
    title: chart.title?.trim() ? chart.title.trim() : 'none',
    legend: legendPos,
  };
  if (chart.showDataLabels === true) props['dataLabels'] = 'value';
  if (chart.chartKind !== 'pie') {
    if (chart.xAxisTitle?.trim()) props['cattitle'] = chart.xAxisTitle.trim();
    if (chart.yAxisTitle?.trim()) props['axistitle'] = chart.yAxisTitle.trim();
  }
  chart.series.forEach((s, i) => {
    const p = `series${i + 1}`;
    props[`${p}.name`] = s.name;
    props[`${p}.values`] = s.values.join(',');
    props[`${p}.color`] = stripHex6(s.colorHex, DEFAULT_COLORS[i % DEFAULT_COLORS.length]);
  });

  const descr = formatSemanticDescr(block.partRole !== undefined ? { b: block.blockId, e: block.partRole } : { b: block.blockId });
  return [
    { command: 'add', parent: slidePath, type: 'chart', props },
    { command: 'raw-set', part: slidePath, xpath: `//p:cNvPr[@id='${shapeId}']`, action: 'setattr', xml: `descr=${descr}` },
  ];
}

/** Generates an OpenXML-valid `.xlsx` workbook backing a chart's categories and series. */
export async function buildChartXlsxBuffer(chart: ChartContent): Promise<Buffer> {
  const z = new JSZip();
  const relsNs = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const docRel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  z.file('[Content_Types].xml',
    `${XML_HDR}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>');
  z.file('_rels/.rels', `${XML_HDR}<Relationships xmlns="${relsNs}"><Relationship Id="rId1" Type="${docRel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  z.file('xl/workbook.xml', `${XML_HDR}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${docRel}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  z.file('xl/_rels/workbook.xml.rels', `${XML_HDR}<Relationships xmlns="${relsNs}"><Relationship Id="rId1" Type="${docRel}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`);

  const scatterX = chart.chartKind === 'scatter' ? resolveScatterX(chart.categories) : null;
  const header = ['<c r="A1" t="inlineStr"><is><t>Category</t></is></c>',
    ...chart.series.map((s, i) => `<c r="${excelCol(i + 1)}1" t="inlineStr"><is><t>${escapeXml(s.name)}</t></is></c>`)];
  const rows = [`<row r="1">${header.join('')}</row>`];
  chart.categories.forEach((cat, r) => {
    const rowNum = r + 2;
    const catCell = scatterX ? `<c r="A${rowNum}"><v>${scatterX[r]}</v></c>` : `<c r="A${rowNum}" t="inlineStr"><is><t>${escapeXml(cat)}</t></is></c>`;
    const vals = chart.series.map((s, si) => `<c r="${excelCol(si + 1)}${rowNum}"><v>${s.values[r]}</v></c>`);
    rows.push(`<row r="${rowNum}">${catCell}${vals.join('')}</row>`);
  });
  z.file('xl/worksheets/sheet1.xml', `${XML_HDR}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows.join('')}</sheetData></worksheet>`);
  return z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

function findChartRelIdInSlide(slideXml: string, shapeId: string): string | undefined {
  for (const m of slideXml.matchAll(/<p:graphicFrame\b[\s\S]*?<\/p:graphicFrame>/g)) {
    const cNvPr = /<p:cNvPr\b([^>]*)\/?>/.exec(m[0]);
    if (!cNvPr || parseXmlAttrs(cNvPr[1])['id'] !== shapeId) continue;
    const chartTag = /<c:chart\b([^>]*)\/?>/.exec(m[0]);
    if (chartTag) return parseXmlAttrs(chartTag[1])['r:id'];
  }
  return undefined;
}

function linkChartXmlToWorkbook(chartXml: string, chart: ChartContent, relId: string): string {
  let out = chartXml.includes('xmlns:r=')
    ? chartXml
    : chartXml.replace('<c:chartSpace ', '<c:chartSpace xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ');
  const endRow = chart.categories.length + 1;
  const catPts = `<c:ptCount val="${chart.categories.length}" />${chart.categories.map((v, i) => `<c:pt idx="${i}"><c:v>${escapeXml(v)}</c:v></c:pt>`).join('')}`;
  let sIdx = 0;

  out = out.replace(/<c:ser>[\s\S]*?<\/c:ser>/g, (serBlock) => {
    const s = chart.series[sIdx];
    const col = excelCol(sIdx + 1);
    sIdx += 1;
    if (!s) return serBlock;
    return serBlock
      .replace(/<c:tx><c:v>[\s\S]*?<\/c:v><\/c:tx>/, `<c:tx><c:strRef><c:f>Sheet1!$${col}$1</c:f><c:strCache><c:ptCount val="1" /><c:pt idx="0"><c:v>${escapeXml(s.name)}</c:v></c:pt></c:strCache></c:strRef></c:tx>`)
      .replace(/<c:cat><c:strLit>[\s\S]*?<\/c:strLit><\/c:cat>/, `<c:cat><c:strRef><c:f>Sheet1!$A$2:$A$${endRow}</c:f><c:strCache>${catPts}</c:strCache></c:strRef></c:cat>`)
      .replace(/<c:cat><c:numLit>([\s\S]*?)<\/c:numLit><\/c:cat>/, `<c:cat><c:numRef><c:f>Sheet1!$A$2:$A$${endRow}</c:f><c:numCache>$1</c:numCache></c:numRef></c:cat>`)
      .replace(/<c:xVal><c:numLit>([\s\S]*?)<\/c:numLit><\/c:xVal>/, `<c:xVal><c:numRef><c:f>Sheet1!$A$2:$A$${endRow}</c:f><c:numCache>$1</c:numCache></c:numRef></c:xVal>`)
      .replace(/<c:val><c:numLit>([\s\S]*?)<\/c:numLit><\/c:val>/, `<c:val><c:numRef><c:f>Sheet1!$${col}$2:$${col}$${endRow}</c:f><c:numCache>$1</c:numCache></c:numRef></c:val>`)
      .replace(/<c:yVal><c:numLit>([\s\S]*?)<\/c:numLit><\/c:yVal>/, `<c:yVal><c:numRef><c:f>Sheet1!$${col}$2:$${col}$${endRow}</c:f><c:numCache>$1</c:numCache></c:numRef></c:yVal>`);
  });

  return out.includes('<c:externalData')
    ? out
    : out.replace('</c:chartSpace>', `<c:externalData r:id="${relId}"><c:autoUpdate val="0" /></c:externalData></c:chartSpace>`);
}

function nextFreeNum(zip: JSZip, re: RegExp): number {
  let max = 0;
  for (const name of Object.keys(zip.files)) {
    const m = re.exec(name);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

/** Relocates compiled charts to `ppt/charts/chartN.xml` and embeds linked `ppt/embeddings/chartN.xlsx`. */
export async function embedNativeChartWorkbooksInZip(zip: JSZip, charts: readonly CompiledChartRef[]): Promise<boolean> {
  if (charts.length === 0) return false;
  let modified = false;
  let nextChart = nextFreeNum(zip, /^ppt\/charts\/chart(\d+)\.xml$/i);
  let nextEmbed = nextFreeNum(zip, /^ppt\/embeddings\/chart(\d+)\.xlsx$/i);
  let ct = (await zip.file('[Content_Types].xml')?.async('string')) ?? '';

  for (const ref of charts) {
    const slidePart = `ppt/slides/slide${ref.slideNumber}.xml`;
    const slideXml = await zip.file(slidePart)?.async('string');
    const relId = slideXml ? findChartRelIdInSlide(slideXml, ref.shapeId) : undefined;
    const slideRelsPart = relsPathForPart(slidePart);
    let slideRelsXml = relId ? await zip.file(slideRelsPart)?.async('string') : undefined;
    if (!relId || !slideRelsXml) continue;

    let rawTarget: string | undefined;
    for (const rm of slideRelsXml.matchAll(/<Relationship\b([^>]*)\/>/g)) {
      const a = parseXmlAttrs(rm[1]);
      if (a['Id'] === relId) { rawTarget = a['Target']; break; }
    }
    if (!rawTarget) continue;

    const oldChartPart = resolveRelTarget(slidePart, rawTarget);
    const oldChartXml = await zip.file(oldChartPart)?.async('string');
    if (!oldChartXml) continue;

    const cNum = nextChart++;
    const eNum = nextEmbed++;
    const newChartPart = `ppt/charts/chart${cNum}.xml`;
    const embedPart = `ppt/embeddings/chart${eNum}.xlsx`;

    if (oldChartPart !== newChartPart) zip.remove(oldChartPart);
    zip.file(newChartPart, linkChartXmlToWorkbook(oldChartXml, ref.chart, 'rId1'));
    zip.file(embedPart, await buildChartXlsxBuffer(ref.chart));
    zip.file(relsPathForPart(newChartPart),
      '<?xml version="1.0" encoding="utf-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      `<Relationship Id="rId1" Type="${PKG_REL}" Target="../embeddings/chart${eNum}.xlsx" /></Relationships>`);

    const targetVal = `../charts/chart${cNum}.xml`;
    slideRelsXml = slideRelsXml
      .replace(new RegExp(`(<Relationship\\b[^>]*\\bId="${relId}"[^>]*\\bTarget=")([^"]*)(")`), `$1${targetVal}$3`)
      .replace(new RegExp(`(<Relationship\\b[^>]*\\bTarget=")([^"]*)("[^>]*\\bId="${relId}")`), `$1${targetVal}$3`);
    zip.file(slideRelsPart, slideRelsXml);

    const oldOv = `/${oldChartPart}`;
    const newOv = `/${newChartPart}`;
    if (ct.includes(`PartName="${oldOv}"`)) ct = ct.replace(`PartName="${oldOv}"`, `PartName="${newOv}"`);
    else if (!ct.includes(`PartName="${newOv}"`)) ct = ct.replace('</Types>', `<Override PartName="${newOv}" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml" /></Types>`);
    modified = true;
  }

  if (modified) {
    if (!ct.includes('Extension="xlsx"')) ct = ct.replace('</Types>', `<Default Extension="xlsx" ContentType="${XLSX_CT}" /></Types>`);
    zip.file('[Content_Types].xml', ct);
  }
  return modified;
}

/** Standalone helper to upgrade native charts in a saved `.pptx` file on disk. */
export async function embedNativeChartWorkbooks(pptxPath: string, charts: readonly CompiledChartRef[]): Promise<void> {
  if (charts.length === 0) return;
  const zip = await JSZip.loadAsync(readFileSync(pptxPath));
  if (await embedNativeChartWorkbooksInZip(zip, charts)) {
    writeFileSync(pptxPath, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  }
}
