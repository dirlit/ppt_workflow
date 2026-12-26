/**
 * HTTP route handlers for `/api/workspaces/*`:
 * stream creation, listing, detail inspection, 4-card style profile updates,
 * and `.pptx`/`.potx` template binding/upload with automatic `inspectTemplate`.
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  CanvasSize,
  LayoutGridProfile,
  PaletteProfile,
  StreamPreset,
  StyleProfile,
  TypographyProfile,
  WorkspaceConfig,
} from '../types/ir.ts';
import { IR_SCHEMA_VERSION } from '../types/ir.ts';
import type { CoreCompiler } from '../core/compiler.ts';
import type { FetchLike } from '../types/workflow.ts';
import {
  assertSafeSegment,
  assertSafeStreamId,
  initWorkspaceStream,
  listWorkspaceStreams,
  loadWorkspaceStream,
  resolveSafeChildPath,
  resolveStreamAssetPath,
  saveStyleProfile,
} from '../core/workspace-store.ts';
import { validateStyleProfile, validateWorkspaceConfig } from '../core/ir-schema.ts';

export class HttpRouteError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'HttpRouteError';
    this.status = status;
    this.code = code;
  }
}

export interface RouteContext {
  readonly workspacesRoot: string;
  readonly compiler: CoreCompiler;
  readonly fetchImpl?: FetchLike;
  readonly maxBodyBytes: number;
  sendJson(res: ServerResponse, status: number, body: unknown): void;
  readJsonBody(req: IncomingMessage): Promise<unknown>;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function listBucketFiles(workspacesRoot: string, streamId: string, bucket: 'decks' | 'templates', exts: readonly string[]): string[] {
  const rootDir = resolveSafeChildPath(workspacesRoot, streamId);
  const bucketDir = resolveSafeChildPath(rootDir, bucket);
  if (!existsSync(bucketDir)) return [];
  return readdirSync(bucketDir)
    .filter((name) => exts.some((ext) => name.toLowerCase().endsWith(ext)))
    .map((name) => (bucket === 'decks' ? name.slice(0, -5) : name))
    .sort();
}

function mergeStyleProfile(current: StyleProfile, raw: Record<string, unknown>): StyleProfile {
  const palettePatch = isRecord(raw['palette']) ? (raw['palette'] as Partial<PaletteProfile>) : undefined;
  const typoPatch = isRecord(raw['typography']) ? (raw['typography'] as Partial<TypographyProfile>) : undefined;
  const gridPatch = isRecord(raw['layoutGrid']) ? (raw['layoutGrid'] as Partial<LayoutGridProfile>) : undefined;

  const preset =
    raw['preset'] === 'research' || raw['preset'] === 'competition' || raw['preset'] === 'custom'
      ? (raw['preset'] as StreamPreset)
      : current.preset;
  const density =
    raw['density'] === 'high' || raw['density'] === 'balanced' || raw['density'] === 'spacious'
      ? raw['density']
      : current.density;

  return {
    schemaVersion: IR_SCHEMA_VERSION,
    preset,
    density,
    palette: { ...current.palette, ...(palettePatch ?? {}) },
    typography: { ...current.typography, ...(typoPatch ?? {}) },
    layoutGrid: { ...current.layoutGrid, ...(gridPatch ?? {}) },
  };
}

function persistUpdatedWorkspaceConfig(workspacesRoot: string, streamId: string, config: WorkspaceConfig): void {
  const check = validateWorkspaceConfig(config);
  if (!check.ok) {
    throw new HttpRouteError(400, 'INVALID_WORKSPACE_CONFIG', check.errors.map((e) => e.message).join('; '));
  }
  const rootDir = resolveSafeChildPath(workspacesRoot, streamId);
  const cfgPath = resolveSafeChildPath(rootDir, 'workspace.json');
  writeFileSync(cfgPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

function sanitizeTemplateFileName(rawName: string): string {
  const base = basename(rawName.trim()).replace(/[^A-Za-z0-9._-]/g, '_');
  const ext = extname(base).toLowerCase();
  if (ext !== '.pptx' && ext !== '.potx') {
    throw new HttpRouteError(400, 'INVALID_TEMPLATE_EXT', 'Template file must end with .pptx or .potx');
  }
  assertSafeSegment(base, 'template fileName');
  return base;
}

/** Handles `/api/workspaces` routes; returns true if matched and handled. */
export async function handleWorkspaceRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: RouteContext,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments[0] !== 'api' || segments[1] !== 'workspaces') {
    return false;
  }

  // GET /api/workspaces
  if (segments.length === 2 && method === 'GET') {
    const ids = listWorkspaceStreams(ctx.workspacesRoot);
    const streams = ids.map((streamId) => {
      const ws = loadWorkspaceStream(ctx.workspacesRoot, streamId);
      return {
        streamId,
        config: ws.config,
        styleProfile: ws.styleProfile,
        deckIds: listBucketFiles(ctx.workspacesRoot, streamId, 'decks', ['.json']),
        templates: listBucketFiles(ctx.workspacesRoot, streamId, 'templates', ['.pptx', '.potx']),
      };
    });
    ctx.sendJson(res, 200, { ok: true, streams });
    return true;
  }

  // POST /api/workspaces
  if (segments.length === 2 && method === 'POST') {
    const body = await ctx.readJsonBody(req);
    if (!isRecord(body)) {
      throw new HttpRouteError(400, 'INVALID_BODY', 'Request body must be a JSON object');
    }
    const streamId = body['streamId'];
    const name = body['name'];
    const preset = body['preset'];
    if (!isNonEmptyStr(streamId)) {
      throw new HttpRouteError(400, 'INVALID_STREAM_ID', 'streamId is required');
    }
    if (!isNonEmptyStr(name)) {
      throw new HttpRouteError(400, 'INVALID_NAME', 'name is required');
    }
    if (preset !== 'research' && preset !== 'competition' && preset !== 'custom') {
      throw new HttpRouteError(400, 'INVALID_PRESET', 'preset must be research, competition, or custom');
    }
    assertSafeStreamId(streamId);

    const workspace = initWorkspaceStream(ctx.workspacesRoot, {
      streamId,
      name: name.trim(),
      preset,
      ...(isRecord(body['defaultCanvas']) ? { defaultCanvas: body['defaultCanvas'] as unknown as CanvasSize } : {}),
      ...(isNonEmptyStr(body['activeTemplatePath']) ? { activeTemplatePath: body['activeTemplatePath'].trim() } : {}),
      ...(isRecord(body['styleOverride'])
        ? { styleOverride: body['styleOverride'] as Partial<Omit<StyleProfile, 'schemaVersion' | 'preset'>> }
        : {}),
    });

    ctx.sendJson(res, 201, { ok: true, workspace, deckIds: [] });
    return true;
  }

  const streamId = decodeURIComponent(segments[2] ?? '');
  assertSafeStreamId(streamId);

  // GET /api/workspaces/:streamId
  if (segments.length === 3 && method === 'GET') {
    const workspace = loadWorkspaceStream(ctx.workspacesRoot, streamId);
    ctx.sendJson(res, 200, {
      ok: true,
      workspace,
      deckIds: listBucketFiles(ctx.workspacesRoot, streamId, 'decks', ['.json']),
      templates: listBucketFiles(ctx.workspacesRoot, streamId, 'templates', ['.pptx', '.potx']),
    });
    return true;
  }

  // PUT|PATCH /api/workspaces/:streamId/style
  if (segments.length === 4 && segments[3] === 'style' && (method === 'PUT' || method === 'PATCH')) {
    const body = await ctx.readJsonBody(req);
    if (!isRecord(body)) {
      throw new HttpRouteError(400, 'INVALID_BODY', 'Style update payload must be an object');
    }
    const existing = loadWorkspaceStream(ctx.workspacesRoot, streamId);
    const merged = mergeStyleProfile(existing.styleProfile, body);
    const check = validateStyleProfile(merged);
    if (!check.ok || !check.value) {
      throw new HttpRouteError(400, 'INVALID_STYLE_PROFILE', check.errors.map((e) => e.message).join('; '));
    }
    saveStyleProfile(ctx.workspacesRoot, streamId, check.value);
    persistUpdatedWorkspaceConfig(ctx.workspacesRoot, streamId, {
      ...existing.config,
      updatedAt: new Date().toISOString(),
    });
    ctx.sendJson(res, 200, { ok: true, styleProfile: check.value });
    return true;
  }

  // POST /api/workspaces/:streamId/template
  if (segments.length === 4 && segments[3] === 'template' && method === 'POST') {
    const body = await ctx.readJsonBody(req);
    if (!isRecord(body)) {
      throw new HttpRouteError(400, 'INVALID_BODY', 'Template payload must be an object');
    }
    const existing = loadWorkspaceStream(ctx.workspacesRoot, streamId);
    const templatesDir = resolveSafeChildPath(existing.rootDir, 'templates');
    mkdirSync(templatesDir, { recursive: true });

    let safeFileName: string;
    let destPath: string;

    if (isNonEmptyStr(body['sourcePath'])) {
      const sourcePath = resolve(body['sourcePath'].trim());
      if (!existsSync(sourcePath)) {
        throw new HttpRouteError(404, 'TEMPLATE_NOT_FOUND', `Template file not found: ${sourcePath}`);
      }
      safeFileName = sanitizeTemplateFileName(
        isNonEmptyStr(body['fileName']) ? body['fileName'] : basename(sourcePath),
      );
      destPath = resolveStreamAssetPath(ctx.workspacesRoot, streamId, 'templates', safeFileName);
      if (resolve(sourcePath) !== resolve(destPath)) {
        copyFileSync(sourcePath, destPath);
      }
    } else if (isNonEmptyStr(body['fileName']) && isNonEmptyStr(body['contentBase64'])) {
      safeFileName = sanitizeTemplateFileName(body['fileName']);
      destPath = resolveStreamAssetPath(ctx.workspacesRoot, streamId, 'templates', safeFileName);
      const rawBuf = Buffer.from(body['contentBase64'], 'base64');
      if (rawBuf.length === 0) {
        throw new HttpRouteError(400, 'EMPTY_TEMPLATE', 'Uploaded template content is empty');
      }
      writeFileSync(destPath, rawBuf);
    } else {
      throw new HttpRouteError(
        400,
        'INVALID_TEMPLATE_PAYLOAD',
        'Provide either { sourcePath } or { fileName, contentBase64 }',
      );
    }

    const manifest = await ctx.compiler.inspectTemplate(destPath);
    const updatedConfig: WorkspaceConfig = {
      ...existing.config,
      activeTemplatePath: destPath,
      updatedAt: new Date().toISOString(),
    };
    persistUpdatedWorkspaceConfig(ctx.workspacesRoot, streamId, updatedConfig);

    ctx.sendJson(res, 200, {
      ok: true,
      templatePath: destPath,
      fileName: safeFileName,
      config: updatedConfig,
      manifest,
    });
    return true;
  }

  return false;
}
