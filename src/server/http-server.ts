/**
 * Lightweight local `node:http` Core Daemon strictly bound to `127.0.0.1`
 * with constant-time one-time Bearer Token auth, optional static UI hosting,
 * programmatic `startCoreDaemon()`, and standalone JSON startup line output for Electron.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DaemonHandle, DaemonOptions } from '../types/workflow.ts';
import { createCompiler } from '../core/compiler.ts';
import { WorkspacePathError } from '../core/workspace-store.ts';
import { handleWorkspaceRoutes, HttpRouteError, type RouteContext } from './routes-workspace.ts';
import { handleDeckRoutes, type RenderFrameCache } from './routes-deck.ts';
import { handleM3Routes } from './routes-m3.ts';

const LOOPBACK_HOST = '127.0.0.1' as const;
const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i;

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(payload.length),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function applyLoopbackCors(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (typeof origin === 'string' && LOOPBACK_ORIGIN_RE.test(origin)) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'Origin');
    res.setHeader('access-control-allow-headers', 'Authorization, Content-Type');
    res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  }
}

function verifyBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const presented = authHeader.slice(7).trim();
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJsonBody(req: IncomingMessage, maxBodyBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    total += buf.length;
    if (total > maxBodyBytes) {
      throw new HttpRouteError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${maxBodyBytes} bytes`);
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new HttpRouteError(400, 'INVALID_JSON', 'Request body is not valid JSON');
  }
}

function serveStaticFile(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  staticRoot: string,
): boolean {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return false;

  const trimmed = decoded.replace(/^\/+/, '');
  const relCandidate = trimmed === '' ? 'index.html' : trimmed;
  let target = resolve(staticRoot, relCandidate);
  const relCheck = relative(staticRoot, target);
  if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
    throw new HttpRouteError(403, 'FORBIDDEN_PATH', 'Path traversal rejected');
  }

  if (!existsSync(target) || statSync(target).isDirectory()) {
    const indexFallback = resolve(staticRoot, 'index.html');
    if (extname(relCandidate) === '' && existsSync(indexFallback)) {
      target = indexFallback;
    } else {
      return false;
    }
  }

  const bytes = readFileSync(target);
  const mime = MIME_TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream';
  res.writeHead(200, {
    'content-type': mime,
    'content-length': String(bytes.length),
  });
  res.end(method === 'HEAD' ? undefined : bytes);
  return true;
}

function mapErrorToHttp(err: unknown): { readonly status: number; readonly code: string; readonly message: string } {
  if (err instanceof HttpRouteError) {
    return { status: err.status, code: err.code, message: err.message };
  }
  if (err instanceof WorkspacePathError) {
    return { status: 400, code: err.code, message: err.message };
  }
  if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
    return { status: 404, code: 'NOT_FOUND', message: 'Requested resource not found' };
  }
  const msg = err instanceof Error ? err.message : 'Internal server error';
  if (msg.startsWith('Invalid DeckIR:') || msg.startsWith('Invalid StyleProfile:') || msg.startsWith('Invalid WorkspaceConfig:')) {
    return { status: 400, code: 'VALIDATION_ERROR', message: msg };
  }
  return { status: 500, code: 'INTERNAL_ERROR', message: msg };
}

/** Starts the local Core Daemon on `127.0.0.1` and resolves with connection info and `close()`. */
export async function startCoreDaemon(options: DaemonOptions): Promise<DaemonHandle> {
  if (options.host !== undefined && options.host !== LOOPBACK_HOST) {
    throw new Error(`Core Daemon must bind strictly to ${LOOPBACK_HOST}`);
  }
  if (options.token !== undefined && options.token.trim().length === 0) {
    throw new Error('Explicit daemon token must be non-empty');
  }

  const workspacesRoot = resolve(options.workspacesRoot);
  const token = options.token?.trim() || randomBytes(32).toString('hex');
  const port = options.port ?? 0;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const staticRoot = options.staticDir ? resolve(options.staticDir) : undefined;
  const compiler = options.compiler ?? createCompiler();
  const renderCache: RenderFrameCache = new Map();

  const routeCtx: RouteContext = {
    workspacesRoot,
    compiler,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    maxBodyBytes,
    sendJson,
    readJsonBody: (req) => readJsonBody(req, maxBodyBytes),
  };

  const server = createServer((req, res) => {
    void (async () => {
      applyLoopbackCors(req, res);
      if ((req.method ?? '').toUpperCase() === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url ?? '/', `http://${LOOPBACK_HOST}`);

      // Public health check (never leaks token)
      if (url.pathname === '/api/health' && (req.method ?? 'GET').toUpperCase() === 'GET') {
        sendJson(res, 200, { ok: true, status: 'healthy', pid: process.pid, version: '0.2.0' });
        return;
      }

      if (url.pathname.startsWith('/api/')) {
        if (!verifyBearerToken(req.headers.authorization, token)) {
          sendJson(res, 401, {
            ok: false,
            error: { code: 'UNAUTHORIZED', message: 'Missing or invalid Bearer token' },
          });
          return;
        }

        const handled =
          (await handleWorkspaceRoutes(req, res, url, routeCtx)) ||
          (await handleDeckRoutes(req, res, url, routeCtx, renderCache)) ||
          (await handleM3Routes(req, res, url, routeCtx));

        if (!handled) {
          sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `Route not found: ${url.pathname}` } });
        }
        return;
      }

      if (staticRoot && existsSync(staticRoot) && serveStaticFile(req, res, url.pathname, staticRoot)) {
        return;
      }

      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `Not found: ${url.pathname}` } });
    })().catch((err: unknown) => {
      const mapped = mapErrorToHttp(err);
      if (!res.headersSent) {
        sendJson(res, mapped.status, { ok: false, error: { code: mapped.code, message: mapped.message } });
      }
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, LOOPBACK_HOST, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to resolve bound daemon TCP address');
  }
  const boundPort = addr.port;
  const url = `http://${LOOPBACK_HOST}:${boundPort}`;

  const close = (): Promise<void> =>
    new Promise<void>((resolveClose, rejectClose) => {
      server.close((err) => (err ? rejectClose(err) : resolveClose()));
    });

  return { host: LOOPBACK_HOST, port: boundPort, url, token, workspacesRoot, close };
}

