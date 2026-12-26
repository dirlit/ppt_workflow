/**
 * M3 HTTP route handlers:
 * - POST /api/preflight
 * - POST /api/export-slice
 * - GET  /api/morph-links/:streamId/:deckId
 * - GET/POST /api/workspaces/:streamId/exemplars
 * - DELETE   /api/workspaces/:streamId/exemplars/:exemplarId
 * - POST     /api/workspaces/:streamId/exemplars/:exemplarId/apply
 */

import { existsSync, mkdirSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DeckIR, SlideIR, TargetHost, TemplateManifest } from '../types/ir.ts';
import {
  applyAndPersistExemplar, deleteExemplar, listExemplars, saveExemplar,
} from '../core/exemplar-store.ts';
import { assertValidDeckIR } from '../core/ir-schema.ts';
import { analyzeMorphLinks, runPreflightCheck } from '../core/preflight-rules.ts';
import {
  assertSafeSegment, assertSafeStreamId, loadDeck, loadWorkspaceStream, resolveSafeChildPath,
} from '../core/workspace-store.ts';
import { HttpRouteError, type RouteContext } from './routes-workspace.ts';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function decodeParam(raw: string | undefined, label: string): string {
  try { return decodeURIComponent(raw ?? ''); }
  catch { throw new HttpRouteError(400, 'INVALID_PATH_ENCODING', `Invalid URI encoding for ${label}`); }
}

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

function parseTargetHost(raw: unknown): TargetHost | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (raw === 'ppt365' || raw === 'wps' || raw === 'generic') return raw;
  throw new HttpRouteError(400, 'INVALID_TARGET_HOST', `Invalid targetHost "${String(raw)}"`);
}

function parsePosNum(raw: unknown, field: string): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw new HttpRouteError(400, 'INVALID_NUMBER', `Field "${field}" must be a positive number`);
  }
  return raw;
}

function parseTags(raw: unknown): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.every((t) => typeof t === 'string')) {
    throw new HttpRouteError(400, 'INVALID_TAGS', 'Field "tags" must be a string array');
  }
  return raw;
}

async function handlePreflightRoute(req: IncomingMessage, res: ServerResponse, ctx: RouteContext): Promise<void> {
  const body = await reqBodyObj(ctx, req, 'Preflight');
  const streamId = isNonEmptyStr(body['streamId']) ? body['streamId'].trim() : undefined;
  const deckId = isNonEmptyStr(body['deckId']) ? body['deckId'].trim() : undefined;
  const budgetSeconds = parsePosNum(body['budgetSeconds'], 'budgetSeconds');
  const targetHost = parseTargetHost(body['targetHost']);

  let deck: DeckIR;
  if (body['deck'] !== undefined) deck = assertValidDeckIR(body['deck']);
  else if (streamId && deckId) deck = loadDeck(ctx.workspacesRoot, streamId, deckId);
  else throw new HttpRouteError(400, 'MISSING_DECK', 'Provide either "deck" or both "streamId" and "deckId"');

  let templateManifest = isRecord(body['templateManifest'])
    ? (body['templateManifest'] as unknown as TemplateManifest)
    : undefined;
  let templatePath = isNonEmptyStr(body['templatePath']) ? body['templatePath'].trim() : deck.templatePath;

  if (!templatePath && streamId) {
    try { templatePath = loadWorkspaceStream(ctx.workspacesRoot, streamId).config.activeTemplatePath; } catch { /* optional */ }
  }
  if (!templateManifest && templatePath && existsSync(templatePath)) {
    templateManifest = await ctx.compiler.inspectTemplate(templatePath);
  }

  const report = runPreflightCheck(deck, {
    ...(budgetSeconds !== undefined ? { budgetSeconds } : {}),
    ...(targetHost !== undefined ? { targetHost } : {}),
    ...(templateManifest !== undefined ? { templateManifest } : {}),
    ...(templatePath !== undefined ? { templatePath } : {}),
  });
  ctx.sendJson(res, 200, { ok: true, report });
}

async function handleExportSliceRoute(req: IncomingMessage, res: ServerResponse, ctx: RouteContext): Promise<void> {
  const body = await reqBodyObj(ctx, req, 'Export slice');
  const streamId = reqField(body, 'streamId');
  const deckId = reqField(body, 'deckId');
  const slideId = reqField(body, 'slideId');
  assertSafeStreamId(streamId);
  assertSafeSegment(deckId, 'deckId');
  assertSafeSegment(slideId, 'slideId');

  const deck = loadDeck(ctx.workspacesRoot, streamId, deckId);
  if (!deck.slides.some((s) => s.slideId === slideId)) {
    throw new HttpRouteError(404, 'SLIDE_NOT_FOUND', `Slide "${slideId}" not found in deck "${deckId}"`);
  }

  const windowSize = parsePosNum(body['windowSize'], 'windowSize');
  const rawFile = isNonEmptyStr(body['fileName']) ? body['fileName'].trim() : `${deckId}__slice_${slideId}.pptx`;
  const safeFile = rawFile.toLowerCase().endsWith('.pptx') ? rawFile : `${rawFile}.pptx`;
  assertSafeSegment(safeFile, 'fileName');

  const exportsDir = resolveSafeChildPath(resolveSafeChildPath(ctx.workspacesRoot, streamId), 'exports');
  mkdirSync(exportsDir, { recursive: true });
  const outputPptxPath = resolveSafeChildPath(exportsDir, safeFile);

  const result = await ctx.compiler.buildSlice(deck, {
    slideId,
    outputPptxPath,
    ...(windowSize !== undefined ? { windowSize: Math.floor(windowSize) } : {}),
    ...(typeof body['verifyOoxml'] === 'boolean' ? { verifyOoxml: body['verifyOoxml'] } : {}),
  });
  ctx.sendJson(res, 200, result);
}

