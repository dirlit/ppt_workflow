/**
 * Immutable JSON snapshot persistence, structural deck diffing, and byte-exact rollback
 * stored under `workspaces/<stream>/snapshots/<deckId>/`.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import type { BlockIR, DeckIR, SlideIR } from '../types/ir.ts';
import type {
  SnapshotBlockChange,
  SnapshotDiff,
  SnapshotEntry,
  SnapshotListItem,
} from '../types/workflow.ts';
import { assertValidDeckIR } from './ir-schema.ts';
import {
  assertSafeSegment,
  assertSafeStreamId,
  loadDeck,
  resolveSafeChildPath,
  resolveStreamAssetPath,
  saveDeck,
} from './workspace-store.ts';

export interface CreateSnapshotOptions {
  readonly summary?: string;
  readonly previousDeck?: DeckIR;
  readonly parentSnapshotId?: string;
  readonly changedBlockIds?: readonly string[];
}

export interface DiffMeta {
  readonly fromSnapshotId?: string;
  readonly toSnapshotId?: string;
}

export interface RollbackOptions {
  readonly recordRollbackSnapshot?: boolean;
}

export interface RollbackResult {
  readonly deck: DeckIR;
  readonly snapshot: SnapshotEntry;
  readonly deckPath: string;
  readonly diff: SnapshotDiff;
  readonly rollbackSnapshot?: SnapshotListItem;
}

interface IndexedBlock {
  readonly slideId: string;
  readonly parentBlockId?: string;
  readonly block: BlockIR;
  readonly fingerprint: string;
}

let snapshotCounter = 0;

function serializeDeckCanonical(deck: DeckIR): string {
  return `${JSON.stringify(deck, null, 2)}\n`;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(',')}}`;
}

function fingerprintBlockSelf(block: BlockIR, slideId: string, parentBlockId?: string): string {
  const { children: _ignored, ...selfFields } = block;
  return stableJson({ slideId, parentBlockId: parentBlockId ?? null, ...selfFields });
}

function indexDeckBlocks(deck: DeckIR): Map<string, IndexedBlock> {
  const map = new Map<string, IndexedBlock>();
  const visit = (blocks: readonly BlockIR[], slideId: string, parentBlockId?: string): void => {
    for (const block of blocks) {
      map.set(block.blockId, {
        slideId,
        ...(parentBlockId !== undefined ? { parentBlockId } : {}),
        block,
        fingerprint: fingerprintBlockSelf(block, slideId, parentBlockId),
      });
      if (block.children && block.children.length > 0) visit(block.children, slideId, block.blockId);
    }
  };
  for (const slide of deck.slides) visit(slide.blocks, slide.slideId);
  return map;
}

function describeBlockModification(before: IndexedBlock, after: IndexedBlock): string {
  const parts: string[] = [];
  if (before.slideId !== after.slideId) parts.push('移页');
  if (stableJson(before.block.bbox) !== stableJson(after.block.bbox)) parts.push('位置/尺寸');
  if (before.block.locked !== after.block.locked) parts.push(after.block.locked ? '加锁' : '解锁');
  if (stableJson(before.block.text) !== stableJson(after.block.text)) parts.push('文本');
  if (stableJson(before.block.shape) !== stableJson(after.block.shape)) parts.push('图形');
  if (stableJson(before.block.table) !== stableJson(after.block.table)) parts.push('表格');
  if (stableJson(before.block.chart) !== stableJson(after.block.chart)) parts.push('图表');
  if (stableJson(before.block.math) !== stableJson(after.block.math)) parts.push('公式');
  if (stableJson(before.block.svg) !== stableJson(after.block.svg)) parts.push('矢量图');
  if (before.block.morphId !== after.block.morphId) parts.push('Morph联动');
  return `修改 ${after.block.blockId} (${after.block.kind}: ${parts.length > 0 ? parts.join('/') : '属性'})`;
}

/** Computes exact added/removed/modified blockId sets and human-readable summary capsules. */
export function diffDecks(before: DeckIR, after: DeckIR, meta?: DiffMeta): SnapshotDiff {
  const prevSlides = new Set(before.slides.map((s: SlideIR) => s.slideId));
  const nextSlides = new Set(after.slides.map((s: SlideIR) => s.slideId));
  const addedSlideIds = [...nextSlides].filter((id) => !prevSlides.has(id)).sort();
  const removedSlideIds = [...prevSlides].filter((id) => !nextSlides.has(id)).sort();

  const prevBlocks = indexDeckBlocks(before);
  const nextBlocks = indexDeckBlocks(after);

  const addedBlockIds: string[] = [];
  const removedBlockIds: string[] = [];
  const modifiedBlockIds: string[] = [];
  const changes: SnapshotBlockChange[] = [];

  for (const [blockId, afterNode] of nextBlocks) {
    const beforeNode = prevBlocks.get(blockId);
    if (!beforeNode) {
      addedBlockIds.push(blockId);
      changes.push({
        slideId: afterNode.slideId,
        blockId,
        status: 'added',
        kind: afterNode.block.kind,
        summary: `新增 ${blockId} (${afterNode.block.kind})`,
      });
    } else if (beforeNode.fingerprint !== afterNode.fingerprint) {
      modifiedBlockIds.push(blockId);
      changes.push({
        slideId: afterNode.slideId,
        blockId,
        status: 'modified',
        kind: afterNode.block.kind,
        summary: describeBlockModification(beforeNode, afterNode),
      });
    }
  }

  for (const [blockId, beforeNode] of prevBlocks) {
    if (!nextBlocks.has(blockId)) {
      removedBlockIds.push(blockId);
      changes.push({
        slideId: beforeNode.slideId,
        blockId,
        status: 'removed',
        kind: beforeNode.block.kind,
        summary: `删除 ${blockId} (${beforeNode.block.kind})`,
      });
    }
  }

  addedBlockIds.sort();
  removedBlockIds.sort();
  modifiedBlockIds.sort();
  const changedBlockIds = [...new Set([...addedBlockIds, ...removedBlockIds, ...modifiedBlockIds])].sort();

  const capsules: string[] = [];
  if (addedSlideIds.length > 0) capsules.push(`+${addedSlideIds.length} 页`);
  if (removedSlideIds.length > 0) capsules.push(`-${removedSlideIds.length} 页`);
  if (addedBlockIds.length > 0) capsules.push(`+${addedBlockIds.length} 新增块`);
  if (modifiedBlockIds.length > 0) capsules.push(`~${modifiedBlockIds.length} 修改块`);
  if (removedBlockIds.length > 0) capsules.push(`-${removedBlockIds.length} 删除块`);
  if (capsules.length === 0 && serializeDeckCanonical(before) !== serializeDeckCanonical(after)) {
    capsules.push('元信息/备注更新');
  }

  return {
    deckId: after.deckId,
    ...(meta?.fromSnapshotId !== undefined ? { fromSnapshotId: meta.fromSnapshotId } : {}),
    ...(meta?.toSnapshotId !== undefined ? { toSnapshotId: meta.toSnapshotId } : {}),
    addedBlockIds,
    removedBlockIds,
    modifiedBlockIds,
    changedBlockIds,
    addedSlideIds,
    removedSlideIds,
    changes,
    capsules,
    summary: capsules.length > 0 ? capsules.join(' · ') : '无变更',
  };
}

