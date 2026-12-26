import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CANVAS_16_9, IR_SCHEMA_VERSION } from '../src/types/ir.ts';
import {
  assertValidDeckIR, flattenSlideBlocks, validateDeckIR, validateStyleProfile, validateWorkspaceConfig,
} from '../src/core/ir-schema.ts';
import {
  WorkspacePathError, getDefaultStyleProfile, initWorkspaceStream, listWorkspaceStreams,
  loadDeck, loadWorkspaceStream, resolveSafeChildPath, resolveStreamAssetPath, saveDeck, saveStyleProfile,
} from '../src/core/workspace-store.ts';
import { ALL_LOCK_RESOLUTIONS, boxesOverlap, checkLockGuard } from '../src/core/lock-guard.ts';
import { applyPatch, applyPatches, resolveAndApplyPatch } from '../src/core/patch-engine.ts';

function makeBaseDeck() {
  return {
    schemaVersion: IR_SCHEMA_VERSION,
    deckId: 'deck-m1-core',
    title: 'M1 Core Contract Deck',
    canvas: DEFAULT_CANVAS_16_9,
    slides: [
      {
        slideId: 'slide-1',
        title: 'Overview',
        backgroundHex: '#FFFFFF',
        blocks: [
          {
            blockId: 'blk-locked-card',
            kind: 'card',
            bbox: { x: 40, y: 40, w: 320, h: 200 },
            locked: true,
            shape: { preset: 'roundRect', fillHex: '#F4F4F4', strokeHex: '#D9D9D9' },
            children: [{
              blockId: 'blk-child-text',
              kind: 'text',
              bbox: { x: 60, y: 60, w: 280, h: 80 },
              locked: false,
              text: { value: 'Locked Parent Child', fontFamily: 'Microsoft YaHei', fontSizePt: 16 },
            }],
          },
          {
            blockId: 'blk-free-text',
            kind: 'text',
            bbox: { x: 420, y: 40, w: 360, h: 140 },
            locked: false,
            text: { value: 'Editable Body Block', fontFamily: 'Microsoft YaHei', fontSizePt: 14 },
          },
          {
            blockId: 'blk-parent-unlocked',
            kind: 'card',
            bbox: { x: 420, y: 240, w: 360, h: 180 },
            locked: false,
            shape: { preset: 'rect', fillHex: '#FFFFFF' },
            children: [{
              blockId: 'blk-locked-leaf',
              kind: 'shape',
              bbox: { x: 440, y: 260, w: 120, h: 80 },
              locked: true,
              shape: { preset: 'ellipse', fillHex: '#0F62FE' },
            }],
          },
        ],
      },
      {
        slideId: 'slide-2',
        title: 'Unlocked Slide',
        blocks: [{
          blockId: 'blk-s2-table',
          kind: 'table',
          bbox: { x: 60, y: 80, w: 500, h: 220 },
          locked: false,
          table: {
            headers: ['Metric', 'Value'],
            rows: [['P95', '120ms'], ['Accuracy', '98.4%']],
            fontFamily: 'Microsoft YaHei',
            fontSizePt: 12,
          },
        }],
      },
    ],
  };
}

function assertLockViolation(res, expectedReason, expectedLockedId) {
  assert.equal(res.ok, false);
  assert.ok(res.conflict, 'Expected structured LockConflict');
  assert.equal(res.conflict.code, 'LOCK_VIOLATION');
  assert.equal(res.conflict.reason, expectedReason);
  assert.equal(res.conflict.lockedBlockId, expectedLockedId);
  assert.deepEqual(res.conflict.resolutions, ['shrink_target', 'unlock_temp', 'cancel']);
  assert.deepEqual(res.conflict.resolutions, ALL_LOCK_RESOLUTIONS);
}

test('ir-schema: accepts valid DeckIR and flattens nested blocks', () => {
  const deck = makeBaseDeck();
  const res = validateDeckIR(deck);
  assert.equal(res.ok, true);
  assert.equal(res.errors.length, 0);
  const valid = assertValidDeckIR(deck);
  assert.equal(valid.deckId, 'deck-m1-core');
  assert.deepEqual(
    flattenSlideBlocks(valid.slides[0]).map((b) => b.blockId),
    ['blk-locked-card', 'blk-child-text', 'blk-free-text', 'blk-parent-unlocked', 'blk-locked-leaf'],
  );
});

