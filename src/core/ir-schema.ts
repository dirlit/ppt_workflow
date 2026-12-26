/**
 * Deterministic runtime schema validator for DeckIR, WorkspaceConfig, and StyleProfile.
 * Reports exact field paths and enforces globally unique slideId / blockId.
 */

import { IR_SCHEMA_VERSION } from '../types/ir.ts';
import type {
  BBox, BlockIR, BlockKind, CanvasSize, ChartKind, ChartMorphMode,
  DeckIR, DiagnosticItem, MorphEnterMode, ShapePreset, SlideIR, StreamPreset,
  StyleProfile, TargetHost, TextAlign, WorkspaceConfig,
} from '../types/ir.ts';

export interface ValidationResult<T> {
  readonly ok: boolean;
  readonly value?: T;
  readonly errors: readonly DiagnosticItem[];
}
interface Ctx { readonly slideId?: string; readonly blockId?: string; }

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const STREAM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const SVG_ROOT_RE = /<svg\b/i;
const SVG_DANGEROUS_RE = /<script\b|\bon[a-z]+\s*=|javascript\s*:/i;
const VALID_KINDS: ReadonlySet<string> = new Set<BlockKind>(['text', 'shape', 'table', 'card', 'chart', 'math', 'svg']);
const VALID_ALIGNS: ReadonlySet<string> = new Set<TextAlign>(['left', 'center', 'right']);
const VALID_PRESETS: ReadonlySet<string> = new Set<ShapePreset>(['rect', 'roundRect', 'ellipse', 'line']);
const VALID_CHART_KINDS: ReadonlySet<string> = new Set<ChartKind>(['bar', 'line', 'pie', 'scatter']);
const VALID_MORPH_MODES: ReadonlySet<string> = new Set<ChartMorphMode>(['native_progressive', 'static_vector_morph']);
const VALID_MORPH_ENTERS: ReadonlySet<string> = new Set<MorphEnterMode>(['none', 'ghost']);
const VALID_HOSTS: ReadonlySet<string> = new Set<TargetHost>(['ppt365', 'wps', 'generic']);
const VALID_STREAMS: ReadonlySet<string> = new Set<StreamPreset>(['research', 'competition', 'custom']);
const MAX_BLOCK_DEPTH = 8;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function pushErr(errors: DiagnosticItem[], code: string, path: string, message: string, ctx?: Ctx): void {
  errors.push({
    code, severity: 'error', category: 'schema', path, message,
    ...(ctx?.slideId !== undefined ? { slideId: ctx.slideId } : {}),
    ...(ctx?.blockId !== undefined ? { blockId: ctx.blockId } : {}),
  });
}

function checkOptHex(v: unknown, path: string, errors: DiagnosticItem[], ctx?: Ctx): void {
  if (v !== undefined && (typeof v !== 'string' || !HEX_COLOR_RE.test(v))) pushErr(errors, 'SCHEMA_FORMAT', path, `${path} invalid hex`, ctx);
}

function checkEnum(v: unknown, allowed: ReadonlySet<string>, path: string, label: string, errors: DiagnosticItem[], ctx?: Ctx): void {
  if (typeof v !== 'string' || !allowed.has(v)) pushErr(errors, 'SCHEMA_ENUM', path, `${label} invalid enum`, ctx);
}

function checkOptEnum(v: unknown, allowed: ReadonlySet<string>, path: string, label: string, errors: DiagnosticItem[], ctx?: Ctx): void {
  if (v !== undefined) checkEnum(v, allowed, path, label, errors, ctx);
}

function checkNumRange(v: unknown, min: number, max: number, incMin: boolean, path: string, errors: DiagnosticItem[], ctx?: Ctx): void {
  if (!isFiniteNum(v) || (incMin ? v < min : v <= min) || v > max) pushErr(errors, 'SCHEMA_RANGE', path, `${path} out of range`, ctx);
}

function checkOptSafeId(v: unknown, path: string, label: string, errors: DiagnosticItem[], ctx?: Ctx): void {
  if (v !== undefined && (!isNonEmptyStr(v) || !SAFE_ID_RE.test(v))) pushErr(errors, 'SCHEMA_ID', path, `${label} invalid id`, ctx);
}

