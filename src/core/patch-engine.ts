/**
 * Immutable atomic Patch engine for DeckIR.
 * Routes every mutation through `checkLockGuard` and re-validates via `validateDeckIR`.
 */

import type {
  BBox,
  BlockIR,
  BlockPatchOp,
  DeckIR,
  DeckPatchOp,
  DiagnosticItem,
  LockResolution,
  PatchResult,
  SlideIR,
  SlidePatchChanges,
} from '../types/ir.ts';
import { validateDeckIR } from './ir-schema.ts';
import {
  checkLockGuard,
  computeShrinkTargetBBox,
  findBlockWithAncestors,
} from './lock-guard.ts';

interface ExecOutcome {
  readonly nextDeck?: DeckIR;
  readonly error?: DiagnosticItem;
}

function errDiag(code: string, message: string, slideId?: string, blockId?: string): DiagnosticItem {
  return {
    code,
    severity: 'error',
    category: 'schema',
    message,
    ...(slideId !== undefined ? { slideId } : {}),
    ...(blockId !== undefined ? { blockId } : {}),
  };
}

function mapBlockTree(
  blocks: readonly BlockIR[],
  targetId: string,
  transform: (blk: BlockIR) => BlockIR,
): { readonly blocks: readonly BlockIR[]; readonly found: boolean } {
  let found = false;
  const next = blocks.map((blk) => {
    if (blk.blockId === targetId) {
      found = true;
      return transform(blk);
    }
    if (blk.children && blk.children.length > 0) {
      const childRes = mapBlockTree(blk.children, targetId, transform);
      if (childRes.found) {
        found = true;
        return { ...blk, children: childRes.blocks };
      }
    }
    return blk;
  });
  return { blocks: found ? next : blocks, found };
}

function updateSlide(
  deck: DeckIR,
  slideId: string,
  transform: (slide: SlideIR) => SlideIR | null,
): { readonly deck: DeckIR; readonly found: boolean } {
  let found = false;
  const nextSlides: SlideIR[] = [];
  for (const slide of deck.slides) {
    if (slide.slideId === slideId) {
      found = true;
      const updated = transform(slide);
      if (updated !== null) nextSlides.push(updated);
    } else {
      nextSlides.push(slide);
    }
  }
  return { deck: found ? { ...deck, slides: nextSlides } : deck, found };
}

function updateBlockOnSlide(
  deck: DeckIR,
  slideId: string,
  blockId: string,
  notFoundCode: string,
  transform: (blk: BlockIR) => BlockIR,
): ExecOutcome {
  let blockMissing = false;
  const res = updateSlide(deck, slideId, (slide) => {
    const mapped = mapBlockTree(slide.blocks, blockId, transform);
    if (!mapped.found) {
      blockMissing = true;
      return slide;
    }
    return { ...slide, blocks: mapped.blocks };
  });
  if (!res.found) return { error: errDiag('SLIDE_NOT_FOUND', `Slide "${slideId}" not found`, slideId) };
  if (blockMissing) return { error: errDiag(notFoundCode, `Block "${blockId}" not found on slide "${slideId}"`, slideId, blockId) };
  return { nextDeck: res.deck };
}