test('ir-schema [negative]: rejects invalid schemaVersion, duplicate IDs, bad bbox, malformed table & configs', () => {
  const badDeck = {
    ...makeBaseDeck(),
    schemaVersion: '9.9',
    slides: [
      makeBaseDeck().slides[0],
      {
        slideId: 'slide-1',
        blocks: [
          {
            blockId: 'blk-free-text',
            kind: 'text',
            bbox: { x: 0, y: 0, w: 0, h: -10 },
            locked: 'yes',
            text: { value: 123, fontFamily: '', fontSizePt: 0, colorHex: 'red' },
          },
          {
            blockId: 'blk-bad-tbl',
            kind: 'table',
            bbox: { x: 10, y: 10, w: 200, h: 100 },
            locked: false,
            table: { headers: ['A', 'B'], rows: [['only-one-cell']] },
          },
        ],
      },
    ],
  };

  const res = validateDeckIR(badDeck);
  assert.equal(res.ok, false);
  const codes = new Set(res.errors.map((e) => e.code));
  for (const code of ['SCHEMA_VERSION', 'DUPLICATE_SLIDE_ID', 'DUPLICATE_BLOCK_ID', 'SCHEMA_RANGE', 'SCHEMA_FORMAT']) {
    assert.ok(codes.has(code), `Missing expected schema error ${code}`);
  }
  assert.throws(() => assertValidDeckIR(badDeck), /Invalid DeckIR/);

  const badWs = validateWorkspaceConfig({
    schemaVersion: IR_SCHEMA_VERSION,
    streamId: '../escape',
    name: '',
    preset: 'invalid',
    createdAt: 'not-a-date',
    updatedAt: 'not-a-date',
    defaultCanvas: { widthPx: 50, heightPx: 50 },
    directories: { templates: 'templates' },
  });
  assert.equal(badWs.ok, false);
  assert.ok(badWs.errors.length >= 5);

  const badStyle = validateStyleProfile({
    schemaVersion: IR_SCHEMA_VERSION,
    preset: 'research',
    density: 'ultra',
    palette: { minContrastRatio: 1.5 },
    typography: { fontFamily: '', bodyPt: -2 },
    layoutGrid: { columns: 12 },
  });
  assert.equal(badStyle.ok, false);
  assert.ok(badStyle.errors.length >= 4);
});