function validateCanvas(raw: unknown, path: string, errors: DiagnosticItem[]): raw is CanvasSize {
  if (!isRecord(raw)) { pushErr(errors, 'SCHEMA_TYPE', path, 'canvas must be an object'); return false; }
  const n = errors.length;
  checkNumRange(raw.widthPx, 100, 10000, true, `${path}.widthPx`, errors);
  checkNumRange(raw.heightPx, 100, 10000, true, `${path}.heightPx`, errors);
  return errors.length === n;
}

function validateBBox(raw: unknown, path: string, errors: DiagnosticItem[], ctx: Ctx): raw is BBox {
  if (!isRecord(raw)) { pushErr(errors, 'SCHEMA_TYPE', path, 'bbox must be an object', ctx); return false; }
  const n = errors.length;
  if (!isFiniteNum(raw.x)) pushErr(errors, 'SCHEMA_TYPE', `${path}.x`, 'bbox.x must be finite', ctx);
  if (!isFiniteNum(raw.y)) pushErr(errors, 'SCHEMA_TYPE', `${path}.y`, 'bbox.y must be finite', ctx);
  if (!isFiniteNum(raw.w) || raw.w <= 0) pushErr(errors, 'SCHEMA_RANGE', `${path}.w`, 'bbox.w must be > 0', ctx);
  if (!isFiniteNum(raw.h) || raw.h <= 0) pushErr(errors, 'SCHEMA_RANGE', `${path}.h`, 'bbox.h must be > 0', ctx);
  return errors.length === n;
}

function validateTextContent(raw: unknown, path: string, errors: DiagnosticItem[], ctx: Ctx): void {
  if (!isRecord(raw)) { pushErr(errors, 'SCHEMA_TYPE', path, 'text must be an object', ctx); return; }
  if (typeof raw.value !== 'string') pushErr(errors, 'SCHEMA_TYPE', `${path}.value`, 'text.value must be a string', ctx);
  if (!isNonEmptyStr(raw.fontFamily)) pushErr(errors, 'SCHEMA_REQUIRED', `${path}.fontFamily`, 'text.fontFamily must be non-empty', ctx);
  checkNumRange(raw.fontSizePt, 0, 400, false, `${path}.fontSizePt`, errors, ctx);
  checkOptHex(raw.colorHex, `${path}.colorHex`, errors, ctx);
  checkOptEnum(raw.align, VALID_ALIGNS, `${path}.align`, 'text.align', errors, ctx);
  if (raw.lineHeight !== undefined) checkNumRange(raw.lineHeight, 0, 5, false, `${path}.lineHeight`, errors, ctx);
  if (raw.paddingPx !== undefined) checkNumRange(raw.paddingPx, 0, 200, true, `${path}.paddingPx`, errors, ctx);
  if (raw.fontPath !== undefined && !isNonEmptyStr(raw.fontPath)) {
    pushErr(errors, 'SCHEMA_TYPE', `${path}.fontPath`, 'text.fontPath must be a non-empty string', ctx);
  }
}

function validateShapeContent(raw: unknown, path: string, errors: DiagnosticItem[], ctx: Ctx): void {
  if (!isRecord(raw)) { pushErr(errors, 'SCHEMA_TYPE', path, 'shape must be an object', ctx); return; }
  checkEnum(raw.preset, VALID_PRESETS, `${path}.preset`, 'shape.preset', errors, ctx);
  checkOptHex(raw.fillHex, `${path}.fillHex`, errors, ctx);
  checkOptHex(raw.strokeHex, `${path}.strokeHex`, errors, ctx);
  if (raw.strokeWidthPx !== undefined) checkNumRange(raw.strokeWidthPx, 0, 100, true, `${path}.strokeWidthPx`, errors, ctx);
  if (raw.cornerRadiusPx !== undefined) checkNumRange(raw.cornerRadiusPx, 0, 500, true, `${path}.cornerRadiusPx`, errors, ctx);
}

