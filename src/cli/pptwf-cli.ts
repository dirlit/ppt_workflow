/**
 * Dual-mode standalone CLI and minimal JSON-RPC 2.0 MCP stdio server (`--mcp-stdio`).
 * Invokes `src/core/agent-tools.ts` directly and emits machine-readable JSON on stdout.
 */

import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import type { Readable, Writable } from 'node:stream';
import type { AgentToolContext } from '../core/agent-tools.ts';
import { executeAgentTool, getAgentToolSchemas } from '../core/agent-tools.ts';

export interface CliIo {
  readonly stdin?: Readable;
  readonly stdout?: Writable;
  readonly stderr?: Writable;
}

export interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function coerceCliValue(raw: string): unknown {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  if ((raw.startsWith('{') && raw.endsWith('}')) || (raw.startsWith('[') && raw.endsWith(']'))) {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  return raw;
}

function parseCliArgs(argv: readonly string[]): {
  readonly workspacesRoot: string;
  readonly mcpStdio: boolean;
  readonly listTools: boolean;
  readonly help: boolean;
  readonly command?: string;
  readonly toolArgs: Record<string, unknown>;
} {
  let workspacesRoot = resolve(process.cwd(), 'workspaces');
  let mcpStdio = false;
  let listTools = false;
  let help = false;
  let command: string | undefined;
  let toolArgs: Record<string, unknown> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? '';
    if (token === '--mcp-stdio') {
      mcpStdio = true;
    } else if (token === '--list-tools') {
      listTools = true;
    } else if (token === '--help' || token === '-h') {
      help = true;
    } else if (token === '--workspaces' || token === '--workspaces-dir') {
      const next = argv[++i];
      if (!next) throw new Error(`${token} requires a directory path`);
      workspacesRoot = resolve(next);
    } else if (token.startsWith('--workspaces=') || token.startsWith('--workspaces-dir=')) {
      workspacesRoot = resolve(token.slice(token.indexOf('=') + 1));
    } else if (token === '--json') {
      const next = argv[++i];
      if (!next) throw new Error('--json requires a JSON object string');
      const parsed = JSON.parse(next) as unknown;
      if (!isRecord(parsed)) throw new Error('--json value must be a JSON object');
      toolArgs = { ...toolArgs, ...parsed };
    } else if (token.startsWith('--json=')) {
      const parsed = JSON.parse(token.slice(7)) as unknown;
      if (!isRecord(parsed)) throw new Error('--json value must be a JSON object');
      toolArgs = { ...toolArgs, ...parsed };
    } else if (!command && !token.startsWith('-')) {
      command = token;
    } else if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq > 2) {
        toolArgs[token.slice(2, eq)] = coerceCliValue(token.slice(eq + 1));
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          toolArgs[key] = coerceCliValue(next);
          i += 1;
        } else {
          toolArgs[key] = true;
        }
      }
    }
  }

  return { workspacesRoot, mcpStdio, listTools, help, ...(command !== undefined ? { command } : {}), toolArgs };
}

/** Handles one JSON-RPC 2.0 MCP message (`initialize`, `tools/list`, `tools/call`, `ping`). */
export async function handleMcpMessage(
  ctx: AgentToolContext,
  rawMessage: unknown,
): Promise<JsonRpcResponse | null> {
  if (!isRecord(rawMessage) || typeof rawMessage['method'] !== 'string') {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
    };
  }

  const method = rawMessage['method'];
  const hasId = 'id' in rawMessage && rawMessage['id'] !== undefined;
  const id = (hasId ? rawMessage['id'] : null) as string | number | null;
  const params = isRecord(rawMessage['params']) ? rawMessage['params'] : {};

  if (!hasId && method.startsWith('notifications/')) {
    return null;
  }

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'pptwf-mcp', version: '0.2.0' },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    const tools = getAgentToolSchemas().map((schema) => ({
      name: schema.name,
      description: schema.description,
      inputSchema: schema.inputSchema,
    }));
    return { jsonrpc: '2.0', id, result: { tools } };
  }

  if (method === 'tools/call') {
    const name = typeof params['name'] === 'string' ? params['name'] : '';
    const args = isRecord(params['arguments']) ? params['arguments'] : {};
    if (!name) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'tools/call requires params.name' },
      };
    }
    const outcome = await executeAgentTool(ctx, { name, arguments: args });
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(outcome) }],
        isError: !outcome.ok,
        structuredContent: outcome,
      },
    };
  }

  if (!hasId) return null;
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

/** Runs newline-delimited JSON-RPC 2.0 MCP server over stdio until input closes. */
export async function runMcpStdioServer(
  ctx: AgentToolContext,
  io: CliIo = {},
): Promise<number> {
  const input = io.stdin ?? process.stdin;
  const output = io.stdout ?? process.stdout;
  const rl = createInterface({ input, crlfDelay: Infinity });
  let queue = Promise.resolve();

  const writeResp = (resp: JsonRpcResponse): void => {
    output.write(`${JSON.stringify(resp)}\n`);
  };

  await new Promise<void>((done) => {
    rl.on('line', (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      queue = queue.then(async () => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line) as unknown;
        } catch {
          writeResp({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error: invalid JSON' },
          });
          return;
        }
        const resp = await handleMcpMessage(ctx, parsed);
        if (resp) writeResp(resp);
      });
    });

    rl.on('close', () => {
      void queue.finally(() => done());
    });
  });

  return 0;
}

/** Executes the CLI with explicit argv and streams for testability and standalone execution. */
export async function runCli(
  argv: readonly string[],
  io: CliIo = {},
  ctxOverride?: Partial<AgentToolContext>,
): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  try {
    const parsed = parseCliArgs(argv);
    const ctx: AgentToolContext = {
      workspacesRoot: ctxOverride?.workspacesRoot ?? parsed.workspacesRoot,
      ...(ctxOverride?.compiler !== undefined ? { compiler: ctxOverride.compiler } : {}),
    };

    if (parsed.mcpStdio) {
      return await runMcpStdioServer(ctx, io);
    }

    if (parsed.listTools) {
      stdout.write(`${JSON.stringify({ ok: true, tools: getAgentToolSchemas() }, null, 2)}\n`);
      return 0;
    }

    if (parsed.help || !parsed.command) {
      stdout.write(
        `${JSON.stringify({
          ok: true,
          usage: 'node src/cli/pptwf-cli.ts [--workspaces <dir>] <toolName> [--json <json> | --key value] | --list-tools | --mcp-stdio',
          tools: getAgentToolSchemas().map((t) => t.name),
        }, null, 2)}\n`,
      );
      return 0;
    }

    const res = await executeAgentTool(ctx, { name: parsed.command, arguments: parsed.toolArgs });
    stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return res.ok ? 0 : 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stdout.write(`${JSON.stringify({ ok: false, error: { code: 'CLI_ERROR', message } })}\n`);
    return 1;
  }
}

const isDirectEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectEntry) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