function parseDaemonCliArgs(argv: readonly string[]): DaemonOptions {
  let workspacesRoot = resolve(process.cwd(), 'workspaces');
  let port = 0;
  let staticDir: string | undefined;
  let token: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    const nextVal = (): string => {
      const eq = arg.indexOf('=');
      if (eq >= 0) return arg.slice(eq + 1);
      const val = argv[++i];
      if (!val) throw new Error(`Flag ${arg} requires a value`);
      return val;
    };

    if (arg === '--workspaces' || arg === '--workspaces-dir' || arg.startsWith('--workspaces=') || arg.startsWith('--workspaces-dir=')) {
      workspacesRoot = resolve(nextVal());
    } else if (arg === '--port' || arg.startsWith('--port=')) {
      port = Number(nextVal());
    } else if (arg === '--static-dir' || arg.startsWith('--static-dir=')) {
      staticDir = resolve(nextVal());
    } else if (arg === '--token' || arg.startsWith('--token=')) {
      token = nextVal();
    }
  }

  return {
    workspacesRoot,
    port,
    ...(staticDir !== undefined ? { staticDir } : {}),
    ...(token !== undefined ? { token } : {}),
  };
}

const isDirectEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectEntry) {
  const opts = parseDaemonCliArgs(process.argv.slice(2));
  startCoreDaemon(opts)
    .then((handle) => {
      process.stdout.write(
        `${JSON.stringify({
          url: handle.url,
          token: handle.token,
          port: handle.port,
          host: handle.host,
          pid: process.pid,
        })}\n`,
      );
      const shutdown = (): void => {
        void handle.close().finally(() => process.exit(0));
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Core Daemon startup failed: ${msg}\n`);
      process.exit(1);
    });
}