function validateTableContent(raw: unknown, path: string, errors: DiagnosticItem[], ctx: Ctx): void {
  if (!isRecord(raw)) { pushErr(errors, 'SCHEMA_TYPE', path, 'table must be an object', ctx); return; }
  if (!Array.isArray(raw.headers) || raw.headers.length === 0 || !raw.headers.every((h) => typeof h === 'string')) {
    pushErr(errors, 'SCHEMA_REQUIRED', `${path}.headers`, 'table.headers must be a non-empty string array', ctx);
    return;
  }
  if (!Array.isArray(raw.rows)) { pushErr(errors, 'SCHEMA_TYPE', `${path}.rows`, 'table.rows must be a 2D string array', ctx); return; }
  for (let r = 0; r < raw.rows.length; r++) {
    const row = raw.rows[r];
    if (!Array.isArray(row) || row.length !== raw.headers.length || !row.every((c) => typeof c === 'string')) {
      pushErr(errors, 'SCHEMA_RANGE', `${path}.rows[${r}]`, `row must have ${raw.headers.length} strings`, ctx);
    }
  }
  if (raw.fontSizePt !== undefined) checkNumRange(raw.fontSizePt, 0, 400, false, `${path}.fontSizePt`, errors, ctx);
}

function validateChartContent(raw: unknown, path: string, errors: DiagnosticItem[], ctx: Ctx): void {
  if (!isRecord(raw)) { pushErr(errors, 'SCHEMA_TYPE', path, 'chart must be an object', ctx); return; }
  checkEnum(raw.chartKind, VALID_CHART_KINDS, `${path}.chartKind`, 'chart.chartKind', errors, ctx);
  const catsOk = Array.isArray(raw.categories) && raw.categories.length > 0 && raw.categories.every((c) => typeof c === 'string');
  if (!catsOk) pushErr(errors, 'SCHEMA_REQUIRED', `${path}.categories`, 'categories must have >= 1 string', ctx);
  const catLen = catsOk ? (raw.categories as string[]).length : -1;
  if (!Array.isArray(raw.series) || raw.series.length === 0) {
    pushErr(errors, 'SCHEMA_REQUIRED', `${path}.series`, 'series must have >= 1 entry', ctx);
  } else {
    raw.series.forEach((s, i) => {
      const sp = `${path}.series[${i}]`;
      if (!isRecord(s)) { pushErr(errors, 'SCHEMA_TYPE', sp, 'series must be an object', ctx); return; }
      if (!isNonEmptyStr(s.name)) pushErr(errors, 'SCHEMA_REQUIRED', `${sp}.name`, 'series.name required', ctx);
      if (!Array.isArray(s.values) || !s.values.every(isFiniteNum)) {
        pushErr(errors, 'SCHEMA_TYPE', `${sp}.values`, 'series.values must be finite numbers', ctx);
      } else if (catLen > 0 && s.values.length !== catLen) {
        pushErr(errors, 'SCHEMA_RANGE', `${sp}.values`, `values length ${s.values.length} != categories ${catLen}`, ctx);
      }
      checkOptHex(s.colorHex, `${sp}.colorHex`, errors, ctx);
    });
  }
  for (const k of ['title', 'xAxisTitle', 'yAxisTitle'] as const) {
    if (raw[k] !== undefined && typeof raw[k] !== 'string') pushErr(errors, 'SCHEMA_TYPE', `${path}.${k}`, `${k} must be string`, ctx);
  }
  for (const k of ['showLegend', 'showDataLabels'] as const) {
    if (raw[k] !== undefined && typeof raw[k] !== 'boolean') pushErr(errors, 'SCHEMA_TYPE', `${path}.${k}`, `${k} must be boolean`, ctx);
  }
  checkOptEnum(raw.morphMode, VALID_MORPH_MODES, `${path}.morphMode`, 'chart.morphMode', errors, ctx);
}

function validateMathContent(raw: unknown, path: string, errors: DiagnosticItem[], ctx: Ctx): void {
  if (!isRecord(raw)) { pushErr(errors, 'SCHEMA_TYPE', path, 'math must be an object', ctx); return; }
  if (!isNonEmptyStr(raw.latex)) pushErr(errors, 'SCHEMA_REQUIRED', `${path}.latex`, 'math.latex required', ctx);
  if (raw.displayMode !== undefined && typeof raw.displayMode !== 'boolean') pushErr(errors, 'SCHEMA_TYPE', `${path}.displayMode`, 'displayMode must be boolean', ctx);
  if (raw.fontSizePt !== undefined) checkNumRange(raw.fontSizePt, 0, 400, false, `${path}.fontSizePt`, errors, ctx);
  checkOptHex(raw.colorHex, `${path}.colorHex`, errors, ctx);
}

