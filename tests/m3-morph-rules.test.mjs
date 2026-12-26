import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CANVAS_16_9, IR_SCHEMA_VERSION } from '../src/types/ir.ts';
import { validateDeckIR } from '../src/core/ir-schema.ts';
import { applyPatch, applyPatches } from '../src/core/patch-engine.ts';
import {
  classifyBlockMorphTier,
  decomposeChartToVectorBlocks,
  DEFAULT_MORPH_DURATION_MS,
  planDeckMorph,
} from '../src/ooxml/morph-flatten.ts';

function makeMorphTestDeck() {
  return {
    schemaVersion: IR_SCHEMA_VERSION,
    deckId: 'deck-m3-morph-rules',
    title: 'M3 Tiered Morph Flattening Contract',
    canvas: DEFAULT_CANVAS_16_9,
    slides: [
      {
        slideId: 's1',
        title: 'Baseline Architecture',
        morphDurationMs: 650,
        targetHost: 'ppt365',
        blocks: [
          {
            blockId: 'card_bound_s1',
            kind: 'card',
            bbox: { x: 48, y: 80, w: 360, h: 220 },
            locked: false,
            morphId: 'kpi-card',
            partRole: 'frame',
            shape: { preset: 'roundRect', fillHex: '#F4F4F4', strokeHex: '#D9D9D9' },
            children: [
              {
                blockId: 'card_bound_s1_title',
                kind: 'text',
                bbox: { x: 64, y: 96, w: 320, h: 48 },
                locked: false,
                partRole: 'title',
                text: { value: 'Top-1 Accuracy', fontFamily: 'Microsoft YaHei', fontSizePt: 18, bold: true },
              },
              {
                blockId: 'card_bound_s1_metric',
                kind: 'text',
                bbox: { x: 64, y: 160, w: 320, h: 64 },
                locked: false,
                partRole: 'metric',
                text: { value: '84.9%', fontFamily: 'Arial', fontSizePt: 26, bold: true },
              },
            ],
          },
          {
            blockId: 'card_unbound_s1',
            kind: 'card',
            bbox: { x: 48, y: 330, w: 360, h: 160 },
            locked: false,
            shape: { preset: 'rect', fillHex: '#FFFFFF', strokeHex: '#E0E0E0' },
            children: [
              {
                blockId: 'card_unbound_s1_note',
                kind: 'text',
                bbox: { x: 64, y: 348, w: 320, h: 100 },
                locked: false,
                text: { value: 'Unbound card stays grouped', fontFamily: 'Microsoft YaHei', fontSizePt: 14 },
              },
            ],
          },
          {
            blockId: 'chart_native_s1',
            kind: 'chart',
            bbox: { x: 440, y: 80, w: 380, h: 220 },
            locked: false,
            morphId: 'native-chart-forbidden',
            chart: {
              chartKind: 'bar',
              title: 'Native Chart',
              categories: ['A', 'B'],
              series: [{ name: 'S1', values: [70, 82], colorHex: '#0F62FE' }],
              morphMode: 'native_progressive',
            },
          },
          {
            blockId: 'chart_vec_s1',
            kind: 'chart',
            bbox: { x: 440, y: 330, w: 380, h: 220 },
            locked: false,
            morphId: 'vec-ablation',
            chart: {
              chartKind: 'bar',
              title: 'Vector Morph Ablation',
              categories: ['Base', 'Ours'],
              series: [{ name: 'F1', values: [72, 91], colorHex: '#198038' }],
              morphMode: 'static_vector_morph',
            },
          },
          {
            blockId: 'math_omml_s1',
            kind: 'math',
            bbox: { x: 860, y: 80, w: 360, h: 120 },
            locked: false,
            morphId: 'omml-forbidden',
            math: { latex: 'E = mc^2', displayMode: true, fontSizePt: 18 },
          },
          {
            blockId: 'table_s1',
            kind: 'table',
            bbox: { x: 860, y: 230, w: 360, h: 160 },
            locked: false,
            morphId: 'tbl-compare',
            table: { headers: ['Model', 'Score'], rows: [['v1', '82']], fontFamily: 'Microsoft YaHei', fontSizePt: 12 },
          },
          {
            blockId: 'orphan_s1',
            kind: 'shape',
            bbox: { x: 860, y: 420, w: 180, h: 64 },
            locked: false,
            morphId: 'orphan-only-s1',
            morphEnter: 'ghost',
            shape: { preset: 'roundRect', fillHex: '#EDF5FF' },
          },
        ],
      },
      {
        slideId: 's2',
        title: 'Zoomed Metrics & Ghost Entry',
        morphDurationMs: 900,
        targetHost: 'ppt365',
        blocks: [
          {
            blockId: 'card_bound_s2',
            kind: 'card',
            bbox: { x: 48, y: 60, w: 520, h: 280 },
            locked: false,
            morphId: 'kpi-card',
            partRole: 'frame',
            shape: { preset: 'roundRect', fillHex: '#EDF5FF', strokeHex: '#0F62FE' },
            children: [
              {
                blockId: 'card_bound_s2_title',
                kind: 'text',
                bbox: { x: 72, y: 80, w: 460, h: 52 },
                locked: false,
                partRole: 'title',
                text: { value: 'Top-1 Accuracy (Final)', fontFamily: 'Microsoft YaHei', fontSizePt: 22, bold: true },
              },
              {
                blockId: 'card_bound_s2_metric',
                kind: 'text',
                bbox: { x: 72, y: 150, w: 460, h: 80 },
                locked: false,
                partRole: 'metric',
                text: { value: '91.7%', fontFamily: 'Arial', fontSizePt: 34, bold: true },
              },
            ],
          },
          {
            blockId: 'chart_vec_s2',
            kind: 'chart',
            bbox: { x: 600, y: 60, w: 620, h: 280 },
            locked: false,
            morphId: 'vec-ablation',
            chart: {
              chartKind: 'bar',
              title: 'Vector Morph Ablation',
              categories: ['Base', 'Ours'],
              series: [{ name: 'F1', values: [72, 95], colorHex: '#198038' }],
              morphMode: 'static_vector_morph',
            },
          },
          {
            blockId: 'ghost_entry_s2',
            kind: 'shape',
            bbox: { x: 600, y: 380, w: 420, h: 120 },
            locked: false,
            morphId: 'new-callout',
            morphEnter: 'ghost',
            shape: { preset: 'roundRect', fillHex: '#DEFBE6', strokeHex: '#198038' },
          },
          {
            blockId: 'plain_new_s2',
            kind: 'text',
            bbox: { x: 48, y: 380, w: 420, h: 100 },
            locked: false,
            morphId: 'orphan-no-ghost',
            morphEnter: 'none',
            text: { value: 'Does not spawn ghost on s1', fontFamily: 'Microsoft YaHei', fontSizePt: 14 },
          },
        ],
      },
    ],
  };
}

