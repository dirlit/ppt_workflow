/**
 * HTTP route handlers for `/api/decks`, `/api/patch`, `/api/lint`, `/api/render`
 * (with in-memory previous-frame cache for Hold-to-Peek), `/api/build`,
 * `/api/snapshots` (list / diff / rollback), and `/api/ai/instruct` (BYOK).
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { BBoxEntry, DeckIR, DeckPatchOp, LockResolution } from '../types/ir.ts';
import type { ByokConfig, SlideRenderResult } from '../types/workflow.ts';
import { requestByokBlockPatch } from '../core/byok-client.ts';
import { assertValidDeckIR } from '../core/ir-schema.ts';
import { applyPatch, resolveAndApplyPatch } from '../core/patch-engine.ts';
import {
  createSnapshot,
  diffDecks,
  diffSnapshots,
  listSnapshots,
  rollbackToSnapshot,
  toSnapshotListItem,
} from '../core/snapshot-store.ts';
import {
  assertSafeSegment,
  assertSafeStreamId,
  loadDeck,
  loadWorkspaceStream,
  resolveSafeChildPath,
  resolveStreamAssetPath,
  saveDeck,
} from '../core/workspace-store.ts';
import { HttpRouteError, type RouteContext } from './routes-workspace.ts';

export interface RenderFrameEntry {
  readonly html: string;
  readonly bboxes: readonly BBoxEntry[];
  readonly deck: DeckIR;
  readonly renderedAt: string;
}

export type RenderFrameCache = Map<string, RenderFrameEntry>;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function reqField(body: Record<string, unknown>, key: string): string {
  const val = body[key];
  if (!isNonEmptyStr(val)) throw new HttpRouteError(400, 'MISSING_FIELD', `Field "${key}" is required`);
  return val.trim();
}

async function reqBodyObj(ctx: RouteContext, req: IncomingMessage, label: string): Promise<Record<string, unknown>> {
  const body = await ctx.readJsonBody(req);
  if (!isRecord(body)) throw new HttpRouteError(400, 'INVALID_BODY', `${label} body must be a JSON object`);
  return body;
}

function parseResolution(raw: unknown): LockResolution | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'shrink_target' || raw === 'unlock_temp' || raw === 'cancel') return raw;
  throw new HttpRouteError(400, 'INVALID_RESOLUTION', `Invalid lock resolution "${String(raw)}"`);
}

function listDecksInStream(workspacesRoot: string, streamId: string): string[] {
  assertSafeStreamId(streamId);
  const decksDir = resolveSafeChildPath(resolveSafeChildPath(workspacesRoot, streamId), 'decks');
  if (!existsSync(decksDir)) return [];
  return readdirSync(decksDir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
}

function executePatchFlow(
  ctx: RouteContext,
  streamId: string,
  deckId: string,
  ops: readonly DeckPatchOp[],
  summary: string,
  resolution?: LockResolution,
): { readonly status: number; readonly body: Record<string, unknown> } {
  const before = loadDeck(ctx.workspacesRoot, streamId, deckId);
  let current = before;
  for (const op of ops) {
    const step = resolution ? resolveAndApplyPatch(current, op, resolution) : applyPatch(current, op);
    if (!step.ok) {
      return step.conflict
        ? { status: 409, body: { ok: false, code: 'LOCK_VIOLATION', conflict: step.conflict, diagnostics: step.diagnostics, deck: before } }
        : { status: 400, body: { ok: false, code: 'PATCH_ERROR', diagnostics: step.diagnostics, deck: before } };
    }
    current = step.deck;
  }

  saveDeck(ctx.workspacesRoot, streamId, current);
  const diff = diffDecks(before, current);
  const snap = createSnapshot(ctx.workspacesRoot, streamId, current, {
    previousDeck: before,
    summary,
    changedBlockIds: diff.changedBlockIds,
  });
  return {
    status: 200,
    body: { ok: true, deck: current, snapshot: toSnapshotListItem(snap), diff, lint: ctx.compiler.lintDeck(current) },
  };
}

function sendRollbackResponse(
  ctx: RouteContext,
  res: ServerResponse,
  streamId: string,
  deckId: string,
  snapshotId: string,
  recordRollbackSnapshot: boolean,
): void {
  const rolled = rollbackToSnapshot(ctx.workspacesRoot, streamId, deckId, snapshotId, { recordRollbackSnapshot });
  ctx.sendJson(res, 200, {
    ok: true,
    deck: rolled.deck,
    snapshot: toSnapshotListItem(rolled.snapshot),
    diff: rolled.diff,
    lint: ctx.compiler.lintDeck(rolled.deck),
  });
}

/** Handles deck, patch, lint, render, build, snapshot, and AI instruct routes. */
export async function handleDeckRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: RouteContext,
  renderCache: RenderFrameCache,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments[0] !== 'api') return false;

  // /api/decks/:streamId[/ :deckId]
  if (segments[1] === 'decks') {
    const streamId = decodeURIComponent(segments[2] ?? '');
    assertSafeStreamId(streamId);
    if (segments.length === 3 && method === 'GET') {
      ctx.sendJson(res, 200, { ok: true, streamId, deckIds: listDecksInStream(ctx.workspacesRoot, streamId) });
      return true;
    }
    if (segments.length === 4) {
      const deckId = decodeURIComponent(segments[3] ?? '');
      assertSafeSegment(deckId, 'deckId');
      if (method === 'GET') {
        ctx.sendJson(res, 200, { ok: true, streamId, deckId, deck: loadDeck(ctx.workspacesRoot, streamId, deckId) });
        return true;
      }
      if (method === 'PUT' || method === 'POST') {
        const body = await reqBodyObj(ctx, req, 'Deck');
        const rawDeck = isRecord(body['deck']) ? body['deck'] : body;
        const validDeck = assertValidDeckIR({ ...rawDeck, deckId });
        const deckPath = resolveStreamAssetPath(ctx.workspacesRoot, streamId, 'decks', `${deckId}.json`);
        const previousDeck = existsSync(deckPath) ? loadDeck(ctx.workspacesRoot, streamId, deckId) : undefined;
        const savedPath = saveDeck(ctx.workspacesRoot, streamId, validDeck);
        const snap = createSnapshot(ctx.workspacesRoot, streamId, validDeck, {
          ...(previousDeck !== undefined ? { previousDeck } : {}),
          summary: isNonEmptyStr(body['summary']) ? body['summary'].trim() : '保存 DeckIR',
        });
        ctx.sendJson(res, 200, { ok: true, deck: validDeck, deckPath: savedPath, snapshot: toSnapshotListItem(snap), lint: ctx.compiler.lintDeck(validDeck) });
        return true;
      }
    }
    return false;
  }

  // POST /api/patch
  if (segments.length === 2 && segments[1] === 'patch' && method === 'POST') {
    const body = await reqBodyObj(ctx, req, 'Patch');
    const ops: DeckPatchOp[] = Array.isArray(body['ops'])
      ? (body['ops'] as DeckPatchOp[])
      : isRecord(body['op']) ? [body['op'] as unknown as DeckPatchOp] : [];
    if (ops.length === 0) throw new HttpRouteError(400, 'MISSING_OPS', 'Provide "op" or non-empty "ops" array');
    const summary = isNonEmptyStr(body['summary']) ? body['summary'].trim() : `应用 ${ops.length} 条补丁`;
    const result = executePatchFlow(ctx, reqField(body, 'streamId'), reqField(body, 'deckId'), ops, summary, parseResolution(body['resolution']));
    ctx.sendJson(res, result.status, result.body);
    return true;
  }

  // POST /api/lint
  if (segments.length === 2 && segments[1] === 'lint' && method === 'POST') {
    const body = await reqBodyObj(ctx, req, 'Lint');
    const target: unknown = body['deck'] !== undefined
      ? body['deck']
      : loadDeck(ctx.workspacesRoot, reqField(body, 'streamId'), reqField(body, 'deckId'));
    ctx.sendJson(res, 200, { ok: true, lint: ctx.compiler.lintDeck(target) });
    return true;
  }

  // POST /api/render
  if (segments.length === 2 && segments[1] === 'render' && method === 'POST') {
    const body = await reqBodyObj(ctx, req, 'Render');
    const streamId = reqField(body, 'streamId');
    const deckId = reqField(body, 'deckId');
    const deck = loadDeck(ctx.workspacesRoot, streamId, deckId);
    const slideId = isNonEmptyStr(body['slideId']) ? body['slideId'].trim() : undefined;
    const slideIndex = typeof body['slideIndex'] === 'number' ? body['slideIndex'] : undefined;
    const targetSlide = slideId ? deck.slides.find((s) => s.slideId === slideId) : deck.slides[slideIndex ?? 0];
    if (!targetSlide) throw new HttpRouteError(404, 'SLIDE_NOT_FOUND', 'Requested slide not found');
    assertSafeSegment(targetSlide.slideId, 'slideId');

    const renderDir = resolveSafeChildPath(resolveSafeChildPath(ctx.workspacesRoot, streamId), 'renders', deckId);
    mkdirSync(renderDir, { recursive: true });
    const outputPptxPath = resolveSafeChildPath(renderDir, `${targetSlide.slideId}.pptx`);
    const outputHtmlPath = resolveSafeChildPath(renderDir, `${targetSlide.slideId}.html`);
    const bboxJsonPath = resolveSafeChildPath(renderDir, `${targetSlide.slideId}.bbox.json`);

    const outcome = await ctx.compiler.renderSlide(deck, {
      slideId: targetSlide.slideId,
      outputPptxPath,
      outputHtmlPath,
      ...(typeof body['verifyOoxml'] === 'boolean' ? { verifyOoxml: body['verifyOoxml'] } : {}),
    });
    writeFileSync(bboxJsonPath, `${JSON.stringify(outcome.manifest.bboxes, null, 2)}\n`, 'utf8');
    const html = existsSync(outcome.manifest.htmlPath) ? readFileSync(outcome.manifest.htmlPath, 'utf8') : '';

    const cacheKey = `${streamId}/${deckId}/${targetSlide.slideId}`;
    const prev = renderCache.get(cacheKey);
    const changedBlockIds = prev
      ? diffDecks(prev.deck, deck).changes.filter((c) => c.slideId === targetSlide.slideId).map((c) => c.blockId)
      : undefined;
    const renderedAt = new Date().toISOString();
    renderCache.set(cacheKey, { html, bboxes: outcome.manifest.bboxes, deck, renderedAt });

    const payload: SlideRenderResult = {
      ok: outcome.ok,
      deckId: outcome.manifest.deckId,
      slideId: outcome.manifest.slideId,
      slideIndex: outcome.manifest.slideIndex,
      canvas: outcome.manifest.canvas,
      html,
      bboxes: outcome.manifest.bboxes,
      lint: outcome.lint,
      elapsedMs: outcome.manifest.elapsedMs,
      ...(prev !== undefined ? { previousHtml: prev.html, previousBboxes: prev.bboxes } : {}),
      ...(changedBlockIds !== undefined ? { changedBlockIds } : {}),
      renderedAt,
    };
    ctx.sendJson(res, 200, payload);
    return true;
  }

  // POST /api/build
  if (segments.length === 2 && segments[1] === 'build' && method === 'POST') {
    const body = await reqBodyObj(ctx, req, 'Build');
    const streamId = reqField(body, 'streamId');
    const deckId = reqField(body, 'deckId');
    const deck = loadDeck(ctx.workspacesRoot, streamId, deckId);
    const rawFile = isNonEmptyStr(body['fileName']) ? body['fileName'].trim() : `${deckId}.pptx`;
    const safeFile = rawFile.toLowerCase().endsWith('.pptx') ? rawFile : `${rawFile}.pptx`;
    assertSafeSegment(safeFile, 'fileName');
    const exportsDir = resolveSafeChildPath(resolveSafeChildPath(ctx.workspacesRoot, streamId), 'exports');
    mkdirSync(exportsDir, { recursive: true });
    const outputPptxPath = resolveSafeChildPath(exportsDir, safeFile);

    const outcome = await ctx.compiler.buildDeck(deck, {
      outputPptxPath,
      ...(typeof body['failOnLintError'] === 'boolean' ? { failOnLintError: body['failOnLintError'] } : {}),
      ...(typeof body['verifyOoxml'] === 'boolean' ? { verifyOoxml: body['verifyOoxml'] } : {}),
    });
    ctx.sendJson(res, 200, {
      ok: outcome.ok,
      deckId: outcome.deckId,
      pptxPath: outcome.build?.pptxPath ?? outputPptxPath,
      slideCount: outcome.build?.slideCount ?? deck.slides.length,
      lint: outcome.lint,
      ...(outcome.ooxmlCheck !== undefined ? { ooxmlCheck: outcome.ooxmlCheck } : {}),
    });
    return true;
  }

  // /api/snapshots/*
  if (segments[1] === 'snapshots') {
    if (segments.length === 3 && segments[2] === 'rollback' && method === 'POST') {
      const body = await reqBodyObj(ctx, req, 'Rollback');
      sendRollbackResponse(ctx, res, reqField(body, 'streamId'), reqField(body, 'deckId'), reqField(body, 'snapshotId'), body['recordRollbackSnapshot'] === true);
      return true;
    }
    if (segments.length >= 4) {
      const streamId = decodeURIComponent(segments[2] ?? '');
      const deckId = decodeURIComponent(segments[3] ?? '');
      assertSafeStreamId(streamId);
      assertSafeSegment(deckId, 'deckId');
      if (segments.length === 4 && method === 'GET') {
        ctx.sendJson(res, 200, { ok: true, streamId, deckId, snapshots: listSnapshots(ctx.workspacesRoot, streamId, deckId) });
        return true;
      }
      if (segments.length === 5 && segments[4] === 'diff' && method === 'GET') {
        const fromId = url.searchParams.get('from')?.trim() ?? '';
        const toId = url.searchParams.get('to')?.trim() || undefined;
        if (!fromId) throw new HttpRouteError(400, 'MISSING_FROM', 'Query parameter "from" is required');
        ctx.sendJson(res, 200, { ok: true, diff: diffSnapshots(ctx.workspacesRoot, streamId, deckId, fromId, toId) });
        return true;
      }
      if (segments.length === 5 && segments[4] === 'rollback' && method === 'POST') {
        const body = await reqBodyObj(ctx, req, 'Rollback');
        sendRollbackResponse(ctx, res, streamId, deckId, reqField(body, 'snapshotId'), body['recordRollbackSnapshot'] === true);
        return true;
      }
    }
    return false;
  }

  // POST /api/ai/instruct
  if (segments.length === 3 && segments[1] === 'ai' && segments[2] === 'instruct' && method === 'POST') {
    const body = await reqBodyObj(ctx, req, 'AI instruct');
    const streamId = reqField(body, 'streamId');
    const deckId = reqField(body, 'deckId');
    const slideId = reqField(body, 'slideId');
    const instruction = reqField(body, 'instruction');
    if (!isRecord(body['config'])) throw new HttpRouteError(400, 'INVALID_CONFIG', 'BYOK config object is required');

    const deck = loadDeck(ctx.workspacesRoot, streamId, deckId);
    const ws = loadWorkspaceStream(ctx.workspacesRoot, streamId);
    const selectedBlockIds = Array.isArray(body['selectedBlockIds'])
      ? body['selectedBlockIds'].filter((id): id is string => typeof id === 'string')
      : undefined;

    const aiRes = await requestByokBlockPatch(
      {
        deck,
        slideId,
        instruction,
        ...(selectedBlockIds !== undefined ? { selectedBlockIds } : {}),
        styleProfile: ws.styleProfile,
        config: body['config'] as unknown as ByokConfig,
      },
      ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {},
    );
    if (!aiRes.ok) {
      ctx.sendJson(res, aiRes.error?.code === 'INVALID_CONFIG' ? 400 : 502, aiRes);
      return true;
    }
    if (body['autoApply'] === true && aiRes.ops.length > 0) {
      const patchRes = executePatchFlow(ctx, streamId, deckId, aiRes.ops, `AI: ${aiRes.summary}`);
      ctx.sendJson(res, patchRes.status, { ...aiRes, applied: patchRes.status === 200, ...patchRes.body });
      return true;
    }
    ctx.sendJson(res, 200, { ...aiRes, applied: false });
    return true;
  }

  return false;
}
