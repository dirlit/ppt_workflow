/**
 * Standardized AI Tool primitives & JSON Schema registry shared by CLI, MCP stdio, and automation.
 * Keeps `getAgentToolSchemas()` at 16 M2 tools; exposes 5 M3 tools via `M3_AGENT_TOOL_SCHEMAS`,
 * `getM3AgentToolSchemas()`, `getAllAgentToolSchemas()`, and `executeAgentTool()`.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type {
  BlockIR, BlockPatchChanges, CanvasSize, DeckIR, DeckPatchOp, LockResolution,
  SlideIR, SlidePatchChanges, StreamPreset, StyleProfile, TargetHost,
} from '../types/ir.ts';
import type { AgentToolName, JsonSchemaObject, ToolCallRequest, ToolCallResponse, ToolSchemaDefinition } from '../types/workflow.ts';
import { createCompiler, type CoreCompiler } from './compiler.ts';
import { applyAndPersistExemplar, listExemplars, saveExemplar } from './exemplar-store.ts';
import { assertValidDeckIR } from './ir-schema.ts';
import { applyPatch, resolveAndApplyPatch } from './patch-engine.ts';
import { runPreflightCheck } from './preflight-rules.ts';
import { createSnapshot, diffDecks, listSnapshots, rollbackToSnapshot, toSnapshotListItem } from './snapshot-store.ts';
import {
  assertSafeSegment, assertSafeStreamId, initWorkspaceStream, listWorkspaceStreams,
  loadDeck, loadWorkspaceStream, resolveSafeChildPath, resolveStreamAssetPath, saveDeck, WorkspacePathError,
} from './workspace-store.ts';

export type M3AgentToolName = 'deck_preflight' | 'deck_export_slice' | 'exemplar_save' | 'exemplar_list' | 'exemplar_apply';
export type AnyAgentToolName = AgentToolName | M3AgentToolName;
export interface M3ToolSchemaDefinition { readonly name: M3AgentToolName; readonly description: string; readonly inputSchema: JsonSchemaObject; }
export interface AnyToolSchemaDefinition { readonly name: AnyAgentToolName; readonly description: string; readonly inputSchema: JsonSchemaObject; }
export interface AgentToolContext { readonly workspacesRoot: string; readonly compiler?: CoreCompiler; }

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const S = { type: 'string' } as const;
const N = { type: 'number' } as const;
const B = { type: 'boolean' } as const;
const O = { type: 'object' } as const;
const AS = { type: 'array', items: S } as const;
const RES = { type: 'string', enum: ['shrink_target', 'unlock_temp', 'cancel'] } as const;
const PRE = { type: 'string', enum: ['research', 'competition', 'custom'] } as const;
const HOST = { type: 'string', enum: ['ppt365', 'wps', 'generic'] } as const;
const SD = { streamId: S, deckId: S } as const;
const SDS = { streamId: S, deckId: S, slideId: S } as const;
const R_S = ['streamId'] as const;
const R_SD = ['streamId', 'deckId'] as const;
const R_SDS = ['streamId', 'deckId', 'slideId'] as const;

const sch = (props: Readonly<Record<string, Readonly<Record<string, unknown>>>>, req?: readonly string[]): JsonSchemaObject =>
  ({ type: 'object', properties: props, ...(req?.length ? { required: req } : {}), additionalProperties: false });

export const AGENT_TOOL_SCHEMAS: readonly ToolSchemaDefinition[] = [
  { name: 'workspace_list', description: 'List workspace streams', inputSchema: sch({}) },
  { name: 'workspace_create', description: 'Create workspace stream', inputSchema: sch({ streamId: S, name: S, preset: PRE, defaultCanvas: O, activeTemplatePath: S, styleOverride: O }, ['streamId', 'name', 'preset']) },
  { name: 'workspace_get', description: 'Load workspace config & style', inputSchema: sch({ streamId: S }, R_S) },
  { name: 'deck_get', description: 'Load DeckIR JSON', inputSchema: sch(SD, R_SD) },
  { name: 'deck_save', description: 'Save DeckIR with snapshot', inputSchema: sch({ streamId: S, deck: O, summary: S }, ['streamId', 'deck']) },
  { name: 'slide_add', description: 'Insert slide with snapshot', inputSchema: sch({ ...SD, slide: O, index: N, summary: S }, [...R_SD, 'slide']) },
  { name: 'slide_delete', description: 'Delete slide (lock-guarded)', inputSchema: sch({ ...SDS, resolution: RES, summary: S }, R_SDS) },
  { name: 'slide_patch', description: 'Patch slide metadata/notes', inputSchema: sch({ ...SDS, patch: O, summary: S }, [...R_SDS, 'patch']) },
  { name: 'block_add', description: 'Add block with lock guard', inputSchema: sch({ ...SDS, block: O, parentBlockId: S, resolution: RES, summary: S }, [...R_SDS, 'block']) },
  { name: 'block_patch', description: 'Patch block with lock guard', inputSchema: sch({ ...SDS, blockId: S, patch: O, resolution: RES, summary: S }, [...R_SDS, 'blockId', 'patch']) },
  { name: 'block_lock', description: 'Toggle block hard lock', inputSchema: sch({ ...SDS, blockId: S, locked: B, resolution: RES, summary: S }, [...R_SDS, 'blockId', 'locked']) },
  { name: 'deck_lint', description: 'Run SFNT overflow/collision/CFF lint', inputSchema: sch({ ...SD, deck: O }) },
  { name: 'slide_render', description: 'Render slide HTML & bboxes', inputSchema: sch({ ...SDS, slideIndex: N, verifyOoxml: B }, R_SD) },
  { name: 'deck_build', description: 'Compile DeckIR to .pptx', inputSchema: sch({ ...SD, fileName: S, failOnLintError: B, verifyOoxml: B }, R_SD) },
  { name: 'snapshot_list', description: 'List deck snapshots', inputSchema: sch(SD, R_SD) },
  { name: 'snapshot_rollback', description: 'Rollback deck to snapshot', inputSchema: sch({ ...SD, snapshotId: S, recordRollbackSnapshot: B }, [...R_SD, 'snapshotId']) },
];

export const M3_AGENT_TOOL_SCHEMAS: readonly M3ToolSchemaDefinition[] = [
  { name: 'deck_preflight', description: 'Run 6-dim preflight, pacing & Morph check', inputSchema: sch({ ...SD, deck: O, budgetSeconds: N, targetHost: HOST, templatePath: S }) },
  { name: 'deck_export_slice', description: 'Export 2-3 slide Morph preview slice .pptx', inputSchema: sch({ ...SDS, windowSize: N, fileName: S, verifyOoxml: B }, R_SDS) },
  { name: 'exemplar_save', description: 'Save slide to stream exemplar library', inputSchema: sch({ ...SDS, slide: O, title: S, tags: AS }, R_S) },
  { name: 'exemplar_list', description: 'List saved exemplars in stream', inputSchema: sch({ streamId: S }, R_S) },
  { name: 'exemplar_apply', description: 'Insert exemplar with fresh IDs & snapshot', inputSchema: sch({ ...SD, exemplarId: S, insertIndex: N, summary: S }, [...R_SD, 'exemplarId']) },
];

export const getAgentToolSchemas = (): readonly ToolSchemaDefinition[] => AGENT_TOOL_SCHEMAS;
export const getM3AgentToolSchemas = (): readonly M3ToolSchemaDefinition[] => M3_AGENT_TOOL_SCHEMAS;
export const getAllAgentToolSchemas = (): readonly AnyToolSchemaDefinition[] => [...AGENT_TOOL_SCHEMAS, ...M3_AGENT_TOOL_SCHEMAS];

function optRes(v: unknown): LockResolution | undefined {
  if (v === undefined) return undefined;
  if (v === 'shrink_target' || v === 'unlock_temp' || v === 'cancel') return v;
  throw new Error(`Invalid resolution "${String(v)}"`);
}

function optHost(v: unknown): TargetHost | undefined {
  if (v === undefined) return undefined;
  if (v === 'ppt365' || v === 'wps' || v === 'generic') return v;
  throw new Error(`Invalid targetHost "${String(v)}"`);
}

const subDir = (root: string, streamId: string, ...sub: readonly string[]): string =>
  resolveSafeChildPath(resolveSafeChildPath(root, streamId), ...sub);

function resolveExportPptx(root: string, streamId: string, rawFile: string): string {
  const safe = rawFile.toLowerCase().endsWith('.pptx') ? rawFile : `${rawFile}.pptx`;
  assertSafeSegment(safe, 'fileName');
  const dir = subDir(root, streamId, 'exports');
  mkdirSync(dir, { recursive: true });
  return resolveSafeChildPath(dir, safe);
}

function listDecks(root: string, streamId: string): string[] {
  const dir = subDir(root, streamId, 'decks');
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort() : [];
}

function mutateDeck(
  ctx: AgentToolContext, tool: AgentToolName, streamId: string, deckId: string,
  op: DeckPatchOp, summary: string, resolution?: LockResolution,
): ToolCallResponse {
  const before = loadDeck(ctx.workspacesRoot, streamId, deckId);
  const res = resolution ? resolveAndApplyPatch(before, op, resolution) : applyPatch(before, op);
  if (!res.ok) {
    return {
      ok: false, tool,
      error: {
        code: res.conflict ? res.conflict.code : (res.diagnostics[0]?.code ?? 'PATCH_FAILED'),
        message: res.conflict ? res.conflict.message : (res.diagnostics.map((d) => d.message).join('; ') || 'Patch failed'),
        ...(res.conflict ? { conflict: res.conflict } : {}),
        diagnostics: res.diagnostics,
      },
    };
  }
  const deckPath = saveDeck(ctx.workspacesRoot, streamId, res.deck);
  const diff = diffDecks(before, res.deck);
  const snap = createSnapshot(ctx.workspacesRoot, streamId, res.deck, { previousDeck: before, summary, changedBlockIds: diff.changedBlockIds });
  return { ok: true, tool, data: { deck: res.deck, deckPath, snapshot: toSnapshotListItem(snap), diff } };
}

/** Executes one standardized agent tool call (16 M2 + 5 M3) and returns a structured ToolCallResponse. */
export async function executeAgentTool(ctx: AgentToolContext, request: ToolCallRequest): Promise<ToolCallResponse> {
  const tool = request.name;
  const a = isRec(request.arguments) ? request.arguments : {};
  const compiler = ctx.compiler ?? createCompiler();
  const root = ctx.workspacesRoot;
  const rs = (k: string): string => { if (!isStr(a[k])) throw new Error(`Missing or invalid string "${k}"`); return a[k].trim(); };
  const os = (k: string): string | undefined => (isStr(a[k]) ? a[k].trim() : undefined);
  const on = (k: string): number | undefined => (typeof a[k] === 'number' && Number.isFinite(a[k]) ? (a[k] as number) : undefined);
  const ob = (k: string): boolean | undefined => (typeof a[k] === 'boolean' ? (a[k] as boolean) : undefined);
  const ok = (data: unknown, isOk = true): ToolCallResponse => ({ ok: isOk, tool, data });

  try {
    switch (tool as AnyAgentToolName) {
      case 'workspace_list':
        return ok({ streams: listWorkspaceStreams(root).map((sid) => { const ws = loadWorkspaceStream(root, sid); return { streamId: sid, config: ws.config, styleProfile: ws.styleProfile, deckIds: listDecks(root, sid) }; }) });
      case 'workspace_create': {
        const tpl = os('activeTemplatePath');
        return ok({ workspace: initWorkspaceStream(root, {
          streamId: rs('streamId'), name: rs('name'), preset: rs('preset') as StreamPreset,
          ...(isRec(a['defaultCanvas']) ? { defaultCanvas: a['defaultCanvas'] as unknown as CanvasSize } : {}),
          ...(tpl ? { activeTemplatePath: tpl } : {}),
          ...(isRec(a['styleOverride']) ? { styleOverride: a['styleOverride'] as Partial<Omit<StyleProfile, 'schemaVersion' | 'preset'>> } : {}),
        }) });
      }
      case 'workspace_get': {
        const sid = rs('streamId');
        return ok({ workspace: loadWorkspaceStream(root, sid), deckIds: listDecks(root, sid) });
      }
      case 'deck_get':
        return ok({ deck: loadDeck(root, rs('streamId'), rs('deckId')) });
      case 'deck_save': {
        const sid = rs('streamId');
        assertSafeStreamId(sid);
        const valid = assertValidDeckIR(a['deck']);
        const p = resolveStreamAssetPath(root, sid, 'decks', `${valid.deckId}.json`);
        const prev = existsSync(p) ? loadDeck(root, sid, valid.deckId) : undefined;
        const deckPath = saveDeck(root, sid, valid);
        const snap = createSnapshot(root, sid, valid, { ...(prev ? { previousDeck: prev } : {}), summary: os('summary') ?? '保存 DeckIR' });
        return ok({ deck: valid, deckPath, snapshot: toSnapshotListItem(snap) });
      }
      case 'slide_add': {
        const slide = a['slide'] as SlideIR;
        const idx = on('index');
        return mutateDeck(ctx, 'slide_add', rs('streamId'), rs('deckId'), { op: 'slide_add', slide, ...(idx !== undefined ? { index: idx } : {}) }, os('summary') ?? `新增幻灯片 ${slide?.slideId ?? ''}`.trim());
      }
      case 'slide_delete': {
        const slideId = rs('slideId');
        return mutateDeck(ctx, 'slide_delete', rs('streamId'), rs('deckId'), { op: 'slide_delete', slideId }, os('summary') ?? `删除幻灯片 ${slideId}`, optRes(a['resolution']));
      }
      case 'slide_patch': {
        const slideId = rs('slideId');
        if (!isRec(a['patch'])) throw new Error('Missing or invalid object "patch"');
        return mutateDeck(ctx, 'slide_patch', rs('streamId'), rs('deckId'), { op: 'slide_patch', slideId, patch: a['patch'] as SlidePatchChanges }, os('summary') ?? `更新幻灯片 ${slideId}`);
      }
      case 'block_add': {
        const block = a['block'] as BlockIR;
        const parentBlockId = os('parentBlockId');
        return mutateDeck(ctx, 'block_add', rs('streamId'), rs('deckId'), { op: 'block_add', slideId: rs('slideId'), block, ...(parentBlockId ? { parentBlockId } : {}) }, os('summary') ?? `新增区块 ${block?.blockId ?? ''}`.trim(), optRes(a['resolution']));
      }
      case 'block_patch': {
        const blockId = rs('blockId');
        if (!isRec(a['patch'])) throw new Error('Missing or invalid object "patch"');
        return mutateDeck(ctx, 'block_patch', rs('streamId'), rs('deckId'), { op: 'block_patch', slideId: rs('slideId'), blockId, patch: a['patch'] as BlockPatchChanges }, os('summary') ?? `修改区块 ${blockId}`, optRes(a['resolution']));
      }
      case 'block_lock': {
        const blockId = rs('blockId');
        const locked = ob('locked');
        if (locked === undefined) throw new Error('Missing or invalid boolean "locked"');
        return mutateDeck(ctx, 'block_lock', rs('streamId'), rs('deckId'), { op: 'block_lock', slideId: rs('slideId'), blockId, locked }, os('summary') ?? `${locked ? '锁定' : '解锁'}区块 ${blockId}`, optRes(a['resolution']));
      }
      case 'deck_lint':
        return ok({ lint: compiler.lintDeck(a['deck'] !== undefined ? a['deck'] : loadDeck(root, rs('streamId'), rs('deckId'))) });
      case 'slide_render': {
        const sid = rs('streamId'), did = rs('deckId'), deck = loadDeck(root, sid, did), slideId = os('slideId');
        const target = slideId ? deck.slides.find((s) => s.slideId === slideId) : deck.slides[on('slideIndex') ?? 0];
        if (!target) throw new Error('Target slide not found');
        assertSafeSegment(target.slideId, 'slideId');
        const dir = subDir(root, sid, 'renders', did);
        mkdirSync(dir, { recursive: true });
        const outputPptxPath = resolveSafeChildPath(dir, `${target.slideId}.pptx`);
        const outputHtmlPath = resolveSafeChildPath(dir, `${target.slideId}.html`);
        const bboxJsonPath = resolveSafeChildPath(dir, `${target.slideId}.bbox.json`);
        const vo = ob('verifyOoxml');
        const out = await compiler.renderSlide(deck, { slideId: target.slideId, outputPptxPath, outputHtmlPath, ...(vo !== undefined ? { verifyOoxml: vo } : {}) });
        writeFileSync(bboxJsonPath, `${JSON.stringify(out.manifest.bboxes, null, 2)}\n`, 'utf8');
        return ok({ ...out, html: existsSync(out.manifest.htmlPath) ? readFileSync(out.manifest.htmlPath, 'utf8') : '', bboxJsonPath }, out.ok);
      }
      case 'deck_build': {
        const sid = rs('streamId'), did = rs('deckId'), deck = loadDeck(root, sid, did);
        const outputPptxPath = resolveExportPptx(root, sid, os('fileName') ?? `${did}.pptx`);
        const fl = ob('failOnLintError'), vo = ob('verifyOoxml');
        const out = await compiler.buildDeck(deck, { outputPptxPath, ...(fl !== undefined ? { failOnLintError: fl } : {}), ...(vo !== undefined ? { verifyOoxml: vo } : {}) });
        return ok({ deckId: out.deckId, pptxPath: out.build?.pptxPath ?? outputPptxPath, slideCount: out.build?.slideCount ?? deck.slides.length, lint: out.lint, ...(out.ooxmlCheck ? { ooxmlCheck: out.ooxmlCheck } : {}), ...(out.postProc ? { postProc: out.postProc } : {}) }, out.ok);
      }
      case 'snapshot_list':
        return ok({ snapshots: listSnapshots(root, rs('streamId'), rs('deckId')) });
      case 'snapshot_rollback': {
        const r = rollbackToSnapshot(root, rs('streamId'), rs('deckId'), rs('snapshotId'), { recordRollbackSnapshot: a['recordRollbackSnapshot'] === true });
        return ok({ deck: r.deck, deckPath: r.deckPath, snapshot: toSnapshotListItem(r.snapshot), diff: r.diff });
      }
      case 'deck_preflight': {
        const sid = os('streamId');
        const deck: DeckIR = a['deck'] !== undefined ? assertValidDeckIR(a['deck']) : loadDeck(root, rs('streamId'), rs('deckId'));
        const budgetSeconds = on('budgetSeconds'), targetHost = optHost(a['targetHost']);
        let templatePath = os('templatePath') ?? deck.templatePath;
        if (!templatePath && sid) { try { templatePath = loadWorkspaceStream(root, sid).config.activeTemplatePath; } catch { /* opt */ } }
        const templateManifest = templatePath && existsSync(templatePath) ? await compiler.inspectTemplate(templatePath) : undefined;
        return ok({ report: runPreflightCheck(deck, { ...(budgetSeconds !== undefined ? { budgetSeconds } : {}), ...(targetHost ? { targetHost } : {}), ...(templateManifest ? { templateManifest } : {}), ...(templatePath ? { templatePath } : {}) }) });
      }
      case 'deck_export_slice': {
        const sid = rs('streamId'), did = rs('deckId'), slideId = rs('slideId');
        assertSafeSegment(slideId, 'slideId');
        const outputPptxPath = resolveExportPptx(root, sid, os('fileName') ?? `${did}__slice_${slideId}.pptx`);
        const ws = on('windowSize'), vo = ob('verifyOoxml');
        const res = await compiler.buildSlice(loadDeck(root, sid, did), { slideId, outputPptxPath, ...(ws !== undefined ? { windowSize: Math.floor(ws) } : {}), ...(vo !== undefined ? { verifyOoxml: vo } : {}) });
        return ok(res, res.ok);
      }
      case 'exemplar_save': {
        const sid = rs('streamId'), title = os('title');
        const tags = Array.isArray(a['tags']) ? a['tags'].filter((t): t is string => typeof t === 'string') : undefined;
        let slide: SlideIR, sourceDeckId: string | undefined, sourceSlideId: string | undefined;
        if (isRec(a['slide'])) { slide = a['slide'] as unknown as SlideIR; }
        else {
          const did = rs('deckId'), slideId = rs('slideId');
          const found = loadDeck(root, sid, did).slides.find((s) => s.slideId === slideId);
          if (!found) throw new Error(`Slide "${slideId}" not found in deck "${did}"`);
          slide = found; sourceDeckId = did; sourceSlideId = slideId;
        }
        return ok({ exemplar: saveExemplar(root, sid, { slide, ...(title ? { title } : {}), ...(tags ? { tags } : {}), ...(sourceDeckId ? { sourceDeckId } : {}), ...(sourceSlideId ? { sourceSlideId } : {}) }) });
      }
      case 'exemplar_list':
        return ok({ exemplars: listExemplars(root, rs('streamId')) });
      case 'exemplar_apply': {
        const idx = on('insertIndex'), summary = os('summary');
        const applied = applyAndPersistExemplar(root, rs('streamId'), rs('exemplarId'), rs('deckId'), { ...(idx !== undefined ? { insertIndex: idx } : {}), ...(summary ? { summary } : {}) });
        return ok({ deck: applied.deck, deckPath: applied.deckPath, addedSlideId: applied.addedSlideId, snapshot: applied.snapshot, lint: compiler.lintDeck(applied.deck) });
      }
      default:
        return { ok: false, tool, error: { code: 'UNKNOWN_TOOL', message: `Unknown agent tool "${tool}"` } };
    }
  } catch (err) {
    const code = err instanceof WorkspacePathError ? err.code : 'TOOL_ERROR';
    return { ok: false, tool, error: { code, message: err instanceof Error ? err.message : String(err) } };
  }
}

export function createAgentToolRunner(ctx: AgentToolContext): {
  readonly listSchemas: () => readonly ToolSchemaDefinition[];
  readonly listAllSchemas: () => readonly AnyToolSchemaDefinition[];
  readonly call: (request: ToolCallRequest) => Promise<ToolCallResponse>;
} {
  return { listSchemas: getAgentToolSchemas, listAllSchemas: getAllAgentToolSchemas, call: (req) => executeAgentTool(ctx, req) };
}