test('workspace-store: initializes multi-stream Carbon+AntD presets & blocks path traversal', () => {
  const root = mkdtempSync(join(tmpdir(), 'pptwf-ws-'));
  try {
    const research = initWorkspaceStream(root, { streamId: 'research-lab', name: 'Research Lab', preset: 'research' });
    const comp = initWorkspaceStream(root, { streamId: 'competition-2026', name: 'Competition Pitch', preset: 'competition' });

    assert.equal(research.styleProfile.layoutGrid.columns, 16);
    assert.equal(research.styleProfile.density, 'high');
    assert.equal(research.styleProfile.palette.primaryAccentHex, '#0F62FE');
    assert.equal(research.styleProfile.palette.minContrastRatio, 7.0);
    assert.equal(comp.styleProfile.layoutGrid.columns, 24);
    assert.equal(comp.styleProfile.palette.primaryAccentHex, '#1677FF');

    for (const dir of ['templates', 'references', 'decks']) {
      assert.equal(existsSync(join(research.rootDir, dir)), true);
    }

    assert.deepEqual(listWorkspaceStreams(root), ['competition-2026', 'research-lab']);
    assert.equal(loadWorkspaceStream(root, 'research-lab').config.streamId, 'research-lab');

    saveStyleProfile(root, 'research-lab', { ...getDefaultStyleProfile('research'), density: 'balanced' });
    assert.equal(loadWorkspaceStream(root, 'research-lab').styleProfile.density, 'balanced');

    const deck = makeBaseDeck();
    assert.equal(existsSync(saveDeck(root, 'research-lab', deck)), true);
    assert.deepEqual(loadDeck(root, 'research-lab', deck.deckId), deck);

    assert.throws(
      () => initWorkspaceStream(root, { streamId: '../evil', name: 'Bad', preset: 'custom' }),
      (err) => err instanceof WorkspacePathError && err.code === 'INVALID_ID',
    );
    for (const evilSeg of ['..', '../etc', 'a\\b', 'a/b', 'C:evil', 'x\0y', '']) {
      assert.throws(
        () => resolveSafeChildPath(root, evilSeg),
        (err) => err instanceof WorkspacePathError && err.code === 'PATH_TRAVERSAL',
      );
    }
    assert.throws(
      () => resolveStreamAssetPath(root, 'research-lab', 'decks', '../../workspace.json'),
      (err) => err instanceof WorkspacePathError && err.code === 'PATH_TRAVERSAL',
    );
    assert.throws(
      () => loadDeck(root, 'research-lab', '../workspace'),
      (err) => err instanceof WorkspacePathError && err.code === 'PATH_TRAVERSAL',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lock-guard & patch-engine: immutable ops, atomic rollback, hard lock denial & 3 resolutions', () => {
  const deck = makeBaseDeck();

  const patched = applyPatches(deck, [
    {
      op: 'block_patch',
      slideId: 'slide-1',
      blockId: 'blk-free-text',
      patch: { text: { value: 'Updated Safely', fontFamily: 'Microsoft YaHei', fontSizePt: 15 } },
    },
    { op: 'morph_link', slideId: 'slide-1', blockId: 'blk-free-text', morphId: 'hero-body', partRole: 'body' },
    { op: 'slide_delete', slideId: 'slide-2' },
    { op: 'slide_add', slide: { slideId: 'slide-3', blocks: [] } },
  ]);
  assert.equal(patched.ok, true);
  assert.equal(deck.slides.length, 2, 'Original deck must remain immutable');
  assert.equal(patched.deck.slides[0].blocks[1].text.value, 'Updated Safely');
  assert.equal(patched.deck.slides[0].blocks[1].morphId, 'hero-body');

  const directEdit = applyPatch(deck, {
    op: 'block_patch',
    slideId: 'slide-1',
    blockId: 'blk-locked-card',
    patch: { bbox: { x: 50, y: 50, w: 320, h: 200 } },
  });
  assertLockViolation(directEdit, 'direct_edit', 'blk-locked-card');
  assert.equal(directEdit.deck, deck);

  const childEdit = applyPatch(deck, {
    op: 'block_patch',
    slideId: 'slide-1',
    blockId: 'blk-child-text',
    patch: { text: { value: 'Sneak Edit', fontFamily: 'Microsoft YaHei', fontSizePt: 16 } },
  });
  assertLockViolation(childEdit, 'ancestor_locked', 'blk-locked-card');
  const childUnlock = checkLockGuard(deck, {
    op: 'block_lock', slideId: 'slide-1', blockId: 'blk-child-text', locked: false,
  });
  assert.equal(childUnlock?.reason, 'ancestor_locked');

  const resizeParent = applyPatch(deck, {
    op: 'block_patch',
    slideId: 'slide-1',
    blockId: 'blk-parent-unlocked',
    patch: { bbox: { x: 430, y: 240, w: 300, h: 180 } },
  });
  assertLockViolation(resizeParent, 'descendant_locked', 'blk-locked-leaf');

  assertLockViolation(applyPatch(deck, { op: 'slide_delete', slideId: 'slide-1' }), 'slide_delete_locked', 'blk-locked-card');

  const encroachOp = {
    op: 'block_patch',
    slideId: 'slide-1',
    blockId: 'blk-free-text',
    patch: { bbox: { x: 300, y: 60, w: 360, h: 140 } },
  };
  assertLockViolation(applyPatch(deck, encroachOp), 'layout_collision', 'blk-locked-card');

  const rollbackRes = applyPatches(deck, [
    { op: 'slide_add', slide: { slideId: 'slide-temp', blocks: [] } },
    encroachOp,
  ]);
  assert.equal(rollbackRes.ok, false);
  assert.equal(rollbackRes.deck, deck);

  const cancelRes = resolveAndApplyPatch(deck, encroachOp, 'cancel');
  assert.equal(cancelRes.ok, false);
  assert.equal(cancelRes.diagnostics[0].code, 'PATCH_CANCELLED');

  const shrinkRes = resolveAndApplyPatch(deck, encroachOp, 'shrink_target');
  assert.equal(shrinkRes.ok, true);
  assert.equal(
    boxesOverlap(shrinkRes.deck.slides[0].blocks[1].bbox, shrinkRes.deck.slides[0].blocks[0].bbox),
    false,
  );

  const unlockTempRes = resolveAndApplyPatch(
    deck,
    {
      op: 'block_patch',
      slideId: 'slide-1',
      blockId: 'blk-locked-card',
      patch: { shape: { preset: 'rect', fillHex: '#EEEEEE' } },
    },
    'unlock_temp',
  );
  assert.equal(unlockTempRes.ok, true);
  assert.equal(unlockTempRes.deck.slides[0].blocks[0].shape.fillHex, '#EEEEEE');
  assert.equal(unlockTempRes.deck.slides[0].blocks[0].locked, true);

  const badPatch = applyPatch(deck, {
    op: 'block_patch',
    slideId: 'slide-1',
    blockId: 'blk-free-text',
    patch: { bbox: { x: 420, y: 40, w: -20, h: 100 } },
  });
  assert.equal(badPatch.ok, false);
  assert.ok(badPatch.diagnostics.some((d) => d.code === 'SCHEMA_RANGE'));
});
