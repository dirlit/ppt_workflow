/**
 * Hard backend lock guard for `locked: true` blocks and parent-child subtrees.
 * Rejects direct edits, ancestor/descendant mutations, locked slide deletion,
 * and geometric layout encroachment against locked blocks.
 */

import type {
  BBox,
  BlockIR,
  BlockPatchOp,
  DeckIR,
  LockConflict,
  LockResolution,
  LockViolationReason,
  SlideIR,
} from '../types/ir.ts';

export const ALL_LOCK_RESOLUTIONS: readonly LockResolution[] = [
  'shrink_target',
  'unlock_temp',
  'cancel',
] as const;

export interface BlockLookup {
  readonly block: BlockIR;
  readonly ancestors: readonly BlockIR[];
}

export function boxesOverlap(a: BBox, b: BBox): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

export function getOverlapBBox(a: BBox, b: BBox): BBox | null {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const w = x2 - x1;
  const h = y2 - y1;
  if (w <= 0 || h <= 0) {
    return null;
  }
  return { x: x1, y: y1, w, h };
}

export function findBlockWithAncestors(
  blocks: readonly BlockIR[],
  blockId: string,
  ancestors: readonly BlockIR[] = [],
): BlockLookup | null {
  for (const blk of blocks) {
    if (blk.blockId === blockId) {
      return { block: blk, ancestors };
    }
    if (blk.children && blk.children.length > 0) {
      const found = findBlockWithAncestors(blk.children, blockId, [...ancestors, blk]);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

export function findFirstLockedBlock(blocks: readonly BlockIR[]): BlockIR | null {
  for (const blk of blocks) {
    if (blk.locked) {
      return blk;
    }
    if (blk.children && blk.children.length > 0) {
      const childLocked = findFirstLockedBlock(blk.children);
      if (childLocked) {
        return childLocked;
      }
    }
  }
  return null;
}

function collectSubtreeIds(block: BlockIR, out: Set<string>): void {
  out.add(block.blockId);
  if (block.children) {
    for (const child of block.children) {
      collectSubtreeIds(child, out);
    }
  }
}

function findCollidingLockedBlock(
  blocks: readonly BlockIR[],
  candidateBBox: BBox,
  exemptIds: ReadonlySet<string>,
): BlockIR | null {
  for (const blk of blocks) {
    if (!exemptIds.has(blk.blockId) && blk.locked && boxesOverlap(candidateBBox, blk.bbox)) {
      return blk;
    }
    if (blk.children && blk.children.length > 0) {
      const nested = findCollidingLockedBlock(blk.children, candidateBBox, exemptIds);
      if (nested) {
        return nested;
      }
    }
  }
  return null;
}

function makeConflict(
  slideId: string,
  lockedBlockId: string,
  reason: LockViolationReason,
  message: string,
  offendingBlockId?: string,
): LockConflict {
  return {
    code: 'LOCK_VIOLATION',
    slideId,
    lockedBlockId,
    ...(offendingBlockId !== undefined ? { offendingBlockId } : {}),
    reason,
    message,
    resolutions: ALL_LOCK_RESOLUTIONS,
  };
}

function checkSlideById(deck: DeckIR, slideId: string): SlideIR | undefined {
  return deck.slides.find((s) => s.slideId === slideId);
}

/**
 * Inspects a patch op against all locked blocks on the deck.
 * Returns null if allowed, or a structured LockConflict if blocked.
 */
export function checkLockGuard(deck: DeckIR, op: BlockPatchOp): LockConflict | null {
  if (op.op === 'slide_add') {
    return null;
  }

  const slide = checkSlideById(deck, op.slideId);
  if (!slide) {
    return null;
  }

  if (op.op === 'slide_delete') {
    const locked = findFirstLockedBlock(slide.blocks);
    if (locked) {
      return makeConflict(
        slide.slideId,
        locked.blockId,
        'slide_delete_locked',
        `Cannot delete slide "${slide.slideId}" because block "${locked.blockId}" is locked`,
      );
    }
    return null;
  }

  if (op.op === 'block_lock') {
    const lookup = findBlockWithAncestors(slide.blocks, op.blockId);
    if (!lookup) {
      return null;
    }
    // Unlocking a descendant while its parent container stays locked is rejected.
    if (!op.locked) {
      const lockedAncestor = lookup.ancestors.find((a) => a.locked);
      if (lockedAncestor) {
        return makeConflict(
          slide.slideId,
          lockedAncestor.blockId,
          'ancestor_locked',
          `Cannot unlock block "${op.blockId}" while ancestor "${lockedAncestor.blockId}" is locked`,
          op.blockId,
        );
      }
    }
    return null;
  }

  if (op.op === 'block_add') {
    const exemptIds = new Set<string>([op.block.blockId]);
    if (op.parentBlockId) {
      const parentLookup = findBlockWithAncestors(slide.blocks, op.parentBlockId);
      if (parentLookup) {
        const lockedParent = parentLookup.block.locked
          ? parentLookup.block
          : parentLookup.ancestors.find((a) => a.locked);
        if (lockedParent) {
          return makeConflict(
            slide.slideId,
            lockedParent.blockId,
            'ancestor_locked',
            `Cannot add block "${op.block.blockId}" inside locked ancestor "${lockedParent.blockId}"`,
            op.block.blockId,
          );
        }
        exemptIds.add(parentLookup.block.blockId);
        for (const anc of parentLookup.ancestors) {
          exemptIds.add(anc.blockId);
        }
      }
    }
    const hit = findCollidingLockedBlock(slide.blocks, op.block.bbox, exemptIds);
    if (hit) {
      return makeConflict(
        slide.slideId,
        hit.blockId,
        'layout_collision',
        `New block "${op.block.blockId}" encroaches on locked block "${hit.blockId}"`,
        op.block.blockId,
      );
    }
    return null;
  }

  // Remaining ops: block_patch & morph_link
  const lookup = findBlockWithAncestors(slide.blocks, op.blockId);
  if (!lookup) {
    return null;
  }
  if (lookup.block.locked) {
    return makeConflict(
      slide.slideId,
      lookup.block.blockId,
      'direct_edit',
      `Block "${lookup.block.blockId}" is locked and cannot be modified by ${op.op}`,
      lookup.block.blockId,
    );
  }
  const lockedAncestor = lookup.ancestors.find((a) => a.locked);
  if (lockedAncestor) {
    return makeConflict(
      slide.slideId,
      lockedAncestor.blockId,
      'ancestor_locked',
      `Block "${op.blockId}" cannot be modified because ancestor "${lockedAncestor.blockId}" is locked`,
      op.blockId,
    );
  }

  if (op.op === 'block_patch' && op.patch.bbox !== undefined) {
    if (lookup.block.children && lookup.block.children.length > 0) {
      const lockedChild = findFirstLockedBlock(lookup.block.children);
      if (lockedChild) {
        return makeConflict(
          slide.slideId,
          lockedChild.blockId,
          'descendant_locked',
          `Cannot resize/move block "${op.blockId}" because descendant "${lockedChild.blockId}" is locked`,
          op.blockId,
        );
      }
    }
    const exemptIds = new Set<string>();
    collectSubtreeIds(lookup.block, exemptIds);
    for (const anc of lookup.ancestors) {
      exemptIds.add(anc.blockId);
    }
    const hit = findCollidingLockedBlock(slide.blocks, op.patch.bbox, exemptIds);
    if (hit) {
      return makeConflict(
        slide.slideId,
        hit.blockId,
        'layout_collision',
        `Updated bbox for "${op.blockId}" overlaps locked block "${hit.blockId}"`,
        op.blockId,
      );
    }
  }

  return null;
}

/**
 * Computes a minimally shrunk bbox for `moving` so it no longer overlaps `locked`,
 * supporting the `shrink_target` resolution. Returns null if no valid box >= minSizePx exists.
 */
export function computeShrinkTargetBBox(
  moving: BBox,
  locked: BBox,
  minSizePx = 16,
): BBox | null {
  if (!boxesOverlap(moving, locked)) {
    return moving;
  }
  const candidates: BBox[] = [
    // Trim right edge to stay left of locked
    { x: moving.x, y: moving.y, w: locked.x - moving.x, h: moving.h },
    // Trim left edge to stay right of locked
    { x: locked.x + locked.w, y: moving.y, w: moving.x + moving.w - (locked.x + locked.w), h: moving.h },
    // Trim bottom edge to stay above locked
    { x: moving.x, y: moving.y, w: moving.w, h: locked.y - moving.y },
    // Trim top edge to stay below locked
    { x: moving.x, y: locked.y + locked.h, w: moving.w, h: moving.y + moving.h - (locked.y + locked.h) },
  ].filter((c) => c.w >= minSizePx && c.h >= minSizePx);

  if (candidates.length === 0) {
    return null;
  }
  candidates.sort((a, b) => b.w * b.h - a.w * a.h);
  return candidates[0] ?? null;
}
