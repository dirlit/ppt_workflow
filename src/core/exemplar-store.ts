/**
 * File-backed Exemplar slide library stored under `workspaces/<stream>/exemplars/`.
 * Supports save, list, load, delete, collision-free ID rewriting, and transactional apply+snapshot.
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { DEFAULT_CANVAS_16_9, IR_SCHEMA_VERSION } from '../types/ir.ts';
import type { BlockIR, DeckIR, SlideIR } from '../types/ir.ts';
import type { ExemplarSlide } from '../types/morph.ts';
import type { SnapshotListItem } from '../types/workflow.ts';
import { assertValidDeckIR, flattenSlideBlocks } from './ir-schema.ts';
import { createSnapshot, diffDecks, toSnapshotListItem } from './snapshot-store.ts';
import { assertSafeSegment, assertSafeStreamId, loadDeck, resolveSafeChildPath, saveDeck } from './workspace-store.ts';

export interface SaveExemplarInput {
  readonly title?: string;
  readonly tags?: readonly string[];
  readonly slide: SlideIR;
  readonly sourceDeckId?: string;
  readonly sourceSlideId?: string;
  readonly exemplarId?: string;
}

export interface ApplyExemplarResult {
  readonly deck: DeckIR;
  readonly addedSlideId: string;
  readonly addedSlide: SlideIR;
  readonly blockIdMap: Readonly<Record<string, string>>;
}

export interface PersistedExemplarApplyResult extends ApplyExemplarResult {
  readonly deckPath: string;
  readonly snapshot: SnapshotListItem;
}

let exemplarCounter = 0;

function getExemplarsDir(workspacesRoot: string, streamId: string): string {
  assertSafeStreamId(streamId);
  return resolveSafeChildPath(resolveSafeChildPath(workspacesRoot, streamId), 'exemplars');
}

function generateExemplarId(now: Date): string {
  exemplarCounter = (exemplarCounter + 1) % 10000;
  const stamp = now.toISOString().replace(/[-:.]/g, '');
  return `ex_${stamp}_${String(exemplarCounter).padStart(4, '0')}_${randomBytes(3).toString('hex')}`;
}

function validateSingleSlide(slide: unknown): SlideIR {
  const valid = assertValidDeckIR({
    schemaVersion: IR_SCHEMA_VERSION,
    deckId: 'exemplar-validation-deck',
    title: 'Exemplar Validation',
    canvas: DEFAULT_CANVAS_16_9,
    slides: [slide],
  });
  return JSON.parse(JSON.stringify(valid.slides[0])) as SlideIR;
}

function normalizeTags(tags?: readonly string[]): readonly string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    if (typeof raw !== 'string') continue;
    const t = raw.trim();
    if (t && !seen.has(t)) { seen.add(t); out.push(t); }
  }
  return out;
}

/** Saves a validated exemplar slide under `workspaces/<stream>/exemplars/<exemplarId>.json`. */
export function saveExemplar(workspacesRoot: string, streamId: string, input: SaveExemplarInput): ExemplarSlide {
  const dir = getExemplarsDir(workspacesRoot, streamId);
  const validSlide = validateSingleSlide(input.slide);
  const now = new Date();
  const exemplarId = input.exemplarId !== undefined
    ? (assertSafeSegment(input.exemplarId, 'exemplarId'), input.exemplarId)
    : generateExemplarId(now);

  const entry: ExemplarSlide = {
    exemplarId,
    streamId,
    title: input.title?.trim() || validSlide.title?.trim() || validSlide.slideId,
    tags: normalizeTags(input.tags),
    createdAt: now.toISOString(),
    ...(input.sourceDeckId?.trim() ? { sourceDeckId: input.sourceDeckId.trim() } : {}),
    ...(input.sourceSlideId?.trim() ? { sourceSlideId: input.sourceSlideId.trim() } : {}),
    blockCount: flattenSlideBlocks(validSlide).length,
    slide: validSlide,
  };

  mkdirSync(dir, { recursive: true });
  writeFileSync(resolveSafeChildPath(dir, `${exemplarId}.json`), `${JSON.stringify(entry, null, 2)}\n`, 'utf8');
  return entry;
}

/** Loads and validates a persisted exemplar slide from `workspaces/<stream>/exemplars/`. */
export function loadExemplar(workspacesRoot: string, streamId: string, exemplarId: string): ExemplarSlide {
  assertSafeSegment(exemplarId, 'exemplarId');
  const filePath = resolveSafeChildPath(getExemplarsDir(workspacesRoot, streamId), `${exemplarId}.json`);
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<ExemplarSlide>;
  const validSlide = validateSingleSlide(parsed.slide);

  return {
    exemplarId: typeof parsed.exemplarId === 'string' ? parsed.exemplarId : exemplarId,
    streamId,
    title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : validSlide.slideId,
    tags: normalizeTags(parsed.tags),
    createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date(0).toISOString(),
    ...(typeof parsed.sourceDeckId === 'string' && parsed.sourceDeckId.trim() ? { sourceDeckId: parsed.sourceDeckId.trim() } : {}),
    ...(typeof parsed.sourceSlideId === 'string' && parsed.sourceSlideId.trim() ? { sourceSlideId: parsed.sourceSlideId.trim() } : {}),
    blockCount: flattenSlideBlocks(validSlide).length,
    slide: validSlide,
  };
}