function validateSvgContent(raw: unknown, path: string, errors: DiagnosticItem[], ctx: Ctx): void {
  if (!isRecord(raw)) { pushErr(errors, 'SCHEMA_TYPE', path, 'svg must be an object', ctx); return; }
  if (!isNonEmptyStr(raw.svgXml)) {
    pushErr(errors, 'SCHEMA_REQUIRED', `${path}.svgXml`, 'svg.svgXml required', ctx);
  } else {
    if (!SVG_ROOT_RE.test(raw.svgXml)) pushErr(errors, 'SCHEMA_FORMAT', `${path}.svgXml`, 'svgXml must contain <svg>', ctx);
    if (SVG_DANGEROUS_RE.test(raw.svgXml)) pushErr(errors, 'SCHEMA_SECURITY', `${path}.svgXml`, 'svgXml forbids <script>/handlers/javascript:', ctx);
  }
  if (raw.altText !== undefined && typeof raw.altText !== 'string') pushErr(errors, 'SCHEMA_TYPE', `${path}.altText`, 'altText must be string', ctx);
}

function validateBlock(
  raw: unknown, path: string, slideId: string | undefined, seenBlocks: Set<string>, depth: number, errors: DiagnosticItem[],
): void {
  if (depth > MAX_BLOCK_DEPTH) { pushErr(errors, 'SCHEMA_DEPTH', path, `block nesting exceeds max depth ${MAX_BLOCK_DEPTH}`, { slideId }); return; }
  if (!isRecord(raw)) { pushErr(errors, 'SCHEMA_TYPE', path, 'block must be an object', { slideId }); return; }
  const blockId = typeof raw.blockId === 'string' ? raw.blockId : undefined;
  const ctx: Ctx = { slideId, blockId };

  if (!isNonEmptyStr(raw.blockId) || !SAFE_ID_RE.test(raw.blockId)) {
    pushErr(errors, 'SCHEMA_ID', `${path}.blockId`, 'blockId must be a valid safe identifier', ctx);
  } else if (seenBlocks.has(raw.blockId)) {
    pushErr(errors, 'DUPLICATE_BLOCK_ID', `${path}.blockId`, `duplicate blockId "${raw.blockId}"`, ctx);
  } else {
    seenBlocks.add(raw.blockId);
  }
  checkEnum(raw.kind, VALID_KINDS, `${path}.kind`, 'kind', errors, ctx);
  validateBBox(raw.bbox, `${path}.bbox`, errors, ctx);
  if (typeof raw.locked !== 'boolean') pushErr(errors, 'SCHEMA_TYPE', `${path}.locked`, 'locked must be boolean', ctx);

  checkOptSafeId(raw.morphId, `${path}.morphId`, 'morphId', errors, ctx);
  checkOptSafeId(raw.partRole, `${path}.partRole`, 'partRole', errors, ctx);
  checkOptEnum(raw.morphEnter, VALID_MORPH_ENTERS, `${path}.morphEnter`, 'morphEnter', errors, ctx);
  if (raw.sourceRef !== undefined) {
    if (!isRecord(raw.sourceRef) || !isNonEmptyStr(raw.sourceRef.uri)) {
      pushErr(errors, 'SCHEMA_TYPE', `${path}.sourceRef`, 'sourceRef must have a non-empty uri', ctx);
    } else if (raw.sourceRef.page !== undefined && (!Number.isInteger(raw.sourceRef.page) || (raw.sourceRef.page as number) < 1)) {
      pushErr(errors, 'SCHEMA_RANGE', `${path}.sourceRef.page`, 'sourceRef.page must be an integer >= 1', ctx);
    }
  }
  if (raw.kind === 'text' || raw.text !== undefined) validateTextContent(raw.text, `${path}.text`, errors, ctx);
  if (raw.kind === 'shape' || raw.shape !== undefined) validateShapeContent(raw.shape, `${path}.shape`, errors, ctx);
  if (raw.kind === 'table' || raw.table !== undefined) validateTableContent(raw.table, `${path}.table`, errors, ctx);
  if (raw.kind === 'chart' || raw.chart !== undefined) validateChartContent(raw.chart, `${path}.chart`, errors, ctx);
  if (raw.kind === 'math' || raw.math !== undefined) validateMathContent(raw.math, `${path}.math`, errors, ctx);
  if (raw.kind === 'svg' || raw.svg !== undefined) validateSvgContent(raw.svg, `${path}.svg`, errors, ctx);

  if (raw.children !== undefined) {
    if (!Array.isArray(raw.children)) {
      pushErr(errors, 'SCHEMA_TYPE', `${path}.children`, 'children must be an array of blocks', ctx);
    } else {
      for (let i = 0; i < raw.children.length; i++) {
        validateBlock(raw.children[i], `${path}.children[${i}]`, slideId, seenBlocks, depth + 1, errors);
      }
    }
  }
}

