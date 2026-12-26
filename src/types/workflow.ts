/**
 * M2 workflow, snapshot, BYOK AI, standardized agent tool, and Core Daemon contracts.
 * Keeps `src/types/ir.ts` focused on IR/Patch/Lint/Template while centralizing daemon & CLI types.
 */

import type {
  BBoxEntry,
  CanvasSize,
  DeckIR,
  DeckPatchOp,
  DiagnosticItem,
  LintReport,
  LockConflict,
  StyleProfile,
} from './ir.ts';
import type { CoreCompiler } from '../core/compiler.ts';

// --- Immutable Snapshots & Diffs ---

export interface SnapshotListItem {
  readonly snapshotId: string;
  readonly streamId: string;
  readonly deckId: string;
  readonly createdAt: string;
  readonly summary: string;
  readonly changedBlockIds: readonly string[];
  readonly parentSnapshotId?: string;
  readonly slideCount: number;
  readonly byteLength: number;
}

export interface SnapshotEntry extends SnapshotListItem {
  readonly deck: DeckIR;
}

export type BlockDiffStatus = 'added' | 'removed' | 'modified';

export interface SnapshotBlockChange {
  readonly slideId: string;
  readonly blockId: string;
  readonly status: BlockDiffStatus;
  readonly kind: string;
  readonly summary: string;
}

export interface SnapshotDiff {
  readonly deckId: string;
  readonly fromSnapshotId?: string;
  readonly toSnapshotId?: string;
  readonly addedBlockIds: readonly string[];
  readonly removedBlockIds: readonly string[];
  readonly modifiedBlockIds: readonly string[];
  readonly changedBlockIds: readonly string[];
  readonly addedSlideIds: readonly string[];
  readonly removedSlideIds: readonly string[];
  readonly changes: readonly SnapshotBlockChange[];
  readonly capsules: readonly string[];
  readonly summary: string;
}

// --- BYOK Multi-Provider AI Client ---

export type ByokProvider = 'openai' | 'gemini' | 'anthropic';

export interface ByokConfig {
  readonly provider: ByokProvider;
  readonly apiKey: string;
  readonly model: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly temperature?: number;
}

export type ByokErrorCode =
  | 'INVALID_CONFIG'
  | 'NETWORK_ERROR'
  | 'HTTP_ERROR'
  | 'TIMEOUT'
  | 'INVALID_RESPONSE'
  | 'PATCH_PARSE_ERROR'
  | 'PATCH_VALIDATION_ERROR';

export interface ByokError {
  readonly code: ByokErrorCode;
  readonly message: string;
  readonly provider?: ByokProvider;
  readonly status?: number;
  readonly details?: readonly string[];
}

export interface AiInstructInput {
  readonly deck: DeckIR;
  readonly slideId: string;
  readonly instruction: string;
  readonly selectedBlockIds?: readonly string[];
  readonly styleProfile?: StyleProfile;
  readonly config: ByokConfig;
}

export interface AiInstructResult {
  readonly ok: boolean;
  readonly provider: ByokProvider;
  readonly model: string;
  readonly summary: string;
  readonly ops: readonly DeckPatchOp[];
  readonly rawText?: string;
  readonly error?: ByokError;
}

// --- Standardized Agent Tools & MCP Schemas ---

export type AgentToolName =
  | 'workspace_list'
  | 'workspace_create'
  | 'workspace_get'
  | 'deck_get'
  | 'deck_save'
  | 'slide_add'
  | 'slide_delete'
  | 'slide_patch'
  | 'block_add'
  | 'block_patch'
  | 'block_lock'
  | 'deck_lint'
  | 'slide_render'
  | 'deck_build'
  | 'snapshot_list'
  | 'snapshot_rollback';

export interface JsonSchemaObject {
  readonly type: 'object';
  readonly properties: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
}

export interface ToolSchemaDefinition {
  readonly name: AgentToolName;
  readonly description: string;
  readonly inputSchema: JsonSchemaObject;
}

export interface ToolCallRequest {
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

export interface ToolCallError {
  readonly code: string;
  readonly message: string;
  readonly conflict?: LockConflict;
  readonly diagnostics?: readonly DiagnosticItem[];
}

export interface ToolCallResponse<T = unknown> {
  readonly ok: boolean;
  readonly tool: string;
  readonly data?: T;
  readonly error?: ToolCallError;
}

// --- Incremental Render & Hold-to-Peek ---

export interface SlideRenderResult {
  readonly ok: boolean;
  readonly deckId: string;
  readonly slideId: string;
  readonly slideIndex: number;
  readonly canvas: CanvasSize;
  readonly html: string;
  readonly bboxes: readonly BBoxEntry[];
  readonly lint: LintReport;
  readonly elapsedMs: number;
  readonly previousHtml?: string;
  readonly previousBboxes?: readonly BBoxEntry[];
  readonly changedBlockIds?: readonly string[];
  readonly renderedAt: string;
}

// --- Local HTTP Core Daemon ---

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface DaemonOptions {
  readonly workspacesRoot: string;
  readonly host?: '127.0.0.1';
  readonly port?: number;
  readonly token?: string;
  readonly staticDir?: string;
  readonly compiler?: CoreCompiler;
  readonly fetchImpl?: FetchLike;
  readonly maxBodyBytes?: number;
}

export interface DaemonHandle {
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly url: string;
  readonly token: string;
  readonly workspacesRoot: string;
  readonly close: () => Promise<void>;
}
