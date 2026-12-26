/**
 * Typed HTTP client for the local Core Daemon (`127.0.0.1`).
 * Attaches `Authorization: Bearer <token>` and works in both Electron preload & browser dev modes.
 */

import { DEFAULT_CANVAS_16_9, IR_SCHEMA_VERSION } from '../types/ir.ts';
import type {
  DeckIR, DeckPatchOp, DiagnosticItem, LintReport, LockConflict,
  LockResolution, OoxmlCheckResult, SlideIR, StreamPreset, StyleProfile, TargetHost, TemplateManifest, WorkspaceConfig,
} from '../types/ir.ts';
import type { ExemplarSlide, MorphLinkReport, PreflightReport, SliceExportResult } from '../types/morph.ts';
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

export function createStarterDeck(sid: string, title: string): DeckIR {
  return {
    schemaVersion: IR_SCHEMA_VERSION, deckId: `${sid}-deck`, title, canvas: DEFAULT_CANVAS_16_9,
    slides: [{
      slideId: 'slide-1', title: '实验总览', backgroundHex: '#FFFFFF', speakerNotes: '概述实验设置与核心指标对比。',
      blocks: [
        { blockId: 'blk-title', kind: 'text', bbox: { x: 48, y: 32, w: 1184, h: 64 }, locked: false, text: { value: title, fontFamily: 'Microsoft YaHei', fontSizePt: 28, bold: true, colorHex: '#161616' } },
        { blockId: 'blk-chart', kind: 'chart', bbox: { x: 48, y: 120, w: 576, h: 420 }, locked: false, chart: { chartKind: 'bar', title: '消融准确率 (%)', categories: ['Base', '+Lint', '+Chart'], series: [{ name: 'Top-1', values: [78.4, 84.9, 91.2], colorHex: '#0F62FE' }], showLegend: true, morphMode: 'native_progressive' } },
        { blockId: 'blk-math', kind: 'math', bbox: { x: 656, y: 120, w: 576, h: 180 }, locked: false, math: { latex: '\\mathcal{L} = \\mathcal{L}_{task} + \\lambda \\sum_{i} \\max(0, o_i)', displayMode: true, fontSizePt: 20 } },
        { blockId: 'blk-summary', kind: 'text', bbox: { x: 656, y: 324, w: 576, h: 216 }, locked: false, text: { value: '1. 原生图表内置数据表。\n2. OMML 原生公式。\n3. 8px 栅格与 SFNT 预警。', fontFamily: 'Microsoft YaHei', fontSizePt: 15, colorHex: '#161616' } },
      ],
    }],
  };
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

  runPreflight(input: { readonly streamId?: string; readonly deckId?: string; readonly deck?: DeckIR; readonly budgetSeconds?: number; readonly targetHost?: TargetHost; readonly templatePath?: string; readonly templateManifest?: TemplateManifest }) {
    return this.request<{ readonly ok: true; readonly report: PreflightReport }>('POST', '/api/preflight', input);
  }

  exportSlice(input: { readonly streamId: string; readonly deckId: string; readonly slideId: string; readonly windowSize?: number; readonly fileName?: string; readonly verifyOoxml?: boolean }) {
    return this.request<SliceExportResult>('POST', '/api/export-slice', input);
  }

  getMorphLinks(streamId: string, deckId: string, targetHost?: TargetHost) {
    const qs = targetHost ? `?targetHost=${encodeURIComponent(targetHost)}` : '';
    return this.request<{ readonly ok: true; readonly streamId: string; readonly deckId: string; readonly links: MorphLinkReport }>(
      'GET', `/api/morph-links/${encodeURIComponent(streamId)}/${encodeURIComponent(deckId)}${qs}`,
    );
  }

  listExemplars(streamId: string) {
    return this.request<{ readonly ok: true; readonly streamId: string; readonly exemplars: readonly ExemplarSlide[] }>(
      'GET', `/api/workspaces/${encodeURIComponent(streamId)}/exemplars`,
    );
  }

  saveExemplar(
    streamId: string,
    input:
      | { readonly deckId: string; readonly slideId: string; readonly title?: string; readonly tags?: readonly string[] }
      | { readonly slide: SlideIR; readonly title?: string; readonly tags?: readonly string[]; readonly sourceDeckId?: string; readonly sourceSlideId?: string },
  ) {
    return this.request<{ readonly ok: true; readonly exemplar: ExemplarSlide }>(
      'POST', `/api/workspaces/${encodeURIComponent(streamId)}/exemplars`, input,
    );
  }

  deleteExemplar(streamId: string, exemplarId: string) {
    return this.request<{ readonly ok: true; readonly exemplarId: string; readonly deleted: true }>(
      'DELETE', `/api/workspaces/${encodeURIComponent(streamId)}/exemplars/${encodeURIComponent(exemplarId)}`,
    );
  }

  applyExemplar(streamId: string, exemplarId: string, input: { readonly deckId: string; readonly insertIndex?: number; readonly summary?: string }) {
    return this.request<{ readonly ok: true; readonly deck: DeckIR; readonly addedSlideId: string; readonly snapshot: SnapshotListItem; readonly lint: LintReport }>(
      'POST', `/api/workspaces/${encodeURIComponent(streamId)}/exemplars/${encodeURIComponent(exemplarId)}/apply`, input,
    );
  }
}
