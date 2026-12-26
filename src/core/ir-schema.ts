/**
 * Deterministic runtime schema validator for DeckIR, WorkspaceConfig, and StyleProfile.
 * Reports exact field paths and enforces globally unique slideId / blockId.
 */

import { IR_SCHEMA_VERSION } from '../types/ir.ts';
import type {
  BBox,
  BlockIR,
  BlockKind,
  CanvasSize,
  DeckIR,
  DiagnosticItem,
  ShapePreset,
  SlideIR,
  StreamPreset,
  StyleProfile,
  TextAlign,
  WorkspaceConfig,
} from '../types/ir.ts';

export interface ValidationResult<T> {
  readonly ok: boolean;
  readonly value?: T;
  readonly errors: readonly DiagnosticItem[];
}

interface Ctx {
  readonly slideId?: string;
  readonly blockId?: string;
}

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const STREAM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const VALID_KINDS: ReadonlySet<string> = new Set<BlockKind>(['text', 'shape', 'table', 'card']);
const VALID_ALIGNS: ReadonlySet<string> = new Set<TextAlign>(['left', 'center', 'right']);
const VALID_PRESETS: ReadonlySet<string> = new Set<ShapePreset>(['rect', 'roundRect', 'ellipse', 'line']);
const VALID_STREAMS: ReadonlySet<string> = new Set<StreamPreset>(['research', 'competition', 'custom']);
const MAX_BLOCK_DEPTH = 8;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function pushErr(errors: DiagnosticItem[], code: string, path: string, message: string, ctx?: Ctx): void {
  errors.push({
    code,
    severity: 'error',
    category: 'schema',
    path,
    message,
    ...(ctx?.slideId !== undefined ? { slideId: ctx.slideId } : {}),
    ...(ctx?.blockId !== undefined ? { blockId: ctx.blockId } : {}),
  });
}

function checkOptHex(v: unknown, path: string, errors: DiagnosticItem[], ctx?: Ctx): void {
  if (v !== undefined && (typeof v !== 'string' || !HEX_COLOR_RE.test(v))) {
    pushErr(errors, 'SCHEMA_FORMAT', path, `${path} must be #RRGGBB or #RRGGBBAA`, ctx);
  }
}

function checkNumRange(
  v: unknown,
  min: number,
  max: number,
  inclusiveMin: boolean,
  path: string,
  errors: DiagnosticItem[],
  ctx?: Ctx,
): void {
  const valid = isFiniteNum(v) && (inclusiveMin ? v >= min : v > min) && v <= max;
  if (!valid) {
    const bracket = inclusiveMin ? '[' : '(';
    pushErr(errors, 'SCHEMA_RANGE', path, `${path} must be in ${bracket}${min}, ${max}]`, ctx);
  }
}

function validateCanvas(raw: unknown, path: string, errors: DiagnosticItem[]): raw is CanvasSize {
  if (!isRecord(raw)) {
    pushErr(errors, 'SCHEMA_TYPE', path, 'canvas must be an object');
    return false;
  }
  const before = errors.length;
  checkNumRange(raw.widthPx, 100, 10000, true, `${path}.widthPx`, errors);
  checkNumRange(raw.heightPx, 100, 10000, true, `${path}.heightPx`, errors);
  return errors.length === before;
}

function validateBBox(raw: unknown, path: string, errors: DiagnosticItem[], ctx: Ctx): raw is BBox {
  if (!isRecord(raw)) {
    pushErr(errors, 'SCHEMA_TYPE', path, 'bbox must be an object', ctx);
    return false;
  }
  const before = errors.length;
  if (!isFiniteNum(raw.x)) pushErr(errors, 'SCHEMA_TYPE', `${path}.x`, 'bbox.x must be a finite number', ctx);
  if (!isFiniteNum(raw.y)) pushErr(errors, 'SCHEMA_TYPE', `${path}.y`, 'bbox.y must be a finite number', ctx);
  if (!isFiniteNum(raw.w) || raw.w <= 0) pushErr(errors, 'SCHEMA_RANGE', `${path}.w`, 'bbox.w must be > 0', ctx);
  if (!isFiniteNum(raw.h) || raw.h <= 0) pushErr(errors, 'SCHEMA_RANGE', `${path}.h`, 'bbox.h must be > 0', ctx);
  return errors.length === before;
}