/** Lists all exemplar slides in a stream sorted newest-first. */
export function listExemplars(workspacesRoot: string, streamId: string): ExemplarSlide[] {
  const dir = getExemplarsDir(workspacesRoot, streamId);
  if (!existsSync(dir)) return [];
  const items = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => loadExemplar(workspacesRoot, streamId, f.slice(0, -5)));
  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.exemplarId.localeCompare(a.exemplarId));
}

/** Deletes an exemplar slide JSON file; returns `false` if absent and throws on unsafe path segments. */
export function deleteExemplar(workspacesRoot: string, streamId: string, exemplarId: string): boolean {
  assertSafeSegment(exemplarId, 'exemplarId');
  const filePath = resolveSafeChildPath(getExemplarsDir(workspacesRoot, streamId), `${exemplarId}.json`);
  if (!existsSync(filePath)) return false;
  unlinkSync(filePath);
  return true;
}

function allocateFreshId(originalId: string, fallback: string, usedIds: Set<string>): string {
  const cleaned = originalId.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^[^A-Za-z0-9]+/, '');
  const stem = (cleaned || fallback).slice(0, 48);
  for (let n = 1; n < 100000; n += 1) {
    const candidate = `${stem}_ex${n}`;
    if (candidate !== originalId && !usedIds.has(candidate)) { usedIds.add(candidate); return candidate; }
  }
  const rand = `${stem}_${randomBytes(4).toString('hex')}`;
  usedIds.add(rand);
  return rand;
}

function cloneAndRewriteBlocks(
  blocks: readonly BlockIR[],
  usedBlockIds: Set<string>,
  blockIdMap: Record<string, string>,
): readonly BlockIR[] {
  return blocks.map((blk) => {
    const cloned = JSON.parse(JSON.stringify(blk)) as BlockIR;
    const newId = allocateFreshId(cloned.blockId, 'blk', usedBlockIds);
    blockIdMap[cloned.blockId] = newId;
    return cloned.children?.length
      ? { ...cloned, blockId: newId, children: cloneAndRewriteBlocks(cloned.children, usedBlockIds, blockIdMap) }
      : { ...cloned, blockId: newId };
  });
}

/**
 * Inserts an exemplar slide into a DeckIR while rewriting `slideId` and every nested `blockId`
 * to fresh, collision-free safe identifiers that preserve layout, styles, and block hierarchy.
 */
export function applyExemplarToDeck(deck: DeckIR, exemplar: ExemplarSlide, insertIndex?: number): ApplyExemplarResult {
  const validDeck = assertValidDeckIR(deck);
  const srcSlide = validateSingleSlide(exemplar.slide);

  const usedSlideIds = new Set<string>(validDeck.slides.map((s) => s.slideId));
  const usedBlockIds = new Set<string>();
  for (const s of validDeck.slides) {
    for (const blk of flattenSlideBlocks(s)) usedBlockIds.add(blk.blockId);
  }

  const addedSlideId = allocateFreshId(srcSlide.slideId, 'slide', usedSlideIds);
  const blockIdMap: Record<string, string> = {};
  const addedSlide: SlideIR = {
    ...(JSON.parse(JSON.stringify(srcSlide)) as SlideIR),
    slideId: addedSlideId,
    blocks: cloneAndRewriteBlocks(srcSlide.blocks, usedBlockIds, blockIdMap),
  };

  const idx = insertIndex === undefined || !Number.isFinite(insertIndex)
    ? validDeck.slides.length
    : Math.max(0, Math.min(Math.trunc(insertIndex), validDeck.slides.length));
  const nextDeck = assertValidDeckIR({
    ...validDeck,
    slides: [...validDeck.slides.slice(0, idx), addedSlide, ...validDeck.slides.slice(idx)],
  });
  return { deck: nextDeck, addedSlideId, addedSlide, blockIdMap };
}

/** Shared helper that loads an exemplar + deck, applies it with fresh IDs, persists, and snapshots. */
export function applyAndPersistExemplar(
  workspacesRoot: string,
  streamId: string,
  exemplarId: string,
  deckId: string,
  options: { readonly insertIndex?: number; readonly summary?: string } = {},
): PersistedExemplarApplyResult {
  const exemplar = loadExemplar(workspacesRoot, streamId, exemplarId);
  const before = loadDeck(workspacesRoot, streamId, deckId);
  const applied = applyExemplarToDeck(before, exemplar, options.insertIndex);
  const deckPath = saveDeck(workspacesRoot, streamId, applied.deck);
  const diff = diffDecks(before, applied.deck);
  const snap = createSnapshot(workspacesRoot, streamId, applied.deck, {
    previousDeck: before,
    summary: options.summary?.trim() || `应用范式页 ${exemplar.title}`,
    changedBlockIds: diff.changedBlockIds,
  });
  return { ...applied, deckPath, snapshot: toSnapshotListItem(snap) };
}
