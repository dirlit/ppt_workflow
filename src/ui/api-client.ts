/**
 * Typed HTTP client for the local Core Daemon (`127.0.0.1`).
 * Attaches `Authorization: Bearer <token>` and works in both Electron preload & browser dev modes.
 */

import type {
  DeckIR, DeckPatchOp, DiagnosticItem, LintReport, LockConflict,
  LockResolution, OoxmlCheckResult, StreamPreset, StyleProfile, TemplateManifest, WorkspaceConfig,
} from '../types/ir.ts';
import type { ByokConfig, ByokError, SlideRenderResult, SnapshotDiff, SnapshotListItem } from '../types/workflow.ts';

export interface DesktopBridge {
  readonly getDaemonConnection: () => Promise<{ readonly url: string; readonly token: string }>;
  readonly pickFile: (options?: { readonly title?: string; readonly extensions?: readonly string[] }) => Promise<string | null>;
  readonly openExternalFile: (filePath: string) => Promise<{ readonly ok: boolean; readonly error?: string }>;
  readonly getPathForFile?: (file: File) => string;
}

declare global {
  interface Window { readonly pptwfDesktop?: DesktopBridge; }
}

export interface ApiConnection { readonly baseUrl: string; readonly token: string; }

export interface WorkspaceSummaryItem {
  readonly streamId: string;
  readonly config: WorkspaceConfig;
  readonly styleProfile: StyleProfile;
  readonly deckIds: readonly string[];
  readonly templates: readonly string[];
}

export interface PatchApiResponse {
  readonly ok: boolean;
  readonly code?: 'LOCK_VIOLATION' | 'PATCH_ERROR';
  readonly deck: DeckIR;
  readonly snapshot?: SnapshotListItem;
  readonly diff?: SnapshotDiff;
  readonly lint?: LintReport;
  readonly conflict?: LockConflict;
  readonly diagnostics?: readonly DiagnosticItem[];
}

export interface BuildApiResponse {
  readonly ok: boolean;
  readonly deckId: string;
  readonly pptxPath: string;
  readonly lint: LintReport;
  readonly ooxmlCheck?: OoxmlCheckResult;
  readonly slideCount: number;
}

export interface AiInstructApiResponse {
  readonly ok: boolean;
  readonly provider: ByokConfig['provider'];
  readonly model: string;
  readonly summary: string;
  readonly ops: readonly DeckPatchOp[];
  readonly applied?: boolean;
  readonly deck?: DeckIR;
  readonly snapshot?: SnapshotListItem;
  readonly diff?: SnapshotDiff;
  readonly lint?: LintReport;
  readonly conflict?: LockConflict;
  readonly error?: ByokError;
}

export function hasDesktopBridge(): boolean {
  return typeof window !== 'undefined' && typeof window.pptwfDesktop !== 'undefined';
}

export async function resolveApiConnection(): Promise<ApiConnection> {
  if (typeof window !== 'undefined' && window.pptwfDesktop) {
    const conn = await window.pptwfDesktop.getDaemonConnection();
    return { baseUrl: conn.url.replace(/\/+$/, ''), token: conn.token };
  }
  const params = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : new URLSearchParams();
  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:0';
  return { baseUrl: (params.get('api') ?? origin).replace(/\/+$/, ''), token: params.get('token') ?? '' };
}

export class DaemonApiClient {
  private readonly baseUrl: string;
  private readonly token: string;

  constructor(connection: ApiConnection) {
    this.baseUrl = connection.baseUrl.replace(/\/+$/, '');
    this.token = connection.token;
  }