function validateTextContent(raw: unknown, path: string, errors: DiagnosticItem[], ctx: Ctx): void {
  if (!isRecord(raw)) {
    pushErr(errors, 'SCHEMA_TYPE', path, 'text must be an object', ctx);
    return;
  }
  if (typeof raw.value !== 'string') pushErr(errors, 'SCHEMA_TYPE', `${path}.value`, 'text.value must be a string', ctx);
  if (!isNonEmptyStr(raw.fontFamily)) {
    pushErr(errors, 'SCHEMA_REQUIRED', `${path}.fontFamily`, 'text.fontFamily must be non-empty', ctx);
  }
  checkNumRange(raw.fontSizePt, 0, 400, false, `${path}.fontSizePt`, errors, ctx);
  checkOptHex(raw.colorHex, `${path}.colorHex`, errors, ctx);
  if (raw.align !== undefined && (typeof raw.align !== 'string' || !VALID_ALIGNS.has(raw.align))) {
    pushErr(errors, 'SCHEMA_ENUM', `${path}.align`, 'text.align must be left, center, or right', ctx);
  }
  if (raw.lineHeight !== undefined) checkNumRange(raw.lineHeight, 0, 5, false, `${path}.lineHeight`, errors, ctx);
  if (raw.paddingPx !== undefined) checkNumRange(raw.paddingPx, 0, 200, true, `${path}.paddingPx`, errors, ctx);
  if (raw.fontPath !== undefined && !isNonEmptyStr(raw.fontPath)) {
    pushErr(errors, 'SCHEMA_TYPE', `${path}.fontPath`, 'text.fontPath must be a non-empty string', ctx);
  }
}

function validateShapeContent(raw: unknown, path: string, errors: DiagnosticItem[], ctx: Ctx): void {
  if (!isRecord(raw)) {
    pushErr(errors, 'SCHEMA_TYPE', path, 'shape must be an object', ctx);
    return;
  }
  if (typeof raw.preset !== 'string' || !VALID_PRESETS.has(raw.preset)) {
    pushErr(errors, 'SCHEMA_ENUM', `${path}.preset`, 'shape.preset must be rect, roundRect, ellipse, or line', ctx);
  }
  checkOptHex(raw.fillHex, `${path}.fillHex`, errors, ctx);
  checkOptHex(raw.strokeHex, `${path}.strokeHex`, errors, ctx);
  if (raw.strokeWidthPx !== undefined) checkNumRange(raw.strokeWidthPx, 0, 100, true, `${path}.strokeWidthPx`, errors, ctx);
  if (raw.cornerRadiusPx !== undefined) checkNumRange(raw.cornerRadiusPx, 0, 500, true, `${path}.cornerRadiusPx`, errors, ctx);
}

function validateTableContent(raw: unknown, path: string, errors: DiagnosticItem[], ctx: Ctx): void {
  if (!isRecord(raw)) {
    pushErr(errors, 'SCHEMA_TYPE', path, 'table must be an object', ctx);
    return;
  }
  if (!Array.isArray(raw.headers) || raw.headers.length === 0 || !raw.headers.every((h) => typeof h === 'string')) {
    pushErr(errors, 'SCHEMA_REQUIRED', `${path}.headers`, 'table.headers must be a non-empty string array', ctx);
    return;
  }
  if (!Array.isArray(raw.rows)) {
    pushErr(errors, 'SCHEMA_TYPE', `${path}.rows`, 'table.rows must be a 2D string array', ctx);
    return;
  }
  for (let r = 0; r < raw.rows.length; r++) {
    const row = raw.rows[r];
    if (!Array.isArray(row) || row.length !== raw.headers.length || !row.every((c) => typeof c === 'string')) {
      pushErr(errors, 'SCHEMA_RANGE', `${path}.rows[${r}]`, `row must have ${raw.headers.length} strings`, ctx);
    }
  }
  if (raw.fontSizePt !== undefined) checkNumRange(raw.fontSizePt, 0, 400, false, `${path}.fontSizePt`, errors, ctx);
}