test('morph-flatten: classifies Tier-1/2/3 accurately and decomposes static_vector_morph charts across kinds', () => {
  const deck = makeMorphTestDeck();
  const s1Blocks = deck.slides[0].blocks;

  assert.equal(classifyBlockMorphTier(s1Blocks[0]).tier, 'tier1_native'); // bound card
  assert.equal(classifyBlockMorphTier(s1Blocks[2]).tier, 'tier3_unsupported'); // default native_progressive chart
  assert.equal(classifyBlockMorphTier(s1Blocks[3]).tier, 'tier1_native'); // explicit static_vector_morph chart
  assert.equal(classifyBlockMorphTier(s1Blocks[4]).tier, 'tier3_unsupported'); // OMML math
  assert.equal(classifyBlockMorphTier(s1Blocks[5]).tier, 'tier2_degraded'); // table

  // Explicit static_vector_morph chart decomposition for bar, line, and pie
  const barPrims = decomposeChartToVectorBlocks(s1Blocks[3]);
  assert.equal(barPrims.length, 4); // frame + title + 2 bars
  assert.equal(barPrims[0].blockId, 'chart_vec_s1');
  assert.equal(barPrims[0].partRole, 'frame');
  assert.ok(barPrims.every((b) => b.kind !== 'chart'));
  assert.deepEqual(barPrims.map((b) => b.partRole), ['frame', 'title', 'bar_s0_c0', 'bar_s0_c1']);

  const lineChart = {
    blockId: 'blk_line', kind: 'chart', bbox: { x: 40, y: 40, w: 400, h: 200 }, locked: false, morphId: 'ln',
    chart: { chartKind: 'line', categories: ['T1', 'T2', 'T3'], series: [{ name: 'P', values: [1, 2, 3] }], morphMode: 'static_vector_morph' },
  };
  const linePrims = decomposeChartToVectorBlocks(lineChart);
  assert.equal(linePrims.filter((p) => p.partRole?.startsWith('pt_s0_')).length, 3);

  const pieChart = {
    blockId: 'blk_pie', kind: 'chart', bbox: { x: 40, y: 40, w: 400, h: 200 }, locked: false, morphId: 'pi',
    chart: { chartKind: 'pie', categories: ['X', 'Y'], series: [{ name: 'Ratio', values: [60, 40] }], morphMode: 'static_vector_morph' },
  };
  const piePrims = decomposeChartToVectorBlocks(pieChart);
  assert.equal(piePrims.filter((p) => p.partRole?.startsWith('slice_s0_')).length, 2);
});