function getSnapshotsDir(workspacesRoot: string, streamId: string, deckId: string): string {
  assertSafeStreamId(streamId);
  assertSafeSegment(deckId, 'deckId');
  return resolveSafeChildPath(resolveSafeChildPath(workspacesRoot, streamId), 'snapshots', deckId);
}

function generateSnapshotId(now: Date): string {
  snapshotCounter = (snapshotCounter + 1) % 10000;
  const stamp = now.toISOString().replace(/[-:.]/g, '');
  const seq = String(snapshotCounter).padStart(4, '0');
  return `snap_${stamp}_${seq}_${randomBytes(3).toString('hex')}`;
}

export function toSnapshotListItem(entry: SnapshotEntry): SnapshotListItem {
  const { deck: _deck, ...meta } = entry;
  return meta;
}

/** Persists a new immutable JSON snapshot under `workspaces/<stream>/snapshots/<deckId>/`. */
export function createSnapshot(
  workspacesRoot: string,
  streamId: string,
  deck: DeckIR,
  options: CreateSnapshotOptions = {},
): SnapshotEntry {
  const validDeck = assertValidDeckIR(deck);
  const dir = getSnapshotsDir(workspacesRoot, streamId, validDeck.deckId);
  mkdirSync(dir, { recursive: true });

  const now = new Date();
  const snapshotId = generateSnapshotId(now);
  const deckJson = serializeDeckCanonical(validDeck);
  const computedDiff = options.previousDeck ? diffDecks(options.previousDeck, validDeck) : undefined;
  const changedBlockIds = options.changedBlockIds
    ? [...new Set(options.changedBlockIds)].sort()
    : computedDiff ? computedDiff.changedBlockIds : [];

  const entry: SnapshotEntry = {
    snapshotId,
    streamId,
    deckId: validDeck.deckId,
    createdAt: now.toISOString(),
    summary: options.summary?.trim() || computedDiff?.summary || '保存快照',
    changedBlockIds,
    ...(options.parentSnapshotId !== undefined ? { parentSnapshotId: options.parentSnapshotId } : {}),
    slideCount: validDeck.slides.length,
    byteLength: Buffer.byteLength(deckJson, 'utf8'),
    deck: JSON.parse(deckJson) as DeckIR,
  };

  const snapPath = resolveSafeChildPath(dir, `${snapshotId}.json`);
  writeFileSync(snapPath, `${JSON.stringify(entry, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  return entry;
}

/** Loads a persisted immutable snapshot and validates its stored DeckIR. */
export function loadSnapshot(
  workspacesRoot: string,
  streamId: string,
  deckId: string,
  snapshotId: string,
): SnapshotEntry {
  assertSafeSegment(snapshotId, 'snapshotId');
  const snapPath = resolveSafeChildPath(getSnapshotsDir(workspacesRoot, streamId, deckId), `${snapshotId}.json`);
  const parsed = JSON.parse(readFileSync(snapPath, 'utf8')) as Partial<SnapshotEntry>;
  const validDeck = assertValidDeckIR(parsed.deck);
  const deckJson = serializeDeckCanonical(validDeck);

  return {
    snapshotId: typeof parsed.snapshotId === 'string' ? parsed.snapshotId : snapshotId,
    streamId,
    deckId: validDeck.deckId,
    createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date(0).toISOString(),
    summary: typeof parsed.summary === 'string' ? parsed.summary : '快照',
    changedBlockIds: Array.isArray(parsed.changedBlockIds)
      ? parsed.changedBlockIds.filter((id): id is string => typeof id === 'string')
      : [],
    ...(typeof parsed.parentSnapshotId === 'string' ? { parentSnapshotId: parsed.parentSnapshotId } : {}),
    slideCount: validDeck.slides.length,
    byteLength: typeof parsed.byteLength === 'number' ? parsed.byteLength : Buffer.byteLength(deckJson, 'utf8'),
    deck: validDeck,
  };
}

/** Lists all immutable snapshots for a deck sorted newest-first. */
export function listSnapshots(workspacesRoot: string, streamId: string, deckId: string): SnapshotListItem[] {
  const dir = getSnapshotsDir(workspacesRoot, streamId, deckId);
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort().reverse();
  return files.map((file) => toSnapshotListItem(loadSnapshot(workspacesRoot, streamId, deckId, file.slice(0, -5))));
}

/** Computes a SnapshotDiff between two snapshots (or between a snapshot and current live deck). */
export function diffSnapshots(
  workspacesRoot: string,
  streamId: string,
  deckId: string,
  fromSnapshotId: string,
  toSnapshotId?: string,
): SnapshotDiff {
  const fromSnap = loadSnapshot(workspacesRoot, streamId, deckId, fromSnapshotId);
  const toDeck = toSnapshotId
    ? loadSnapshot(workspacesRoot, streamId, deckId, toSnapshotId).deck
    : loadDeck(workspacesRoot, streamId, deckId);
  return diffDecks(fromSnap.deck, toDeck, {
    fromSnapshotId,
    ...(toSnapshotId !== undefined ? { toSnapshotId } : {}),
  });
}

/** Restores the deck JSON on disk byte-for-byte to the target immutable snapshot. */
export function rollbackToSnapshot(
  workspacesRoot: string,
  streamId: string,
  deckId: string,
  snapshotId: string,
  options: RollbackOptions = {},
): RollbackResult {
  const target = loadSnapshot(workspacesRoot, streamId, deckId, snapshotId);
  const deckPath = resolveStreamAssetPath(workspacesRoot, streamId, 'decks', `${deckId}.json`);
  const previousDeck = existsSync(deckPath) ? loadDeck(workspacesRoot, streamId, deckId) : target.deck;
  const writtenPath = saveDeck(workspacesRoot, streamId, target.deck);
  const diff = diffDecks(previousDeck, target.deck, { toSnapshotId: snapshotId });

  const rollbackSnapshot = options.recordRollbackSnapshot
    ? toSnapshotListItem(
        createSnapshot(workspacesRoot, streamId, target.deck, {
          previousDeck,
          parentSnapshotId: snapshotId,
          summary: `回滚至 ${snapshotId}`,
        }),
      )
    : undefined;

  return {
    deck: target.deck,
    snapshot: target,
    deckPath: writtenPath,
    diff,
    ...(rollbackSnapshot !== undefined ? { rollbackSnapshot } : {}),
  };
}
