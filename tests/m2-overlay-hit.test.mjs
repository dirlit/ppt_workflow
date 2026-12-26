import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CANVAS_16_9 } from '../src/types/ir.ts';
import {
  bboxesIntersect,
  buildBreadcrumbs,
  buildOverlayNodes,
  computeChangedBlockIds,
  computeUnionBBox,
  createEmptySelection,
  normalizeRect,
  pointInBBox,
  resolveHoldToPeek,
  selectByMarquee,
  selectOnAltClick,
  selectOnClick,
  selectOnDoubleClick,
} from '../src/ui/overlay-hit.ts';

function makeHierarchySlide() {
  return {
    slideId: 'slide-hit',
    title: 'Overlay Hit Test Slide',
    blocks: [
      {
        blockId: 'card-main',
        kind: 'card',
        bbox: { x: 40, y: 40, w: 300, h: 200 },
        locked: true,
        partRole: 'panel',
        shape: { preset: 'roundRect', fillHex: '#F4F4F4' },
        children: [
          {
            blockId: 'child-title',
            kind: 'text',
            bbox: { x: 60, y: 60, w: 220, h: 50 },
            locked: false,
            partRole: 'title',
            text: { value: 'Main Title', fontFamily: 'Microsoft YaHei', fontSizePt: 18 },
          },
          {
            blockId: 'subcard-group',
            kind: 'card',
            bbox: { x: 60, y: 130, w: 260, h: 120 },
            locked: false,
            shape: { preset: 'rect', fillHex: '#FFFFFF' },
            children: [
              {
                // Extends right to x=400 and down to y=290, expanding card-main Union BBox!
                blockId: 'leaf-metric',
                kind: 'text',
                bbox: { x: 180, y: 170, w: 220, h: 120 },
                locked: false,
                partRole: 'metric',
                text: { value: '99.1%', fontFamily: 'Arial', fontSizePt: 20 },
              },
            ],
          },
        ],
      },
      {
        blockId: 'layer-bottom',
        kind: 'shape',
        bbox: { x: 520, y: 100, w: 260, h: 180 },
        locked: false,
        shape: { preset: 'rect', fillHex: '#E0E0E0' },
      },
      {
        blockId: 'layer-mid',
        kind: 'shape',
        bbox: { x: 560, y: 120, w: 260, h: 180 },
        locked: false,
        shape: { preset: 'rect', fillHex: '#C6C6C6' },
      },
      {
        blockId: 'layer-top',
        kind: 'shape',
        bbox: { x: 600, y: 140, w: 260, h: 180 },
        locked: false,
        shape: { preset: 'rect', fillHex: '#0F62FE' },
      },
      {
        blockId: 'far-box',
        kind: 'text',
        bbox: { x: 980, y: 500, w: 220, h: 120 },
        locked: false,
        text: { value: 'Isolated Block', fontFamily: 'Arial', fontSizePt: 14 },
      },
    ],
  };
}

test('overlay-hit geometry primitives: positive & negative boundary cases', () => {
  assert.equal(computeUnionBBox([]), null);
  assert.deepEqual(
    computeUnionBBox([
      { x: 100, y: 50, w: 80, h: 40 },
      { x: 60, y: 20, w: 50, h: 120 },
    ]),
    { x: 60, y: 20, w: 120, h: 120 },
  );

  // Reverse drag normalization (end < start)
  assert.deepEqual(normalizeRect({ x: 300, y: 250 }, { x: 100, y: 50 }), {
    x: 100, y: 50, w: 200, h: 200,
  });

  const box = { x: 10, y: 20, w: 100, h: 50 };
  assert.equal(pointInBBox({ x: 10, y: 20 }, box), true);
  assert.equal(pointInBBox({ x: 110, y: 70 }, box), true);
  assert.equal(pointInBBox({ x: 111, y: 40 }, box), false);
  assert.equal(pointInBBox({ x: 50, y: 19 }, box), false);

  assert.equal(bboxesIntersect({ x: 0, y: 0, w: 50, h: 50 }, { x: 49, y: 49, w: 50, h: 50 }), true);
  // Touching edge only (strict overlap required) and disjoint boxes must be false
  assert.equal(bboxesIntersect({ x: 0, y: 0, w: 50, h: 50 }, { x: 50, y: 0, w: 50, h: 50 }), false);
  assert.equal(bboxesIntersect({ x: 0, y: 0, w: 50, h: 50 }, { x: 200, y: 200, w: 50, h: 50 }), false);
});