test('morph-flatten: selective card flattening, Tier-3 whitelist rejection, ghost planning & orphan detection', () => {
  const deck = makeMorphTestDeck();
  const plan = planDeckMorph(deck);

  // 1. Bound cards flattened preserving parentBlockId & !!<morphId>__<partRole>; unbound card untouched
  assert.deepEqual(plan.flattenedCardIds, ['card_bound_s1', 'card_bound_s2']);
  assert.deepEqual(plan.unflattenedCardIds, ['card_unbound_s1']);
  assert.equal(plan.parentByFlattenedBlockId.get('card_bound_s1_title'), 'card_bound_s1');
  assert.equal(plan.parentByFlattenedBlockId.get('card_bound_s1_metric'), 'card_bound_s1');
  assert.equal(plan.parentByFlattenedBlockId.get('card_bound_s2_title'), 'card_bound_s2');

  const compiledS1 = plan.compiledDeck.slides[0];
  assert.ok(compiledS1.blocks.some((b) => b.blockId === 'card_bound_s1' && b.kind === 'shape' && !b.children));
  assert.ok(compiledS1.blocks.some((b) => b.blockId === 'card_bound_s1_title' && b.kind === 'text'));
  const unboundCompiled = compiledS1.blocks.find((b) => b.blockId === 'card_unbound_s1');
  assert.equal(unboundCompiled?.kind, 'card');
  assert.equal(unboundCompiled?.children?.length, 1);

  const wl1 = plan.whitelistBySlide.get(1);
  const wl2 = plan.whitelistBySlide.get(2);
  assert.ok(wl1 && wl2);
  assert.equal(wl1.get('card_bound_s1'), '!!kpi-card__frame');
  assert.equal(wl1.get('card_bound_s1_title'), '!!kpi-card__title');
  assert.equal(wl1.get('card_bound_s1_metric'), '!!kpi-card__metric');
  assert.equal(wl2.get('card_bound_s2'), '!!kpi-card__frame');
  assert.equal(wl2.get('card_bound_s2_title'), '!!kpi-card__title');

  // 2. Negative red-lights: Tier-3 native_progressive Chart & OMML math strictly refused !! whitelist
  assert.equal(wl1.has('chart_native_s1'), false, 'Default native_progressive chart must NOT enter !! whitelist');
  assert.equal(wl1.has('math_omml_s1'), false, 'OMML math block must NOT enter !! whitelist');
  assert.equal(compiledS1.blocks.find((b) => b.blockId === 'chart_native_s1')?.kind, 'chart');
  assert.ok(plan.diagnostics.some((d) => d.code === 'MORPH_TIER3_CHART_NATIVE' && d.blockId === 'chart_native_s1'));
  assert.ok(plan.diagnostics.some((d) => d.code === 'MORPH_TIER3_OMML_FORBIDDEN' && d.blockId === 'math_omml_s1'));
  assert.ok(plan.diagnostics.some((d) => d.code === 'MORPH_TIER2_DEGRADED' && d.blockId === 'table_s1'));

  // 3. Explicit static_vector_morph chart decomposed into Tier-1 whitelisted primitives
  assert.deepEqual(plan.vectorMorphChartIds, ['chart_vec_s1', 'chart_vec_s2']);
  assert.equal(wl1.get('chart_vec_s1'), '!!vec-ablation__frame');
  assert.ok([...wl1.values()].includes('!!vec-ablation__bar_s0_c0'));
  assert.ok([...wl1.values()].includes('!!vec-ablation__bar_s0_c1'));
  assert.equal(compiledS1.blocks.some((b) => b.blockId === 'chart_vec_s1' && b.kind === 'chart'), false);

  // 4. On-demand Ghost anchor planned on slide 1 ONLY for morphEnter === 'ghost' on slide 2 (not slide 1 or 'none')
  assert.equal(plan.ghosts.length, 1);
  const ghost = plan.ghosts[0];
  assert.equal(ghost.slideNumber, 1);
  assert.equal(ghost.targetSlideId, 's2');
  assert.equal(ghost.targetBlockId, 'ghost_entry_s2');
  assert.equal(ghost.morphName, '!!new-callout');
  assert.equal(wl1.get(ghost.ghostBlockId), '!!new-callout');
  assert.ok(ghost.bbox.x >= 0 && ghost.bbox.y >= 0);
  assert.ok(ghost.bbox.x + ghost.bbox.w <= deck.canvas.widthPx);
  assert.ok(ghost.bbox.y + ghost.bbox.h <= deck.canvas.heightPx);

  // 5. Morph transition enabled on slide 2 with explicit duration; slide 1 stays false
  assert.deepEqual(plan.morphSlideNumbers, [2]);
  assert.equal(plan.slides[0].enableMorphTransition, false);
  assert.equal(plan.slides[1].enableMorphTransition, true);
  assert.equal(plan.slides[1].morphDurationMs, 900);

  // 6. Orphan detection: single-slide unpaired IDs flagged; ghost-paired 'new-callout' NOT orphan
  assert.ok(plan.orphanMorphIds.includes('orphan-only-s1'));
  assert.ok(plan.orphanMorphIds.includes('orphan-no-ghost'));
  assert.equal(plan.orphanMorphIds.includes('new-callout'), false);
  assert.equal(plan.orphanMorphIds.includes('kpi-card'), false);
  assert.ok(plan.diagnostics.some((d) => d.code === 'MORPH_ORPHAN_ID' && d.blockId === 'orphan_s1'));

  // Default duration fallback when morphDurationMs omitted
  const minimalDeck = {
    schemaVersion: IR_SCHEMA_VERSION, deckId: 'min', title: 'Min', canvas: DEFAULT_CANVAS_16_9,
    slides: [{ slideId: 'x1', blocks: [] }],
  };
  assert.equal(planDeckMorph(minimalDeck).slides[0].morphDurationMs, DEFAULT_MORPH_DURATION_MS);
});

