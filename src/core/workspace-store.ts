/**
 * File-backed multi-stream workspace store (`workspaces/<stream>/`).
 * Initializes Carbon + AntD 4-card style presets and enforces strict anti-traversal path guards.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_CANVAS_16_9, IR_SCHEMA_VERSION } from '../types/ir.ts';
import type {
  CanvasSize,
  DeckIR,
  StreamPreset,
  StyleProfile,
  WorkspaceConfig,
} from '../types/ir.ts';
import {
  assertValidDeckIR,
  validateStyleProfile,
  validateWorkspaceConfig,
} from './ir-schema.ts';

export type WorkspaceBucket = 'templates' | 'references' | 'decks';

export interface InitStreamOptions {
  readonly streamId: string;
  readonly name: string;
  readonly preset: StreamPreset;
  readonly defaultCanvas?: CanvasSize;
  readonly activeTemplatePath?: string;
  readonly styleOverride?: Partial<Omit<StyleProfile, 'schemaVersion' | 'preset'>>;
}

export interface WorkspaceSnapshot {
  readonly rootDir: string;
  readonly config: WorkspaceConfig;
  readonly styleProfile: StyleProfile;
}

const STREAM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export class WorkspacePathError extends Error {
  readonly code: 'PATH_TRAVERSAL' | 'INVALID_ID';

  constructor(code: 'PATH_TRAVERSAL' | 'INVALID_ID', message: string) {
    super(message);
    this.name = 'WorkspacePathError';
    this.code = code;
  }
}

export function assertSafeStreamId(streamId: string): void {
  if (!STREAM_ID_RE.test(streamId)) {
    throw new WorkspacePathError(
      'INVALID_ID',
      `Invalid streamId "${streamId}": must match /^[a-z0-9][a-z0-9_-]{0,47}$/`,
    );
  }
}

export function assertSafeSegment(segment: string, label: string): void {
  if (
    segment.length === 0 ||
    segment.includes('\0') ||
    segment.includes('/') ||
    segment.includes('\\') ||
    segment.includes('..') ||
    segment.includes(':') ||
    !SAFE_SEGMENT_RE.test(segment)
  ) {
    throw new WorkspacePathError(
      'PATH_TRAVERSAL',
      `Unsafe ${label} "${segment}": path traversal or disallowed characters detected`,
    );
  }
}

/** Resolves path segments strictly beneath baseDir, rejecting traversal or absolute escapes. */
export function resolveSafeChildPath(baseDir: string, ...segments: readonly string[]): string {
  const resolvedBase = path.resolve(baseDir);
  for (const seg of segments) {
    assertSafeSegment(seg, 'path segment');
  }
  const target = path.resolve(resolvedBase, ...segments);
  const rel = path.relative(resolvedBase, target);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new WorkspacePathError(
      'PATH_TRAVERSAL',
      `Resolved path "${target}" escapes base directory "${resolvedBase}"`,
    );
  }
  return target;
}

/** Returns Carbon + AntD grounded 4-card default StyleProfile for a given stream preset. */
export function getDefaultStyleProfile(preset: StreamPreset): StyleProfile {
  if (preset === 'research') {
    return {
      schemaVersion: IR_SCHEMA_VERSION,
      preset: 'research',
      density: 'high',
      palette: {
        mode: 'light',
        canvasHex: '#FFFFFF',
        surfaceHex: '#F4F4F4',
        primaryAccentHex: '#0F62FE',
        textPrimaryHex: '#000000E0',
        textSecondaryHex: '#000000A6',
        borderHex: '#D9D9D9',
        minContrastRatio: 7.0,
      },
      typography: {
        fontFamily: 'Microsoft YaHei',
        monoFontFamily: 'Consolas',
        titlePt: 28,
        cardTitlePt: 18,
        bodyPt: 14,
        footnotePt: 11,
        lineHeight: 1.4,
        tabularNums: true,
      },
      layoutGrid: {
        columns: 16,
        baseUnitPx: 8,
        gutterPx: 32,
        marginPx: 48,
        enforceKeyLines: true,
      },
    };
  }
  if (preset === 'competition') {
    return {
      schemaVersion: IR_SCHEMA_VERSION,
      preset: 'competition',
      density: 'balanced',
      palette: {
        mode: 'light',
        canvasHex: '#FFFFFF',
        surfaceHex: '#F5F5F5',
        primaryAccentHex: '#1677FF',
        textPrimaryHex: '#000000E0',
        textSecondaryHex: '#000000A6',
        borderHex: '#D9D9D9',
        minContrastRatio: 4.5,
      },
      typography: {
        fontFamily: 'Microsoft YaHei',
        monoFontFamily: 'Consolas',
        titlePt: 32,
        cardTitlePt: 20,
        bodyPt: 15,
        footnotePt: 12,
        lineHeight: 1.4,
        tabularNums: true,
      },
      layoutGrid: {
        columns: 24,
        baseUnitPx: 8,
        gutterPx: 16,
        marginPx: 40,
        enforceKeyLines: true,
      },
    };
  }
  return {
    schemaVersion: IR_SCHEMA_VERSION,
    preset: 'custom',
    density: 'balanced',
    palette: {
      mode: 'light',
      canvasHex: '#FFFFFF',
      surfaceHex: '#F4F4F4',
      primaryAccentHex: '#1677FF',
      textPrimaryHex: '#000000E0',
      textSecondaryHex: '#000000A6',
      borderHex: '#D9D9D9',
      minContrastRatio: 4.5,
    },
    typography: {
      fontFamily: 'Microsoft YaHei',
      monoFontFamily: 'Consolas',
      titlePt: 28,
      cardTitlePt: 18,
      bodyPt: 14,
      footnotePt: 12,
      lineHeight: 1.4,
      tabularNums: true,
    },
    layoutGrid: {
      columns: 16,
      baseUnitPx: 8,
      gutterPx: 24,
      marginPx: 40,
      enforceKeyLines: true,
    },
  };
}