function validateBlock(
  raw: unknown,
  path: string,
  slideId: string | undefined,
  seenBlocks: Set<string>,
  depth: number,
  errors: DiagnosticItem[],
): void {
  if (depth > MAX_BLOCK_DEPTH) {
    pushErr(errors, 'SCHEMA_DEPTH', path, `block nesting exceeds max depth ${MAX_BLOCK_DEPTH}`, { slideId });
    return;
  }
  if (!isRecord(raw)) {
    pushErr(errors, 'SCHEMA_TYPE', path, 'block must be an object', { slideId });
    return;
  }
  const blockId = typeof raw.blockId === 'string' ? raw.blockId : undefined;
  const ctx: Ctx = { slideId, blockId };

  if (!isNonEmptyStr(raw.blockId) || !SAFE_ID_RE.test(raw.blockId)) {
    pushErr(errors, 'SCHEMA_ID', `${path}.blockId`, 'blockId must be a valid safe identifier', ctx);
  } else if (seenBlocks.has(raw.blockId)) {
    pushErr(errors, 'DUPLICATE_BLOCK_ID', `${path}.blockId`, `duplicate blockId "${raw.blockId}"`, ctx);
  } else {
    seenBlocks.add(raw.blockId);
  }
  if (typeof raw.kind !== 'string' || !VALID_KINDS.has(raw.kind)) {
    pushErr(errors, 'SCHEMA_ENUM', `${path}.kind`, 'kind must be text, shape, table, or card', ctx);
  }
  validateBBox(raw.bbox, `${path}.bbox`, errors, ctx);
  if (typeof raw.locked !== 'boolean') pushErr(errors, 'SCHEMA_TYPE', `${path}.locked`, 'locked must be boolean', ctx);

  if (raw.morphId !== undefined && (!isNonEmptyStr(raw.morphId) || !SAFE_ID_RE.test(raw.morphId))) {
    pushErr(errors, 'SCHEMA_ID', `${path}.morphId`, 'morphId must be a valid safe identifier', ctx);
  }
  if (raw.partRole !== undefined && (!isNonEmptyStr(raw.partRole) || !SAFE_ID_RE.test(raw.partRole))) {
    pushErr(errors, 'SCHEMA_ID', `${path}.partRole`, 'partRole must be a valid safe identifier', ctx);
  }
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
  if (!isRecord(input)) {
    pushErr(errors, 'SCHEMA_TYPE', '$', 'DeckIR must be an object');
    return { ok: false, errors };
  }
  if (input.schemaVersion !== IR_SCHEMA_VERSION) {
    pushErr(errors, 'SCHEMA_VERSION', '$.schemaVersion', `schemaVersion must be "${IR_SCHEMA_VERSION}"`);
  }
  if (!isNonEmptyStr(input.deckId) || !SAFE_ID_RE.test(input.deckId)) {
    pushErr(errors, 'SCHEMA_ID', '$.deckId', 'deckId must be a valid safe identifier');
  }
  if (!isNonEmptyStr(input.title)) pushErr(errors, 'SCHEMA_REQUIRED', '$.title', 'title must be non-empty');
  validateCanvas(input.canvas, '$.canvas', errors);
  if (input.templatePath !== undefined && !isNonEmptyStr(input.templatePath)) {
    pushErr(errors, 'SCHEMA_TYPE', '$.templatePath', 'templatePath must be a non-empty string');
  }
  if (!Array.isArray(input.slides)) {
    pushErr(errors, 'SCHEMA_TYPE', '$.slides', 'slides must be an array');
    return { ok: false, errors };
  }

  const seenSlides = new Set<string>();
  const seenBlocks = new Set<string>();
  for (let i = 0; i < input.slides.length; i++) {
    const s = input.slides[i];
    const sPath = `$.slides[${i}]`;
    if (!isRecord(s)) {
      pushErr(errors, 'SCHEMA_TYPE', sPath, 'slide must be an object');
      continue;
    }
    const slideId = typeof s.slideId === 'string' ? s.slideId : undefined;
    if (!isNonEmptyStr(s.slideId) || !SAFE_ID_RE.test(s.slideId)) {
      pushErr(errors, 'SCHEMA_ID', `${sPath}.slideId`, 'slideId must be a valid safe identifier');
    } else if (seenSlides.has(s.slideId)) {
      pushErr(errors, 'DUPLICATE_SLIDE_ID', `${sPath}.slideId`, `duplicate slideId "${s.slideId}"`, { slideId });
    } else {
      seenSlides.add(s.slideId);
    }
    checkOptHex(s.backgroundHex, `${sPath}.backgroundHex`, errors, { slideId });
    if (!Array.isArray(s.blocks)) {
      pushErr(errors, 'SCHEMA_TYPE', `${sPath}.blocks`, 'blocks must be an array', { slideId });
    } else {
      for (let b = 0; b < s.blocks.length; b++) {
        validateBlock(s.blocks[b], `${sPath}.blocks[${b}]`, slideId, seenBlocks, 0, errors);
      }
    }
  }
  return errors.length === 0 ? { ok: true, value: input as unknown as DeckIR, errors } : { ok: false, errors };
}

