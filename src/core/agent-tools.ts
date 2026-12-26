/**
 * Standardized AI Tool primitives and JSON Schema registry shared by CLI, MCP stdio, and automation.
 * Every mutating primitive enforces hard lock guards and records an immutable snapshot automatically.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type {
  BlockIR,
  BlockPatchChanges,
  CanvasSize,
  DeckPatchOp,
  LockResolution,
  SlideIR,
  SlidePatchChanges,
  StreamPreset,
  StyleProfile,
} from '../types/ir.ts';
import type {
  AgentToolName,
  JsonSchemaObject,
  ToolCallRequest,
  ToolCallResponse,
  ToolSchemaDefinition,
} from '../types/workflow.ts';
import { createCompiler, type CoreCompiler } from './compiler.ts';
import { assertValidDeckIR } from './ir-schema.ts';
import { applyPatch, resolveAndApplyPatch } from './patch-engine.ts';
import {
  createSnapshot,
  diffDecks,
  listSnapshots,
  rollbackToSnapshot,
  toSnapshotListItem,
} from './snapshot-store.ts';
import {
  assertSafeSegment,
  assertSafeStreamId,
  initWorkspaceStream,
  listWorkspaceStreams,
  loadDeck,
  loadWorkspaceStream,
  resolveSafeChildPath,
  resolveStreamAssetPath,
  saveDeck,
  WorkspacePathError,
} from './workspace-store.ts';

export interface AgentToolContext {
  readonly workspacesRoot: string;
  readonly compiler?: CoreCompiler;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function objSchema(
  properties: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  required?: readonly string[],
): JsonSchemaObject {
  return { type: 'object', properties, ...(required?.length ? { required } : {}), additionalProperties: false };
}

const STR = { type: 'string' } as const;
const NUM = { type: 'number' } as const;
const BOOL = { type: 'boolean' } as const;
const OBJ = { type: 'object' } as const;
const RES = { type: 'string', enum: ['shrink_target', 'unlock_temp', 'cancel'] } as const;
const PRESET = { type: 'string', enum: ['research', 'competition', 'custom'] } as const;

export const AGENT_TOOL_SCHEMAS: readonly ToolSchemaDefinition[] = [
  { name: 'workspace_list', description: 'List all workspace streams', inputSchema: objSchema({}) },
  { name: 'workspace_create', description: 'Create a workspace stream with style preset', inputSchema: objSchema({ streamId: STR, name: STR, preset: PRESET, defaultCanvas: OBJ, activeTemplatePath: STR, styleOverride: OBJ }, ['streamId', 'name', 'preset']) },
  { name: 'workspace_get', description: 'Load workspace config, style profile, and deck IDs', inputSchema: objSchema({ streamId: STR }, ['streamId']) },
  { name: 'deck_get', description: 'Load a DeckIR JSON document', inputSchema: objSchema({ streamId: STR, deckId: STR }, ['streamId', 'deckId']) },
  { name: 'deck_save', description: 'Validate and save DeckIR with automatic snapshot', inputSchema: objSchema({ streamId: STR, deck: OBJ, summary: STR }, ['streamId', 'deck']) },
  { name: 'slide_add', description: 'Insert a slide with automatic snapshot', inputSchema: objSchema({ streamId: STR, deckId: STR, slide: OBJ, index: NUM, summary: STR }, ['streamId', 'deckId', 'slide']) },
  { name: 'slide_delete', description: 'Delete a slide (blocked if any block is locked)', inputSchema: objSchema({ streamId: STR, deckId: STR, slideId: STR, resolution: RES, summary: STR }, ['streamId', 'deckId', 'slideId']) },
  { name: 'slide_patch', description: 'Update slide title, backgroundHex, layoutName, or speakerNotes', inputSchema: objSchema({ streamId: STR, deckId: STR, slideId: STR, patch: OBJ, summary: STR }, ['streamId', 'deckId', 'slideId', 'patch']) },
  { name: 'block_add', description: 'Add a block to a slide or parent card with lock guard', inputSchema: objSchema({ streamId: STR, deckId: STR, slideId: STR, block: OBJ, parentBlockId: STR, resolution: RES, summary: STR }, ['streamId', 'deckId', 'slideId', 'block']) },
  { name: 'block_patch', description: 'Patch an existing block with lock guard & snapshot', inputSchema: objSchema({ streamId: STR, deckId: STR, slideId: STR, blockId: STR, patch: OBJ, resolution: RES, summary: STR }, ['streamId', 'deckId', 'slideId', 'blockId', 'patch']) },
  { name: 'block_lock', description: 'Toggle hard lock state on a block', inputSchema: objSchema({ streamId: STR, deckId: STR, slideId: STR, blockId: STR, locked: BOOL, resolution: RES, summary: STR }, ['streamId', 'deckId', 'slideId', 'blockId', 'locked']) },
  { name: 'deck_lint', description: 'Run deterministic SFNT overflow, collision, bounds, and CFF lint', inputSchema: objSchema({ streamId: STR, deckId: STR, deck: OBJ }) },
  { name: 'slide_render', description: 'Render one slide to HTML and normalized bboxes', inputSchema: objSchema({ streamId: STR, deckId: STR, slideId: STR, slideIndex: NUM, verifyOoxml: BOOL }, ['streamId', 'deckId']) },
  { name: 'deck_build', description: 'Compile a DeckIR into an editable .pptx file', inputSchema: objSchema({ streamId: STR, deckId: STR, fileName: STR, failOnLintError: BOOL, verifyOoxml: BOOL }, ['streamId', 'deckId']) },
  { name: 'snapshot_list', description: 'List immutable snapshots for a deck', inputSchema: objSchema({ streamId: STR, deckId: STR }, ['streamId', 'deckId']) },
  { name: 'snapshot_rollback', description: 'Restore a deck byte-for-byte to a snapshot', inputSchema: objSchema({ streamId: STR, deckId: STR, snapshotId: STR, recordRollbackSnapshot: BOOL }, ['streamId', 'deckId', 'snapshotId']) },
];

export function getAgentToolSchemas(): readonly ToolSchemaDefinition[] {
  return AGENT_TOOL_SCHEMAS;
}

function reqStr(args: Readonly<Record<string, unknown>>, key: string): string {
  const val = args[key];
  if (!isNonEmptyStr(val)) throw new Error(`Missing or invalid string argument "${key}"`);
  return val.trim();
}

function optStr(args: Readonly<Record<string, unknown>>, key: string): string | undefined {
  return isNonEmptyStr(args[key]) ? args[key].trim() : undefined;
}

function optResolution(args: Readonly<Record<string, unknown>>): LockResolution | undefined {
  const val = args['resolution'];
  if (val === undefined) return undefined;
  if (val === 'shrink_target' || val === 'unlock_temp' || val === 'cancel') return val;
  throw new Error(`Invalid resolution "${String(val)}"`);
}

function listDecksInStream(workspacesRoot: string, streamId: string): string[] {
  const dir = resolveSafeChildPath(resolveSafeChildPath(workspacesRoot, streamId), 'decks');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
}

function mutateDeck(
  ctx: AgentToolContext,
  tool: AgentToolName,
  streamId: string,
  deckId: string,
  op: DeckPatchOp,
  summary: string,
  resolution?: LockResolution,
): ToolCallResponse {
  const before = loadDeck(ctx.workspacesRoot, streamId, deckId);
  const res = resolution ? resolveAndApplyPatch(before, op, resolution) : applyPatch(before, op);
  if (!res.ok) {
    return {
      ok: false,
      tool,
      error: {
        code: res.conflict ? res.conflict.code : (res.diagnostics[0]?.code ?? 'PATCH_FAILED'),
        message: res.conflict ? res.conflict.message : (res.diagnostics.map((d) => d.message).join('; ') || 'Patch failed'),
        ...(res.conflict !== undefined ? { conflict: res.conflict } : {}),
        diagnostics: res.diagnostics,
      },
    };
  }
  const deckPath = saveDeck(ctx.workspacesRoot, streamId, res.deck);
  const diff = diffDecks(before, res.deck);
  const snap = createSnapshot(ctx.workspacesRoot, streamId, res.deck, {
    previousDeck: before,
    summary,
    changedBlockIds: diff.changedBlockIds,
  });
  return { ok: true, tool, data: { deck: res.deck, deckPath, snapshot: toSnapshotListItem(snap), diff } };
}

/** Executes one standardized agent tool call and always returns a structured ToolCallResponse. */
export async function executeAgentTool(
  ctx: AgentToolContext,
  request: ToolCallRequest,
): Promise<ToolCallResponse> {
  const tool = request.name;
  const args = isRecord(request.arguments) ? request.arguments : {};
  const compiler = ctx.compiler ?? createCompiler();

  try {
    switch (tool as AgentToolName) {
      case 'workspace_list': {
        const streams = listWorkspaceStreams(ctx.workspacesRoot).map((streamId) => {
          const ws = loadWorkspaceStream(ctx.workspacesRoot, streamId);
          return { streamId, config: ws.config, styleProfile: ws.styleProfile, deckIds: listDecksInStream(ctx.workspacesRoot, streamId) };
        });
        return { ok: true, tool, data: { streams } };
      }
      case 'workspace_create': {
        const workspace = initWorkspaceStream(ctx.workspacesRoot, {
          streamId: reqStr(args, 'streamId'),
          name: reqStr(args, 'name'),
          preset: reqStr(args, 'preset') as StreamPreset,
          ...(isRecord(args['defaultCanvas']) ? { defaultCanvas: args['defaultCanvas'] as unknown as CanvasSize } : {}),
          ...(optStr(args, 'activeTemplatePath') ? { activeTemplatePath: optStr(args, 'activeTemplatePath') } : {}),
          ...(isRecord(args['styleOverride']) ? { styleOverride: args['styleOverride'] as Partial<Omit<StyleProfile, 'schemaVersion' | 'preset'>> } : {}),
        });
        return { ok: true, tool, data: { workspace } };
      }
      case 'workspace_get': {
        const streamId = reqStr(args, 'streamId');
        return { ok: true, tool, data: { workspace: loadWorkspaceStream(ctx.workspacesRoot, streamId), deckIds: listDecksInStream(ctx.workspacesRoot, streamId) } };
      }
      case 'deck_get':
        return { ok: true, tool, data: { deck: loadDeck(ctx.workspacesRoot, reqStr(args, 'streamId'), reqStr(args, 'deckId')) } };
      case 'deck_save': {
        const streamId = reqStr(args, 'streamId');
        assertSafeStreamId(streamId);
        const validDeck = assertValidDeckIR(args['deck']);
        const deckPath = resolveStreamAssetPath(ctx.workspacesRoot, streamId, 'decks', `${validDeck.deckId}.json`);
        const previousDeck = existsSync(deckPath) ? loadDeck(ctx.workspacesRoot, streamId, validDeck.deckId) : undefined;
        const savedPath = saveDeck(ctx.workspacesRoot, streamId, validDeck);
        const snap = createSnapshot(ctx.workspacesRoot, streamId, validDeck, {
          ...(previousDeck !== undefined ? { previousDeck } : {}),
          summary: optStr(args, 'summary') ?? '保存 DeckIR',
        });
        return { ok: true, tool, data: { deck: validDeck, deckPath: savedPath, snapshot: toSnapshotListItem(snap) } };
      }
      case 'slide_add': {
        const slide = args['slide'] as SlideIR;
        const index = typeof args['index'] === 'number' ? args['index'] : undefined;
        return mutateDeck(ctx, 'slide_add', reqStr(args, 'streamId'), reqStr(args, 'deckId'), { op: 'slide_add', slide, ...(index !== undefined ? { index } : {}) }, optStr(args, 'summary') ?? `新增幻灯片 ${slide?.slideId ?? ''}`.trim());
      }
      case 'slide_delete': {
        const slideId = reqStr(args, 'slideId');
        return mutateDeck(ctx, 'slide_delete', reqStr(args, 'streamId'), reqStr(args, 'deckId'), { op: 'slide_delete', slideId }, optStr(args, 'summary') ?? `删除幻灯片 ${slideId}`, optResolution(args));
      }
      case 'slide_patch': {
        const slideId = reqStr(args, 'slideId');
        if (!isRecord(args['patch'])) throw new Error('Missing or invalid object argument "patch"');
        return mutateDeck(ctx, 'slide_patch', reqStr(args, 'streamId'), reqStr(args, 'deckId'), { op: 'slide_patch', slideId, patch: args['patch'] as SlidePatchChanges }, optStr(args, 'summary') ?? `更新幻灯片 ${slideId}`);
      }
      case 'block_add': {
        const block = args['block'] as BlockIR;
        const parentBlockId = optStr(args, 'parentBlockId');
        return mutateDeck(ctx, 'block_add', reqStr(args, 'streamId'), reqStr(args, 'deckId'), { op: 'block_add', slideId: reqStr(args, 'slideId'), block, ...(parentBlockId ? { parentBlockId } : {}) }, optStr(args, 'summary') ?? `新增区块 ${block?.blockId ?? ''}`.trim(), optResolution(args));
      }
      case 'block_patch': {
        const blockId = reqStr(args, 'blockId');
        if (!isRecord(args['patch'])) throw new Error('Missing or invalid object argument "patch"');
        return mutateDeck(ctx, 'block_patch', reqStr(args, 'streamId'), reqStr(args, 'deckId'), { op: 'block_patch', slideId: reqStr(args, 'slideId'), blockId, patch: args['patch'] as BlockPatchChanges }, optStr(args, 'summary') ?? `修改区块 ${blockId}`, optResolution(args));
      }
      case 'block_lock': {
        const blockId = reqStr(args, 'blockId');
        if (typeof args['locked'] !== 'boolean') throw new Error('Missing or invalid boolean argument "locked"');
        return mutateDeck(ctx, 'block_lock', reqStr(args, 'streamId'), reqStr(args, 'deckId'), { op: 'block_lock', slideId: reqStr(args, 'slideId'), blockId, locked: args['locked'] }, optStr(args, 'summary') ?? `${args['locked'] ? '锁定' : '解锁'}区块 ${blockId}`, optResolution(args));
      }
      case 'deck_lint': {
        const target: unknown = args['deck'] !== undefined ? args['deck'] : loadDeck(ctx.workspacesRoot, reqStr(args, 'streamId'), reqStr(args, 'deckId'));
        return { ok: true, tool, data: { lint: compiler.lintDeck(target) } };
      }
      case 'slide_render': {
        const streamId = reqStr(args, 'streamId');
        const deckId = reqStr(args, 'deckId');
        const deck = loadDeck(ctx.workspacesRoot, streamId, deckId);
        const slideId = optStr(args, 'slideId');
        const slideIndex = typeof args['slideIndex'] === 'number' ? args['slideIndex'] : undefined;
        const targetSlide = slideId ? deck.slides.find((s) => s.slideId === slideId) : deck.slides[slideIndex ?? 0];
        if (!targetSlide) throw new Error('Target slide not found');
        assertSafeSegment(targetSlide.slideId, 'slideId');

        const renderDir = resolveSafeChildPath(resolveSafeChildPath(ctx.workspacesRoot, streamId), 'renders', deckId);
        mkdirSync(renderDir, { recursive: true });
        const outputPptxPath = resolveSafeChildPath(renderDir, `${targetSlide.slideId}.pptx`);
        const outputHtmlPath = resolveSafeChildPath(renderDir, `${targetSlide.slideId}.html`);
        const bboxJsonPath = resolveSafeChildPath(renderDir, `${targetSlide.slideId}.bbox.json`);

        const outcome = await compiler.renderSlide(deck, {
          slideId: targetSlide.slideId,
          outputPptxPath,
          outputHtmlPath,
          ...(typeof args['verifyOoxml'] === 'boolean' ? { verifyOoxml: args['verifyOoxml'] } : {}),
        });
        writeFileSync(bboxJsonPath, `${JSON.stringify(outcome.manifest.bboxes, null, 2)}\n`, 'utf8');
        const html = existsSync(outcome.manifest.htmlPath) ? readFileSync(outcome.manifest.htmlPath, 'utf8') : '';
        return { ok: outcome.ok, tool, data: { ...outcome, html, bboxJsonPath } };
      }
      case 'deck_build': {
        const streamId = reqStr(args, 'streamId');
        const deckId = reqStr(args, 'deckId');
        const deck = loadDeck(ctx.workspacesRoot, streamId, deckId);
        const rawFile = optStr(args, 'fileName') ?? `${deckId}.pptx`;
        const safeFile = rawFile.toLowerCase().endsWith('.pptx') ? rawFile : `${rawFile}.pptx`;
        assertSafeSegment(safeFile, 'fileName');
        const exportsDir = resolveSafeChildPath(resolveSafeChildPath(ctx.workspacesRoot, streamId), 'exports');
        mkdirSync(exportsDir, { recursive: true });
        const outputPptxPath = resolveSafeChildPath(exportsDir, safeFile);

        const outcome = await compiler.buildDeck(deck, {
          outputPptxPath,
          ...(typeof args['failOnLintError'] === 'boolean' ? { failOnLintError: args['failOnLintError'] } : {}),
          ...(typeof args['verifyOoxml'] === 'boolean' ? { verifyOoxml: args['verifyOoxml'] } : {}),
        });
        return {
          ok: outcome.ok,
          tool,
          data: {
            deckId: outcome.deckId,
            pptxPath: outcome.build?.pptxPath ?? outputPptxPath,
            slideCount: outcome.build?.slideCount ?? deck.slides.length,
            lint: outcome.lint,
            ...(outcome.ooxmlCheck !== undefined ? { ooxmlCheck: outcome.ooxmlCheck } : {}),
          },
        };
      }
      case 'snapshot_list':
        return { ok: true, tool, data: { snapshots: listSnapshots(ctx.workspacesRoot, reqStr(args, 'streamId'), reqStr(args, 'deckId')) } };
      case 'snapshot_rollback': {
        const rolled = rollbackToSnapshot(ctx.workspacesRoot, reqStr(args, 'streamId'), reqStr(args, 'deckId'), reqStr(args, 'snapshotId'), {
          recordRollbackSnapshot: args['recordRollbackSnapshot'] === true,
        });
        return { ok: true, tool, data: { deck: rolled.deck, deckPath: rolled.deckPath, snapshot: toSnapshotListItem(rolled.snapshot), diff: rolled.diff } };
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
  readonly call: (request: ToolCallRequest) => Promise<ToolCallResponse>;
} {
  return { listSchemas: getAgentToolSchemas, call: (request) => executeAgentTool(ctx, request) };
}