test('buildOverlayNodes: aggregates parent Union BBox across descendants & measured entries', () => {
  const slide = makeHierarchySlide();
  const nodes = buildOverlayNodes(slide.blocks);
  const byId = new Map(nodes.map((n) => [n.blockId, n]));

  const card = byId.get('card-main');
  const subcard = byId.get('subcard-group');
  const leaf = byId.get('leaf-metric');
  assert.ok(card && subcard && leaf);

  assert.deepEqual(card.ownBBox, { x: 40, y: 40, w: 300, h: 200 });
  // Union of card(40..340, 40..240), subcard(60..320, 130..250), leaf(180..400, 170..290)
  assert.deepEqual(card.bbox, { x: 40, y: 40, w: 360, h: 250 });
  assert.deepEqual(subcard.bbox, { x: 60, y: 130, w: 340, h: 160 });
  assert.equal(card.hasChildren, true);
  assert.equal(leaf.hasChildren, false);
  assert.deepEqual(leaf.ancestorIds, ['card-main', 'subcard-group']);
  assert.equal(leaf.depth, 2);

  // Measured normalized bboxes (0..1) override ownBBox and bubble up to parent union
  const measuredNodes = buildOverlayNodes(
    slide.blocks,
    [{
      blockId: 'leaf-metric',
      shapeName: 'leaf',
      slideIndex: 0,
      norm: { x: 0.25, y: 0.5, w: 0.25, h: 0.25 }, // 320..640, 360..540 on 1280x720
    }],
    DEFAULT_CANVAS_16_9,
  );
  const measuredCard = measuredNodes.find((n) => n.blockId === 'card-main');
  const measuredLeaf = measuredNodes.find((n) => n.blockId === 'leaf-metric');
  assert.deepEqual(measuredLeaf?.ownBBox, { x: 320, y: 360, w: 320, h: 180 });
  assert.deepEqual(measuredCard?.bbox, { x: 40, y: 40, w: 600, h: 500 });
});

test('selectOnClick & selectOnDoubleClick: top-level card selection, two-level drill-down, breadcrumbs & red-lights', () => {
  const nodes = buildOverlayNodes(makeHierarchySlide().blocks);

  // Single click inside child-title picks parent card-main (not child!)
  const s1 = selectOnClick(nodes, { x: 100, y: 80 });
  assert.deepEqual(s1.selectedBlockIds, ['card-main']);
  assert.equal(s1.activeBlockId, 'card-main');
  assert.equal(s1.drillParentId, null);
  assert.equal(s1.breadcrumbs.length, 1);
  assert.equal(s1.breadcrumbs[0].locked, true);

  // Single click inside leaf overflow region (x=370, y=270) still hits card-main via Union BBox!
  const sUnion = selectOnClick(nodes, { x: 370, y: 270 });
  assert.equal(sUnion.activeBlockId, 'card-main');

  // Double-click over child-title drills into card-main -> child-title
  const d1 = selectOnDoubleClick(nodes, { x: 100, y: 80 }, s1);
  assert.equal(d1.activeBlockId, 'child-title');
  assert.equal(d1.drillParentId, 'card-main');
  assert.deepEqual(d1.breadcrumbs.map((b) => b.blockId), ['card-main', 'child-title']);

  // Single click on sibling subcard-group while drilled in switches sibling within card-main
  const sSibling = selectOnClick(nodes, { x: 200, y: 200 }, d1);
  assert.equal(sSibling.activeBlockId, 'subcard-group');
  assert.equal(sSibling.drillParentId, 'card-main');

  // Second double-click drills deeper into subcard-group -> leaf-metric (3-level breadcrumbs)
  const d2 = selectOnDoubleClick(nodes, { x: 220, y: 220 }, sSibling);
  assert.equal(d2.activeBlockId, 'leaf-metric');
  assert.equal(d2.drillParentId, 'subcard-group');
  assert.deepEqual(d2.breadcrumbs.map((b) => b.blockId), ['card-main', 'subcard-group', 'leaf-metric']);

  // Negative red-lights: clicking / double-clicking empty canvas clears selection; unknown breadcrumb -> []
  const emptyClick = selectOnClick(nodes, { x: 1250, y: 700 }, d2);
  assert.deepEqual(emptyClick, createEmptySelection());
  const emptyDbl = selectOnDoubleClick(nodes, { x: 1250, y: 700 }, d2);
  assert.deepEqual(emptyDbl, createEmptySelection());
  assert.deepEqual(buildBreadcrumbs(nodes, 'nonexistent-id'), []);

  // Double-clicking a leaf without children does not invent a drillParentId
  const leafDbl = selectOnDoubleClick(nodes, { x: 1050, y: 550 });
  assert.equal(leafDbl.activeBlockId, 'far-box');
  assert.equal(leafDbl.drillParentId, null);
});