export function validateWorkspaceConfig(input: unknown): ValidationResult<WorkspaceConfig> {
  const errors: DiagnosticItem[] = [];
  if (!isRecord(input)) {
    pushErr(errors, 'SCHEMA_TYPE', '$', 'WorkspaceConfig must be an object');
    return { ok: false, errors };
  }
  if (input.schemaVersion !== IR_SCHEMA_VERSION) {
    pushErr(errors, 'SCHEMA_VERSION', '$.schemaVersion', `schemaVersion must be "${IR_SCHEMA_VERSION}"`);
  }
  if (!isNonEmptyStr(input.streamId) || !STREAM_ID_RE.test(input.streamId)) {
    pushErr(errors, 'SCHEMA_ID', '$.streamId', 'streamId must match /^[a-z0-9][a-z0-9_-]{0,47}$/');
  }
  if (!isNonEmptyStr(input.name)) pushErr(errors, 'SCHEMA_REQUIRED', '$.name', 'name must be non-empty');
  if (typeof input.preset !== 'string' || !VALID_STREAMS.has(input.preset)) {
    pushErr(errors, 'SCHEMA_ENUM', '$.preset', 'preset must be research, competition, or custom');
  }
  if (!isNonEmptyStr(input.createdAt) || Number.isNaN(Date.parse(input.createdAt))) {
    pushErr(errors, 'SCHEMA_FORMAT', '$.createdAt', 'createdAt must be a valid ISO timestamp');
  }
  if (!isNonEmptyStr(input.updatedAt) || Number.isNaN(Date.parse(input.updatedAt))) {
    pushErr(errors, 'SCHEMA_FORMAT', '$.updatedAt', 'updatedAt must be a valid ISO timestamp');
  }
  validateCanvas(input.defaultCanvas, '$.defaultCanvas', errors);
  if (
    !isRecord(input.directories) ||
    input.directories.templates !== 'templates' ||
    input.directories.references !== 'references' ||
    input.directories.decks !== 'decks'
  ) {
    pushErr(errors, 'SCHEMA_REQUIRED', '$.directories', 'directories must define templates, references, and decks');
  }
  return errors.length === 0 ? { ok: true, value: input as unknown as WorkspaceConfig, errors } : { ok: false, errors };
}

export function validateStyleProfile(input: unknown): ValidationResult<StyleProfile> {
  const errors: DiagnosticItem[] = [];
  if (!isRecord(input)) {
    pushErr(errors, 'SCHEMA_TYPE', '$', 'StyleProfile must be an object');
    return { ok: false, errors };
  }
  if (input.schemaVersion !== IR_SCHEMA_VERSION) {
    pushErr(errors, 'SCHEMA_VERSION', '$.schemaVersion', `schemaVersion must be "${IR_SCHEMA_VERSION}"`);
  }
  if (typeof input.preset !== 'string' || !VALID_STREAMS.has(input.preset)) {
    pushErr(errors, 'SCHEMA_ENUM', '$.preset', 'preset must be research, competition, or custom');
  }
  if (input.density !== 'high' && input.density !== 'balanced' && input.density !== 'spacious') {
    pushErr(errors, 'SCHEMA_ENUM', '$.density', 'density must be high, balanced, or spacious');
  }
  if (!isRecord(input.palette) || !isFiniteNum(input.palette.minContrastRatio) || input.palette.minContrastRatio < 3) {
    pushErr(errors, 'SCHEMA_RANGE', '$.palette.minContrastRatio', 'palette.minContrastRatio must be >= 3');
  }
  if (!isRecord(input.typography) || !isNonEmptyStr(input.typography.fontFamily) || !isFiniteNum(input.typography.bodyPt) || input.typography.bodyPt <= 0) {
    pushErr(errors, 'SCHEMA_REQUIRED', '$.typography', 'typography must specify valid fontFamily and bodyPt > 0');
  }
  if (!isRecord(input.layoutGrid) || (input.layoutGrid.columns !== 16 && input.layoutGrid.columns !== 24)) {
    pushErr(errors, 'SCHEMA_ENUM', '$.layoutGrid.columns', 'layoutGrid.columns must be 16 or 24');
  }
  return errors.length === 0 ? { ok: true, value: input as unknown as StyleProfile, errors } : { ok: false, errors };
}

export function assertValidDeckIR(input: unknown): DeckIR {
  const res = validateDeckIR(input);
  if (!res.ok || !res.value) {
    throw new Error(`Invalid DeckIR: ${res.errors.map((e) => `${e.path ?? '$'}: ${e.message}`).join('; ')}`);
  }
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