async function handleExemplarRoutes(
  req: IncomingMessage, res: ServerResponse, segments: readonly string[], method: string, ctx: RouteContext,
): Promise<boolean> {
  const streamId = decodeParam(segments[2], 'streamId');
  assertSafeStreamId(streamId);

  if (segments.length === 4 && method === 'GET') {
    ctx.sendJson(res, 200, { ok: true, streamId, exemplars: listExemplars(ctx.workspacesRoot, streamId) });
    return true;
  }

  if (segments.length === 4 && method === 'POST') {
    const body = await reqBodyObj(ctx, req, 'Exemplar');
    const title = isNonEmptyStr(body['title']) ? body['title'].trim() : undefined;
    const tags = parseTags(body['tags']);
    let slide: SlideIR;
    let sourceDeckId: string | undefined;
    let sourceSlideId: string | undefined;

    if (isRecord(body['slide'])) {
      slide = body['slide'] as unknown as SlideIR;
      sourceDeckId = isNonEmptyStr(body['sourceDeckId']) ? body['sourceDeckId'].trim() : undefined;
      sourceSlideId = isNonEmptyStr(body['sourceSlideId']) ? body['sourceSlideId'].trim() : undefined;
    } else {
      const deckId = reqField(body, 'deckId');
      const slideId = reqField(body, 'slideId');
      const found = loadDeck(ctx.workspacesRoot, streamId, deckId).slides.find((s) => s.slideId === slideId);
      if (!found) throw new HttpRouteError(404, 'SLIDE_NOT_FOUND', `Slide "${slideId}" not found in deck "${deckId}"`);
      slide = found; sourceDeckId = deckId; sourceSlideId = slideId;
    }

    const exemplar = saveExemplar(ctx.workspacesRoot, streamId, {
      slide, ...(title ? { title } : {}), ...(tags ? { tags } : {}),
      ...(sourceDeckId ? { sourceDeckId } : {}), ...(sourceSlideId ? { sourceSlideId } : {}),
    });
    ctx.sendJson(res, 201, { ok: true, exemplar });
    return true;
  }

  if (segments.length === 5 && method === 'DELETE') {
    const exemplarId = decodeParam(segments[4], 'exemplarId');
    if (!deleteExemplar(ctx.workspacesRoot, streamId, exemplarId)) {
      throw new HttpRouteError(404, 'EXEMPLAR_NOT_FOUND', `Exemplar "${exemplarId}" not found`);
    }
    ctx.sendJson(res, 200, { ok: true, exemplarId, deleted: true });
    return true;
  }

  if (segments.length === 6 && segments[5] === 'apply' && method === 'POST') {
    const exemplarId = decodeParam(segments[4], 'exemplarId');
    const body = await reqBodyObj(ctx, req, 'Apply exemplar');
    const deckId = reqField(body, 'deckId');
    const rawIdx = body['insertIndex'];
    if (rawIdx !== undefined && (typeof rawIdx !== 'number' || !Number.isFinite(rawIdx))) {
      throw new HttpRouteError(400, 'INVALID_INSERT_INDEX', 'insertIndex must be a finite number');
    }
    const summary = isNonEmptyStr(body['summary']) ? body['summary'].trim() : undefined;
    const applied = applyAndPersistExemplar(ctx.workspacesRoot, streamId, exemplarId, deckId, {
      ...(typeof rawIdx === 'number' ? { insertIndex: rawIdx } : {}),
      ...(summary ? { summary } : {}),
    });
    ctx.sendJson(res, 200, {
      ok: true,
      deck: applied.deck,
      addedSlideId: applied.addedSlideId,
      snapshot: applied.snapshot,
      lint: ctx.compiler.lintDeck(applied.deck),
    });
    return true;
  }

  return false;
}

/** Handles all M3 HTTP API routes; returns `true` when matched and handled. */
export async function handleM3Routes(
  req: IncomingMessage, res: ServerResponse, url: URL, ctx: RouteContext,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments[0] !== 'api') return false;

  if (segments.length === 2 && segments[1] === 'preflight' && method === 'POST') {
    await handlePreflightRoute(req, res, ctx);
    return true;
  }
  if (segments.length === 2 && segments[1] === 'export-slice' && method === 'POST') {
    await handleExportSliceRoute(req, res, ctx);
    return true;
  }
  if (segments.length === 4 && segments[1] === 'morph-links' && method === 'GET') {
    const streamId = decodeParam(segments[2], 'streamId');
    const deckId = decodeParam(segments[3], 'deckId');
    assertSafeStreamId(streamId);
    assertSafeSegment(deckId, 'deckId');
    const targetHost = parseTargetHost(url.searchParams.get('targetHost') ?? undefined);
    const links = analyzeMorphLinks(loadDeck(ctx.workspacesRoot, streamId, deckId), targetHost);
    ctx.sendJson(res, 200, { ok: true, streamId, deckId, links });
    return true;
  }
  if (segments[1] === 'workspaces' && segments.length >= 4 && segments[3] === 'exemplars') {
    return handleExemplarRoutes(req, res, segments, method, ctx);
  }
  return false;
}