export function validateDeckIR(input: unknown): ValidationResult<DeckIR> {
  const errors: DiagnosticItem[] = [];
  if (!isRecord(input)) { pushErr(errors, 'SCHEMA_TYPE', '$', 'DeckIR must be an object'); return { ok: false, errors }; }
  if (input.schemaVersion !== IR_SCHEMA_VERSION) pushErr(errors, 'SCHEMA_VERSION', '$.schemaVersion', `schemaVersion must be "${IR_SCHEMA_VERSION}"`);
  if (!isNonEmptyStr(input.deckId) || !SAFE_ID_RE.test(input.deckId)) pushErr(errors, 'SCHEMA_ID', '$.deckId', 'deckId must be a valid safe identifier');
  if (!isNonEmptyStr(input.title)) pushErr(errors, 'SCHEMA_REQUIRED', '$.title', 'title must be non-empty');
  validateCanvas(input.canvas, '$.canvas', errors);
  if (input.templatePath !== undefined && !isNonEmptyStr(input.templatePath)) pushErr(errors, 'SCHEMA_TYPE', '$.templatePath', 'templatePath must be a non-empty string');
  if (!Array.isArray(input.slides)) { pushErr(errors, 'SCHEMA_TYPE', '$.slides', 'slides must be an array'); return { ok: false, errors }; }

  const seenSlides = new Set<string>();
  const seenBlocks = new Set<string>();
  for (let i = 0; i < input.slides.length; i++) {
    const s = input.slides[i];
    const sPath = `$.slides[${i}]`;
    if (!isRecord(s)) { pushErr(errors, 'SCHEMA_TYPE', sPath, 'slide must be an object'); continue; }
    const slideId = typeof s.slideId === 'string' ? s.slideId : undefined;
    if (!isNonEmptyStr(s.slideId) || !SAFE_ID_RE.test(s.slideId)) {
      pushErr(errors, 'SCHEMA_ID', `${sPath}.slideId`, 'slideId must be a valid safe identifier');
    } else if (seenSlides.has(s.slideId)) {
      pushErr(errors, 'DUPLICATE_SLIDE_ID', `${sPath}.slideId`, `duplicate slideId "${s.slideId}"`, { slideId });
    } else {
      seenSlides.add(s.slideId);
    }
    checkOptHex(s.backgroundHex, `${sPath}.backgroundHex`, errors, { slideId });
    if (s.morphDurationMs !== undefined) checkNumRange(s.morphDurationMs, 0, 60000, false, `${sPath}.morphDurationMs`, errors, { slideId });
    checkOptEnum(s.targetHost, VALID_HOSTS, `${sPath}.targetHost`, 'targetHost', errors, { slideId });
    for (const k of ['title', 'layoutName', 'speakerNotes'] as const) {
      if (s[k] !== undefined && typeof s[k] !== 'string') pushErr(errors, 'SCHEMA_TYPE', `${sPath}.${k}`, `${k} must be a string`, { slideId });
    }
    if (!Array.isArray(s.blocks)) {
      pushErr(errors, 'SCHEMA_TYPE', `${sPath}.blocks`, 'blocks must be an array', { slideId });
    } else {
      for (let b = 0; b < s.blocks.length; b++) validateBlock(s.blocks[b], `${sPath}.blocks[${b}]`, slideId, seenBlocks, 0, errors);
    }
  }
  return errors.length === 0 ? { ok: true, value: input as unknown as DeckIR, errors } : { ok: false, errors };
}