test('ir-schema & patch-engine: M3 fields morphEnter/morphDurationMs/targetHost pass-through, clear & negative red-lights', () => {
  const deck = makeMorphTestDeck();
  assert.equal(validateDeckIR(deck).ok, true);

  // Positive: patch and clear all 3 M3 fields via applyPatches
  const patched = applyPatches(deck, [
    { op: 'block_patch', slideId: 's2', blockId: 'plain_new_s2', patch: { morphEnter: 'ghost' } },
    { op: 'slide_patch', slideId: 's1', patch: { morphDurationMs: 1200, targetHost: 'wps' } },
  ]);
  assert.equal(patched.ok, true, JSON.stringify(patched.diagnostics));
  assert.equal(patched.deck.slides[1].blocks[3].morphEnter, 'ghost');
  assert.equal(patched.deck.slides[0].morphDurationMs, 1200);
  assert.equal(patched.deck.slides[0].targetHost, 'wps');

  const cleared = applyPatches(patched.deck, [
    { op: 'block_patch', slideId: 's2', blockId: 'plain_new_s2', patch: { morphEnter: null } },
    { op: 'slide_patch', slideId: 's1', patch: { morphDurationMs: null, targetHost: null } },
  ]);
  assert.equal(cleared.ok, true, JSON.stringify(cleared.diagnostics));
  assert.equal(cleared.deck.slides[1].blocks[3].morphEnter, undefined);
  assert.equal(cleared.deck.slides[0].morphDurationMs, undefined);
  assert.equal(cleared.deck.slides[0].targetHost, undefined);

  // Negative red-lights: invalid enum / out-of-range duration must fail cleanly without mutating deck
  const badEnter = applyPatch(deck, {
    op: 'block_patch', slideId: 's2', blockId: 'plain_new_s2', patch: { morphEnter: 'fly_in' },
  });
  assert.equal(badEnter.ok, false);
  assert.equal(badEnter.deck, deck);
  assert.ok(badEnter.diagnostics.some((d) => d.code === 'SCHEMA_ENUM'));

  for (const invalidDur of [0, -250, 60001]) {
    const badDur = applyPatch(deck, {
      op: 'slide_patch', slideId: 's1', patch: { morphDurationMs: invalidDur },
    });
    assert.equal(badDur.ok, false, `Expected duration ${invalidDur} to be rejected`);
    assert.equal(badDur.deck, deck);
    assert.ok(badDur.diagnostics.some((d) => d.code === 'SCHEMA_RANGE'));
  }

  const badHost = applyPatch(deck, {
    op: 'slide_patch', slideId: 's1', patch: { targetHost: 'keynote' },
  });
  assert.equal(badHost.ok, false);
  assert.equal(badHost.deck, deck);
  assert.ok(badHost.diagnostics.some((d) => d.code === 'SCHEMA_ENUM'));
});