function mergeDefined<T extends object>(base: T | undefined, patch: Partial<T>): T {
  const out: Record<string, unknown> = base ? { ...base } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

function applyBlockPatchChanges(
  block: BlockIR,
  op: Extract<BlockPatchOp, { op: 'block_patch' }>,
): BlockIR {
  const { patch } = op;
  const next: Record<string, unknown> = { ...block };
  if (patch.bbox !== undefined) next.bbox = patch.bbox;
  if (patch.text !== undefined) next.text = patch.text;
  if (patch.shape !== undefined) next.shape = patch.shape;
  if (patch.table !== undefined) next.table = patch.table;
  if (patch.chart !== undefined) next.chart = mergeDefined(block.chart, patch.chart);
  if (patch.math !== undefined) next.math = mergeDefined(block.math, patch.math);
  if (patch.svg !== undefined) next.svg = mergeDefined(block.svg, patch.svg);

  for (const key of ['morphId', 'partRole', 'morphEnter', 'sourceRef'] as const) {
    const val = patch[key];
    if (val === null) delete next[key];
    else if (val !== undefined) next[key] = val;
  }
  return next as unknown as BlockIR;
}

function applySlidePatchChanges(slide: SlideIR, patch: SlidePatchChanges): SlideIR {
  const next: Record<string, unknown> = { ...slide };
  for (const key of ['title', 'layoutName', 'backgroundHex', 'speakerNotes', 'morphDurationMs', 'targetHost'] as const) {
    const val = patch[key];
    if (val === null) delete next[key];
    else if (val !== undefined) next[key] = val;
  }
  return next as unknown as SlideIR;
}

function executeUncheckedOp(deck: DeckIR, op: DeckPatchOp): ExecOutcome {
  switch (op.op) {
    case 'slide_add': {
      const idx = op.index === undefined ? deck.slides.length : Math.max(0, Math.min(op.index, deck.slides.length));
      const slides = [...deck.slides.slice(0, idx), op.slide, ...deck.slides.slice(idx)];
      return { nextDeck: { ...deck, slides } };
    }
    case 'slide_delete': {
      const res = updateSlide(deck, op.slideId, () => null);
      return res.found
        ? { nextDeck: res.deck }
        : { error: errDiag('SLIDE_NOT_FOUND', `Slide "${op.slideId}" not found`, op.slideId) };
    }
    case 'slide_patch': {
      const res = updateSlide(deck, op.slideId, (slide) => applySlidePatchChanges(slide, op.patch));
      return res.found
        ? { nextDeck: res.deck }
        : { error: errDiag('SLIDE_NOT_FOUND', `Slide "${op.slideId}" not found`, op.slideId) };
    }
    case 'block_add': {
      if (!op.parentBlockId) {
        const res = updateSlide(deck, op.slideId, (s) => ({ ...s, blocks: [...s.blocks, op.block] }));
        return res.found
          ? { nextDeck: res.deck }
          : { error: errDiag('SLIDE_NOT_FOUND', `Slide "${op.slideId}" not found`, op.slideId) };
      }
      return updateBlockOnSlide(deck, op.slideId, op.parentBlockId, 'PARENT_NOT_FOUND', (parent) => ({
        ...parent,
        children: [...(parent.children ?? []), op.block],
      }));
    }
    case 'block_patch':
      return updateBlockOnSlide(deck, op.slideId, op.blockId, 'BLOCK_NOT_FOUND', (blk) =>
        applyBlockPatchChanges(blk, op),
      );
    case 'block_lock':
      return updateBlockOnSlide(deck, op.slideId, op.blockId, 'BLOCK_NOT_FOUND', (blk) => ({
        ...blk,
        locked: op.locked,
      }));
    case 'morph_link':
      return updateBlockOnSlide(deck, op.slideId, op.blockId, 'BLOCK_NOT_FOUND', (blk) => {
        const copy: Record<string, unknown> = { ...blk };
        if (op.morphId === null) {
          delete copy.morphId;
          delete copy.partRole;
        } else {
          copy.morphId = op.morphId;
          if (op.partRole !== undefined) copy.partRole = op.partRole;
        }
        return copy as unknown as BlockIR;
      });
  }
}

/** Applies a single immutable patch with lock-guard enforcement and full schema re-validation. */
export function applyPatch(deck: DeckIR, op: DeckPatchOp): PatchResult {
  const conflict = op.op === 'slide_patch' ? null : checkLockGuard(deck, op);
  if (conflict) {
    return {
      ok: false,
      deck,
      conflict,
      diagnostics: [{
        code: conflict.code,
        severity: 'error',
        category: 'lock',
        slideId: conflict.slideId,
        blockId: conflict.lockedBlockId,
        message: conflict.message,
      }],
    };
  }

  const exec = executeUncheckedOp(deck, op);
  if (exec.error || !exec.nextDeck) {
    return { ok: false, deck, diagnostics: exec.error ? [exec.error] : [errDiag('PATCH_FAILED', 'Patch failed')] };
  }

  const validated = validateDeckIR(exec.nextDeck);
  if (!validated.ok || !validated.value) {
    return { ok: false, deck, diagnostics: validated.errors };
  }
  return { ok: true, deck: validated.value, diagnostics: [] };
}

/** Applies a batch of patches atomically: rolls back to original deck if any step fails. */
export function applyPatches(deck: DeckIR, ops: readonly DeckPatchOp[]): PatchResult {
  let current = deck;
  for (const op of ops) {
    const res = applyPatch(current, op);
    if (!res.ok) {
      return {
        ok: false,
        deck,
        ...(res.conflict !== undefined ? { conflict: res.conflict } : {}),
        diagnostics: res.diagnostics,
      };
    }
    current = res.deck;
  }
  return { ok: true, deck: current, diagnostics: [] };
}

/** Executes one of the three LockResolution actions (`shrink_target | unlock_temp | cancel`). */
export function resolveAndApplyPatch(
  deck: DeckIR,
  op: DeckPatchOp,
  resolution: LockResolution,
): PatchResult {
  if (resolution === 'cancel') {
    return {
      ok: false,
      deck,
      diagnostics: [{ code: 'PATCH_CANCELLED', severity: 'info', category: 'lock', message: 'Cancelled by user' }],
    };
  }

  const conflict = op.op === 'slide_patch' ? null : checkLockGuard(deck, op);
  if (!conflict) return applyPatch(deck, op);

  if (resolution === 'shrink_target') {
    const slide = deck.slides.find((s) => s.slideId === conflict.slideId);
    const lockedLookup = slide ? findBlockWithAncestors(slide.blocks, conflict.lockedBlockId) : null;
    if (!lockedLookup || conflict.reason !== 'layout_collision') {
      return {
        ok: false,
        deck,
        conflict,
        diagnostics: [errDiag('SHRINK_NOT_APPLICABLE', 'shrink_target only applies to layout_collision', conflict.slideId, conflict.lockedBlockId)],
      };
    }
    const candidateBBox: BBox | undefined =
      op.op === 'block_patch' ? op.patch.bbox : op.op === 'block_add' ? op.block.bbox : undefined;
    const shrunk = candidateBBox ? computeShrinkTargetBBox(candidateBBox, lockedLookup.block.bbox) : null;
    if (!shrunk) {
      return {
        ok: false,
        deck,
        conflict,
        diagnostics: [errDiag('SHRINK_IMPOSSIBLE', 'No non-overlapping shrunk bbox >= min size', conflict.slideId, conflict.lockedBlockId)],
      };
    }
    const adjustedOp: DeckPatchOp =
      op.op === 'block_patch'
        ? { ...op, patch: { ...op.patch, bbox: shrunk } }
        : op.op === 'block_add'
          ? { ...op, block: { ...op.block, bbox: shrunk } }
          : op;
    return applyPatch(deck, adjustedOp);
  }

  const unlockStep = applyPatch(deck, {
    op: 'block_lock',
    slideId: conflict.slideId,
    blockId: conflict.lockedBlockId,
    locked: false,
  });
  if (!unlockStep.ok) {
    return { ok: false, deck, conflict: unlockStep.conflict ?? conflict, diagnostics: unlockStep.diagnostics };
  }
  const applied = applyPatch(unlockStep.deck, op);
  if (!applied.ok) {
    return { ok: false, deck, ...(applied.conflict ? { conflict: applied.conflict } : {}), diagnostics: applied.diagnostics };
  }
  if (op.op === 'slide_delete') return applied;
  const relocked = applyPatch(applied.deck, {
    op: 'block_lock',
    slideId: conflict.slideId,
    blockId: conflict.lockedBlockId,
    locked: true,
  });
  return relocked.ok ? relocked : applied;
}