export function validateWorkspaceConfig(input: unknown): ValidationResult<WorkspaceConfig> {
  const errors: DiagnosticItem[] = [];
  if (!isRecord(input)) { pushErr(errors, 'SCHEMA_TYPE', '$', 'WorkspaceConfig must be object'); return { ok: false, errors }; }
  if (input.schemaVersion !== IR_SCHEMA_VERSION) pushErr(errors, 'SCHEMA_VERSION', '$.schemaVersion', 'invalid schemaVersion');
  if (!isNonEmptyStr(input.streamId) || !STREAM_ID_RE.test(input.streamId)) pushErr(errors, 'SCHEMA_ID', '$.streamId', 'invalid streamId');
  if (!isNonEmptyStr(input.name)) pushErr(errors, 'SCHEMA_REQUIRED', '$.name', 'name required');
  checkEnum(input.preset, VALID_STREAMS, '$.preset', 'preset', errors);
  if (!isNonEmptyStr(input.createdAt) || Number.isNaN(Date.parse(input.createdAt))) pushErr(errors, 'SCHEMA_FORMAT', '$.createdAt', 'invalid ISO timestamp');
  if (!isNonEmptyStr(input.updatedAt) || Number.isNaN(Date.parse(input.updatedAt))) pushErr(errors, 'SCHEMA_FORMAT', '$.updatedAt', 'invalid ISO timestamp');
  validateCanvas(input.defaultCanvas, '$.defaultCanvas', errors);
  if (!isRecord(input.directories) || input.directories.templates !== 'templates' || input.directories.references !== 'references' || input.directories.decks !== 'decks') {
    pushErr(errors, 'SCHEMA_REQUIRED', '$.directories', 'directories must define templates, references, decks');
  }
  return errors.length === 0 ? { ok: true, value: input as unknown as WorkspaceConfig, errors } : { ok: false, errors };
}

export function validateStyleProfile(input: unknown): ValidationResult<StyleProfile> {
  const errors: DiagnosticItem[] = [];
  if (!isRecord(input)) { pushErr(errors, 'SCHEMA_TYPE', '$', 'StyleProfile must be object'); return { ok: false, errors }; }
  if (input.schemaVersion !== IR_SCHEMA_VERSION) pushErr(errors, 'SCHEMA_VERSION', '$.schemaVersion', 'invalid schemaVersion');
  checkEnum(input.preset, VALID_STREAMS, '$.preset', 'preset', errors);
  if (input.density !== 'high' && input.density !== 'balanced' && input.density !== 'spacious') pushErr(errors, 'SCHEMA_ENUM', '$.density', 'invalid density');
  if (!isRecord(input.palette) || !isFiniteNum(input.palette.minContrastRatio) || input.palette.minContrastRatio < 3) pushErr(errors, 'SCHEMA_RANGE', '$.palette.minContrastRatio', 'minContrastRatio >= 3');
  if (!isRecord(input.typography) || !isNonEmptyStr(input.typography.fontFamily) || !isFiniteNum(input.typography.bodyPt) || input.typography.bodyPt <= 0) pushErr(errors, 'SCHEMA_REQUIRED', '$.typography', 'invalid typography');
  if (!isRecord(input.layoutGrid) || (input.layoutGrid.columns !== 16 && input.layoutGrid.columns !== 24)) pushErr(errors, 'SCHEMA_ENUM', '$.layoutGrid.columns', 'columns must be 16 or 24');
  return errors.length === 0 ? { ok: true, value: input as unknown as StyleProfile, errors } : { ok: false, errors };
}

export function assertValidDeckIR(input: unknown): DeckIR {
  const res = validateDeckIR(input);
  if (!res.ok || !res.value) throw new Error(`Invalid DeckIR: ${res.errors.map((e) => `${e.path ?? '$'}: ${e.message}`).join('; ')}`);
  return res.value;
}

export function flattenSlideBlocks(slide: SlideIR): BlockIR[] {
  const out: BlockIR[] = [];
  const visit = (blocks: readonly BlockIR[]): void => {
    for (const blk of blocks) {
      out.push(blk);
      if (blk.children && blk.children.length > 0) visit(blk.children);
    }
  };
  visit(slide.blocks);
  return out;
}