function writeJsonFile(filePath: string, data: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function readJsonFile(filePath: string): unknown {
  return JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
}

export function initWorkspaceStream(
  workspacesRoot: string,
  options: InitStreamOptions,
): WorkspaceSnapshot {
  assertSafeStreamId(options.streamId);
  const rootDir = resolveSafeChildPath(workspacesRoot, options.streamId);
  const now = new Date().toISOString();

  const config: WorkspaceConfig = {
    schemaVersion: IR_SCHEMA_VERSION,
    streamId: options.streamId,
    name: options.name,
    preset: options.preset,
    createdAt: now,
    updatedAt: now,
    defaultCanvas: options.defaultCanvas ?? DEFAULT_CANVAS_16_9,
    ...(options.activeTemplatePath !== undefined ? { activeTemplatePath: options.activeTemplatePath } : {}),
    directories: {
      templates: 'templates',
      references: 'references',
      decks: 'decks',
    },
  };

  const baseStyle = getDefaultStyleProfile(options.preset);
  const styleProfile: StyleProfile = {
    ...baseStyle,
    ...options.styleOverride,
    schemaVersion: IR_SCHEMA_VERSION,
    preset: options.preset,
  };

  const cfgCheck = validateWorkspaceConfig(config);
  if (!cfgCheck.ok) {
    throw new Error(`Invalid WorkspaceConfig: ${cfgCheck.errors.map((e) => e.message).join('; ')}`);
  }
  const styleCheck = validateStyleProfile(styleProfile);
  if (!styleCheck.ok) {
    throw new Error(`Invalid StyleProfile: ${styleCheck.errors.map((e) => e.message).join('; ')}`);
  }

  mkdirSync(rootDir, { recursive: true });
  mkdirSync(resolveSafeChildPath(rootDir, 'templates'), { recursive: true });
  mkdirSync(resolveSafeChildPath(rootDir, 'references'), { recursive: true });
  mkdirSync(resolveSafeChildPath(rootDir, 'decks'), { recursive: true });

  writeJsonFile(resolveSafeChildPath(rootDir, 'workspace.json'), config);
  writeJsonFile(resolveSafeChildPath(rootDir, 'style-profile.json'), styleProfile);

  return { rootDir, config, styleProfile };
}

export function loadWorkspaceStream(workspacesRoot: string, streamId: string): WorkspaceSnapshot {
  assertSafeStreamId(streamId);
  const rootDir = resolveSafeChildPath(workspacesRoot, streamId);
  const cfgPath = resolveSafeChildPath(rootDir, 'workspace.json');
  const stylePath = resolveSafeChildPath(rootDir, 'style-profile.json');

  const cfgRes = validateWorkspaceConfig(readJsonFile(cfgPath));
  if (!cfgRes.ok || !cfgRes.value) {
    throw new Error(`Corrupt workspace.json: ${cfgRes.errors.map((e) => e.message).join('; ')}`);
  }
  const styleRes = validateStyleProfile(readJsonFile(stylePath));
  if (!styleRes.ok || !styleRes.value) {
    throw new Error(`Corrupt style-profile.json: ${styleRes.errors.map((e) => e.message).join('; ')}`);
  }
  return { rootDir, config: cfgRes.value, styleProfile: styleRes.value };
}

export function listWorkspaceStreams(workspacesRoot: string): string[] {
  if (!existsSync(workspacesRoot)) {
    return [];
  }
  return readdirSync(workspacesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && STREAM_ID_RE.test(entry.name))
    .filter((entry) => existsSync(path.join(workspacesRoot, entry.name, 'workspace.json')))
    .map((entry) => entry.name)
    .sort();
}

export function saveStyleProfile(
  workspacesRoot: string,
  streamId: string,
  profile: StyleProfile,
): void {
  assertSafeStreamId(streamId);
  const check = validateStyleProfile(profile);
  if (!check.ok) {
    throw new Error(`Invalid StyleProfile: ${check.errors.map((e) => e.message).join('; ')}`);
  }
  const rootDir = resolveSafeChildPath(workspacesRoot, streamId);
  writeJsonFile(resolveSafeChildPath(rootDir, 'style-profile.json'), profile);
}

export function resolveStreamAssetPath(
  workspacesRoot: string,
  streamId: string,
  bucket: WorkspaceBucket,
  fileName: string,
): string {
  assertSafeStreamId(streamId);
  const rootDir = resolveSafeChildPath(workspacesRoot, streamId);
  return resolveSafeChildPath(rootDir, bucket, fileName);
}

export function saveDeck(workspacesRoot: string, streamId: string, deck: DeckIR): string {
  const validDeck = assertValidDeckIR(deck);
  const deckFile = resolveStreamAssetPath(workspacesRoot, streamId, 'decks', `${validDeck.deckId}.json`);
  writeJsonFile(deckFile, validDeck);
  return deckFile;
}

export function loadDeck(workspacesRoot: string, streamId: string, deckId: string): DeckIR {
  const deckFile = resolveStreamAssetPath(workspacesRoot, streamId, 'decks', `${deckId}.json`);
  return assertValidDeckIR(readJsonFile(deckFile));
}