test('selectOnAltClick: penetrates overlapping layers cyclically and handles empty space', () => {
  const nodes = buildOverlayNodes(makeHierarchySlide().blocks);
  const overlapPt = { x: 650, y: 180 }; // Hits layer-bottom, layer-mid, layer-top

  // Normal single click picks topmost layer-top
  const s0 = selectOnClick(nodes, overlapPt);
  assert.equal(s0.activeBlockId, 'layer-top');

  // Alt+Click cycles top -> mid -> bottom -> wrap back to top
  const a1 = selectOnAltClick(nodes, overlapPt, s0);
  assert.equal(a1.activeBlockId, 'layer-mid');
  const a2 = selectOnAltClick(nodes, overlapPt, a1);
  assert.equal(a2.activeBlockId, 'layer-bottom');
  const a3 = selectOnAltClick(nodes, overlapPt, a2);
  assert.equal(a3.activeBlockId, 'layer-top');

  // Alt+Click on card + child stack where only 1 top-level node matches penetrates child <-> parent
  const p0 = selectOnAltClick(nodes, { x: 100, y: 80 }, createEmptySelection());
  assert.equal(p0.activeBlockId, 'child-title');
  const p1 = selectOnAltClick(nodes, { x: 100, y: 80 }, p0);
  assert.equal(p1.activeBlockId, 'card-main');

  // Negative red-light: Alt+Click in empty space clears selection
  assert.deepEqual(selectOnAltClick(nodes, { x: 5, y: 5 }, a1), createEmptySelection());
});

test('selectByMarquee: forward/reverse drag intersection, drill-scope isolation & empty miss', () => {
  const nodes = buildOverlayNodes(makeHierarchySlide().blocks);

  // Forward marquee intersecting layer-bottom, layer-mid, layer-top (excluding card-main & far-box)
  const mFwd = selectByMarquee(nodes, { x: 510, y: 90 }, { x: 700, y: 200 });
  assert.deepEqual(mFwd.selectedBlockIds, ['layer-bottom', 'layer-mid', 'layer-top']);
  assert.equal(mFwd.activeBlockId, 'layer-top');

  // Reverse drag (bottom-right -> top-left) produces identical result
  const mRev = selectByMarquee(nodes, { x: 700, y: 200 }, { x: 510, y: 90 });
  assert.deepEqual(mRev.selectedBlockIds, mFwd.selectedBlockIds);

  // Scoped marquee while drilled into card-main only selects direct children of card-main
  const drilled = selectOnDoubleClick(nodes, { x: 100, y: 80 });
  const mScoped = selectByMarquee(nodes, { x: 50, y: 50 }, { x: 350, y: 250 }, drilled);
  assert.deepEqual(mScoped.selectedBlockIds, ['child-title', 'subcard-group']);
  assert.equal(mScoped.drillParentId, 'card-main');

  // Negative red-light: empty-area marquee yields empty selection
  assert.deepEqual(selectByMarquee(nodes, { x: 10, y: 650 }, { x: 100, y: 710 }), createEmptySelection());
});

test('computeChangedBlockIds & resolveHoldToPeek: frame swap, changed block list & null-frame red-light', () => {
  const beforeSlide = makeHierarchySlide();
  const afterSlide = structuredClone(beforeSlide);
  // Modify child-title, remove far-box, add brand-new block
  afterSlide.blocks[0].children[0].text.value = 'Updated Title';
  afterSlide.blocks = afterSlide.blocks.filter((b) => b.blockId !== 'far-box');
  afterSlide.blocks.push({
    blockId: 'added-chart',
    kind: 'shape',
    bbox: { x: 900, y: 40, w: 200, h: 120 },
    locked: false,
    shape: { preset: 'rect', fillHex: '#198038' },
  });

  const changedIds = computeChangedBlockIds(beforeSlide, afterSlide);
  assert.deepEqual(changedIds, ['added-chart', 'child-title', 'far-box']);

  // Unchanged slides produce empty diff
  assert.deepEqual(computeChangedBlockIds(beforeSlide, structuredClone(beforeSlide)), []);

  const nodes = buildOverlayNodes(afterSlide.blocks);
  const currentFrame = { slideId: 'slide-hit', html: '<html>after</html>' };
  const previousFrame = { slideId: 'slide-hit', html: '<html>before</html>', snapshotId: 'snap-1' };

  // Active Hold-to-Peek swaps to previousFrame and maps changedNodes
  const peeking = resolveHoldToPeek({
    isPeeking: true,
    currentFrame,
    previousFrame,
    changedBlockIds: ['child-title', 'added-chart', 'child-title'],
    nodes,
  });
  assert.equal(peeking.isPeeking, true);
  assert.equal(peeking.activeFrame, previousFrame);
  assert.deepEqual(peeking.changedBlockIds, ['added-chart', 'child-title']);
  assert.deepEqual(peeking.changedNodes.map((n) => n.blockId).sort(), ['added-chart', 'child-title']);

  // Released Hold-to-Peek restores currentFrame
  const idle = resolveHoldToPeek({
    isPeeking: false,
    currentFrame,
    previousFrame,
    changedBlockIds: ['child-title'],
    nodes,
  });
  assert.equal(idle.isPeeking, false);
  assert.equal(idle.activeFrame, currentFrame);

  // Negative red-light: peeking with null previousFrame safely stays on currentFrame
  const noPrev = resolveHoldToPeek({
    isPeeking: true,
    currentFrame,
    previousFrame: null,
    changedBlockIds: ['child-title'],
    nodes,
  });
  assert.equal(noPrev.isPeeking, false);
  assert.equal(noPrev.activeFrame, currentFrame);
});