  private async request<T>(method: string, path: string, body?: unknown, allowStatuses: readonly number[] = []): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = (await res.json()) as T & { readonly error?: { readonly message?: string } };
    if (!res.ok && !allowStatuses.includes(res.status)) {
      throw new Error(data?.error?.message ?? `HTTP ${res.status} on ${method} ${path}`);
    }
    return data;
  }

  listWorkspaces() {
    return this.request<{ readonly ok: true; readonly streams: readonly WorkspaceSummaryItem[] }>('GET', '/api/workspaces');
  }

  createWorkspace(input: { readonly streamId: string; readonly name: string; readonly preset: StreamPreset }) {
    return this.request<{
      readonly ok: true;
      readonly workspace: { readonly config: WorkspaceConfig; readonly styleProfile: StyleProfile };
      readonly deckIds: readonly string[];
    }>('POST', '/api/workspaces', input);
  }

  getWorkspace(streamId: string) {
    return this.request<{
      readonly ok: true;
      readonly workspace: { readonly config: WorkspaceConfig; readonly styleProfile: StyleProfile };
      readonly deckIds: readonly string[];
      readonly templates: readonly string[];
    }>('GET', `/api/workspaces/${encodeURIComponent(streamId)}`);
  }

  updateStyle(streamId: string, profile: StyleProfile) {
    return this.request<{ readonly ok: true; readonly styleProfile: StyleProfile }>(
      'PUT', `/api/workspaces/${encodeURIComponent(streamId)}/style`, profile,
    );
  }

  importTemplate(streamId: string, sourcePath: string) {
    return this.request<{
      readonly ok: true;
      readonly templatePath: string;
      readonly fileName: string;
      readonly config: WorkspaceConfig;
      readonly manifest: TemplateManifest;
    }>('POST', `/api/workspaces/${encodeURIComponent(streamId)}/template`, { sourcePath });
  }

  getDeck(streamId: string, deckId: string) {
    return this.request<{ readonly ok: true; readonly deck: DeckIR }>(
      'GET', `/api/decks/${encodeURIComponent(streamId)}/${encodeURIComponent(deckId)}`,
    );
  }

  saveDeck(streamId: string, deckId: string, deck: DeckIR, summary?: string) {
    return this.request<{ readonly ok: true; readonly deck: DeckIR; readonly snapshot: SnapshotListItem; readonly lint: LintReport }>(
      'PUT', `/api/decks/${encodeURIComponent(streamId)}/${encodeURIComponent(deckId)}`, { deck, summary },
    );
  }

  applyPatch(input: {
    readonly streamId: string;
    readonly deckId: string;
    readonly ops: readonly DeckPatchOp[];
    readonly resolution?: LockResolution;
    readonly summary?: string;
  }) {
    return this.request<PatchApiResponse>('POST', '/api/patch', input, [400, 409]);
  }

  renderSlide(input: { readonly streamId: string; readonly deckId: string; readonly slideId: string }) {
    return this.request<SlideRenderResult>('POST', '/api/render', input);
  }

  buildDeck(input: { readonly streamId: string; readonly deckId: string; readonly verifyOoxml?: boolean }) {
    return this.request<BuildApiResponse>('POST', '/api/build', input);
  }

  listSnapshots(streamId: string, deckId: string) {
    return this.request<{ readonly ok: true; readonly snapshots: readonly SnapshotListItem[] }>(
      'GET', `/api/snapshots/${encodeURIComponent(streamId)}/${encodeURIComponent(deckId)}`,
    );
  }

  rollbackSnapshot(streamId: string, deckId: string, snapshotId: string) {
    return this.request<{ readonly ok: true; readonly deck: DeckIR; readonly snapshot: SnapshotListItem; readonly diff: SnapshotDiff; readonly lint: LintReport }>(
      'POST', '/api/snapshots/rollback', { streamId, deckId, snapshotId },
    );
  }

  aiInstruct(input: {
    readonly streamId: string;
    readonly deckId: string;
    readonly slideId: string;
    readonly instruction: string;
    readonly selectedBlockIds?: readonly string[];
    readonly config: ByokConfig;
    readonly autoApply: boolean;
  }) {
    return this.request<AiInstructApiResponse>('POST', '/api/ai/instruct', input, [400, 409]);
  }
}
