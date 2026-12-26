import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CANVAS_16_9, IR_SCHEMA_VERSION } from '../src/types/ir.ts';
import { assertValidDeckIR, validateDeckIR } from '../src/core/ir-schema.ts';
import { ALL_LOCK_RESOLUTIONS, boxesOverlap } from '../src/core/lock-guard.ts';
import { applyPatch, applyPatches, resolveAndApplyPatch } from '../src/core/patch-engine.ts';
import { normalizeLatexFormula } from '../src/sidecar/compile-math.ts';
import { sanitizeSvgXml } from '../src/sidecar/compile-svg.ts';

function makeSciDeck() {
  return {
    schemaVersion: IR_SCHEMA_VERSION,
    deckId: 'deck-m2-sci',
    title: 'M2 Scientific Objects Deck',
    canvas: DEFAULT_CANVAS_16_9,
    slides: [
      {
        slideId: 'sci-s1',
        title: 'Ablation & Formula',
        backgroundHex: '#FFFFFF',
        speakerNotes: 'Initial speaker notes',
        blocks: [
          {
            blockId: 'blk-chart-locked',
            kind: 'chart',
            bbox: { x: 48, y: 80, w: 540, h: 320 },
            locked: true,
            chart: {
              chartKind: 'bar',
              title: 'Accuracy (%)',
              categories: ['Base', 'Ours-v1', 'Ours-v2'],
              series: [
                { name: 'Top-1', values: [76.2, 84.5, 91.8], colorHex: '#0F62FE' },
                { name: 'Top-5', values: [92.1, 95.6, 98.4], colorHex: '#198038' },
              ],
              showLegend: true,
              showDataLabels: false,
              xAxisTitle: 'Variant',
              yAxisTitle: 'Score',
              morphMode: 'native_progressive',
            },
          },
          {
            blockId: 'blk-math-free',
            kind: 'math',
            bbox: { x: 640, y: 80, w: 560, h: 140 },
            locked: false,
            math: { latex: '\\mathcal{L} = \\mathcal{L}_{ce} + \\lambda \\|W\\|_2^2', displayMode: true, fontSizePt: 20, colorHex: '#161616' },
          },
          {
            blockId: 'blk-svg-free',
            kind: 'svg',
            bbox: { x: 640, y: 260, w: 560, h: 180 },
            locked: false,
            svg: {
              svgXml: '<svg viewBox="0 0 200 80"><rect x="4" y="4" width="192" height="72" fill="#EDF5FF" stroke="#0F62FE"/></svg>',
              altText: 'Architecture block diagram',
            },
          },
          {
            blockId: 'blk-chart-free',
            kind: 'chart',
            bbox: { x: 48, y: 440, w: 540, h: 220 },
            locked: false,
            chart: {
              chartKind: 'line',
              title: 'Loss Curve',
              categories: ['E1', 'E2', 'E3'],
              series: [{ name: 'Train', values: [1.8, 0.9, 0.35], colorHex: '#8A3FFC' }],
              morphMode: 'static_vector_morph',
            },
          },
        ],
      },
      {
        slideId: 'sci-s2',
        title: 'Pie & Scatter',
        blocks: [
          {
            blockId: 'blk-pie', kind: 'chart', bbox: { x: 48, y: 80, w: 460, h: 300 }, locked: false,
            chart: { chartKind: 'pie', categories: ['Compute', 'IO', 'Sync'], series: [{ name: 'Share', values: [60, 25, 15] }] },
          },
          {
            blockId: 'blk-scatter', kind: 'chart', bbox: { x: 560, y: 80, w: 560, h: 300 }, locked: false,
            chart: { chartKind: 'scatter', categories: ['1', '2', '4', '8'], series: [{ name: 'Throughput', values: [120, 235, 450, 860] }] },
          },
        ],
      },
    ],
  };
}

test('ir-schema: accepts valid chart (all 4 kinds), math, and svg scientific blocks', () => {
  const deck = makeSciDeck();
  const res = validateDeckIR(deck);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.errors.length, 0);
  const validated = assertValidDeckIR(deck);
  assert.equal(validated.slides[0].blocks[0].chart?.chartKind, 'bar');
  assert.equal(validated.slides[1].blocks[0].chart?.chartKind, 'pie');
  assert.equal(validated.slides[1].blocks[1].chart?.chartKind, 'scatter');
});

test('ir-schema [negative]: rejects empty/mismatched chart series, empty LaTeX, and malicious SVG', () => {
  const badDeck = structuredClone(makeSciDeck());
  badDeck.slides[0].blocks = [
    {
      blockId: 'bad-chart-empty-series', kind: 'chart', bbox: { x: 20, y: 20, w: 300, h: 200 }, locked: false,
      chart: { chartKind: 'bar', categories: ['A', 'B'], series: [] },
    },
    {
      blockId: 'bad-chart-mismatch', kind: 'chart', bbox: { x: 340, y: 20, w: 300, h: 200 }, locked: false,
      chart: { chartKind: 'radar', categories: ['A', 'B', 'C'], series: [{ name: 'S1', values: [1, 2] }], morphMode: 'invalid_morph' },
    },
    {
      blockId: 'bad-chart-empty-cats', kind: 'chart', bbox: { x: 20, y: 240, w: 300, h: 200 }, locked: false,
      chart: { chartKind: 'line', categories: [], series: [{ name: 'S', values: [Number.NaN] }] },
    },
    {
      blockId: 'bad-math-empty', kind: 'math', bbox: { x: 340, y: 240, w: 300, h: 120 }, locked: false,
      math: { latex: '   ', fontSizePt: 0, colorHex: 'red' },
    },
    {
      blockId: 'bad-svg-script', kind: 'svg', bbox: { x: 660, y: 20, w: 300, h: 120 }, locked: false,
      svg: { svgXml: '<svg><script>alert(1)</script><rect width="10" height="10"/></svg>' },
    },
    {
      blockId: 'bad-svg-handler', kind: 'svg', bbox: { x: 660, y: 160, w: 300, h: 120 }, locked: false,
      svg: { svgXml: '<svg onload="evil()"><a href="javascript:void(0)">x</a></svg>' },
    },
    {
      blockId: 'bad-svg-no-root', kind: 'svg', bbox: { x: 660, y: 300, w: 300, h: 120 }, locked: false,
      svg: { svgXml: '<div>not an svg</div>' },
    },
  ];

  const res = validateDeckIR(badDeck);
  assert.equal(res.ok, false);
  const byBlock = (id) => res.errors.filter((e) => e.blockId === id).map((e) => e.code);

  assert.ok(byBlock('bad-chart-empty-series').includes('SCHEMA_REQUIRED'));
  assert.ok(byBlock('bad-chart-mismatch').includes('SCHEMA_RANGE'));
  assert.ok(byBlock('bad-chart-mismatch').includes('SCHEMA_ENUM'));
  assert.ok(byBlock('bad-chart-empty-cats').includes('SCHEMA_REQUIRED'));
  assert.ok(byBlock('bad-chart-empty-cats').includes('SCHEMA_TYPE'));
  assert.ok(byBlock('bad-math-empty').includes('SCHEMA_REQUIRED'));
  assert.ok(byBlock('bad-math-empty').includes('SCHEMA_RANGE'));
  assert.ok(byBlock('bad-math-empty').includes('SCHEMA_FORMAT'));
  assert.ok(byBlock('bad-svg-script').includes('SCHEMA_SECURITY'));
  assert.ok(byBlock('bad-svg-handler').includes('SCHEMA_SECURITY'));
  assert.ok(byBlock('bad-svg-no-root').includes('SCHEMA_FORMAT'));

  assert.throws(() => sanitizeSvgXml('<svg><script>x()</script></svg>'), /Unsafe SVG/);
  assert.throws(() => sanitizeSvgXml('<svg onclick="x()"></svg>'), /Unsafe SVG/);
  assert.throws(() => sanitizeSvgXml('<p>no svg</p>'), /missing <svg>/i);
  const normalizedSvg = sanitizeSvgXml('<svg><circle cx="10" cy="10" r="8"/></svg>', 240, 120);
  assert.match(normalizedSvg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(normalizedSvg, /viewBox="0 0 240 120"/);

  assert.equal(normalizeLatexFormula('$$a^2 + b^2 = c^2$$'), 'a^2 + b^2 = c^2');
  assert.equal(normalizeLatexFormula('\\(x_i\\)'), 'x_i');
  assert.equal(normalizeLatexFormula('\\[\\sum_i x_i\\]'), '\\sum_i x_i');
});

test('patch-engine: partial updates on chart/math/svg, slide_patch mutations & negative schema rollbacks', () => {
  const deck = makeSciDeck();

  const okRes = applyPatches(deck, [
    { op: 'block_patch', slideId: 'sci-s1', blockId: 'blk-chart-free', patch: { chart: { title: 'Convergence Loss', showDataLabels: true } } },
    { op: 'block_patch', slideId: 'sci-s1', blockId: 'blk-math-free', patch: { math: { fontSizePt: 24 } } },
    { op: 'block_patch', slideId: 'sci-s1', blockId: 'blk-svg-free', patch: { svg: { altText: 'Updated vector pipeline' } } },
    { op: 'slide_patch', slideId: 'sci-s1', patch: { title: 'Updated Ablation', speakerNotes: 'Emphasize 91.8% gain.', backgroundHex: '#FAFAFA' } },
  ]);

  assert.equal(okRes.ok, true, JSON.stringify(okRes.diagnostics));
  assert.equal(deck.slides[0].title, 'Ablation & Formula');
  assert.equal(deck.slides[0].blocks[3].chart.title, 'Loss Curve');

  const updatedSlide = okRes.deck.slides[0];
  assert.equal(updatedSlide.title, 'Updated Ablation');
  assert.equal(updatedSlide.speakerNotes, 'Emphasize 91.8% gain.');
  assert.equal(updatedSlide.backgroundHex, '#FAFAFA');
  assert.equal(updatedSlide.blocks[3].chart.title, 'Convergence Loss');
  assert.equal(updatedSlide.blocks[3].chart.showDataLabels, true);
  assert.deepEqual(updatedSlide.blocks[3].chart.categories, ['E1', 'E2', 'E3']);
  assert.equal(updatedSlide.blocks[1].math.fontSizePt, 24);
  assert.equal(updatedSlide.blocks[1].math.latex, deck.slides[0].blocks[1].math.latex);
  assert.equal(updatedSlide.blocks[2].svg.altText, 'Updated vector pipeline');
  assert.equal(updatedSlide.blocks[2].svg.svgXml, deck.slides[0].blocks[2].svg.svgXml);

  const cleared = applyPatch(okRes.deck, { op: 'slide_patch', slideId: 'sci-s1', patch: { speakerNotes: null, backgroundHex: null } });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.deck.slides[0].speakerNotes, undefined);
  assert.equal(cleared.deck.slides[0].backgroundHex, undefined);

  // Negative red-lights: invalid partial patches and missing slide must fail without mutating deck
  const badChart = applyPatch(deck, { op: 'block_patch', slideId: 'sci-s1', blockId: 'blk-chart-free', patch: { chart: { categories: ['OnlyOne'] } } });
  assert.equal(badChart.ok, false);
  assert.equal(badChart.deck, deck);
  assert.ok(badChart.diagnostics.some((d) => d.code === 'SCHEMA_RANGE'));

  const badSvg = applyPatch(deck, { op: 'block_patch', slideId: 'sci-s1', blockId: 'blk-svg-free', patch: { svg: { svgXml: '<svg><script>pwn()</script></svg>' } } });
  assert.equal(badSvg.ok, false);
  assert.ok(badSvg.diagnostics.some((d) => d.code === 'SCHEMA_SECURITY'));

  const badMath = applyPatch(deck, { op: 'block_patch', slideId: 'sci-s1', blockId: 'blk-math-free', patch: { math: { latex: '' } } });
  assert.equal(badMath.ok, false);
  assert.ok(badMath.diagnostics.some((d) => d.code === 'SCHEMA_REQUIRED'));

  const badSlide = applyPatch(deck, { op: 'slide_patch', slideId: 'sci-s1', patch: { backgroundHex: 'not-a-color' } });
  assert.equal(badSlide.ok, false);
  assert.ok(badSlide.diagnostics.some((d) => d.code === 'SCHEMA_FORMAT'));

  const missingSlide = applyPatch(deck, { op: 'slide_patch', slideId: 'no-such-slide', patch: { title: 'Ghost' } });
  assert.equal(missingSlide.ok, false);
  assert.ok(missingSlide.diagnostics.some((d) => d.code === 'SLIDE_NOT_FOUND'));
});

test('hard lock guard [negative]: blocks unauthorized edit/collision on locked chart & honors resolutions', () => {
  const deck = makeSciDeck();

  const illegalChartEdit = applyPatch(deck, {
    op: 'block_patch', slideId: 'sci-s1', blockId: 'blk-chart-locked', patch: { chart: { title: 'Tampered Title' } },
  });
  assert.equal(illegalChartEdit.ok, false);
  assert.equal(illegalChartEdit.deck, deck);
  assert.equal(illegalChartEdit.conflict?.code, 'LOCK_VIOLATION');
  assert.equal(illegalChartEdit.conflict?.reason, 'direct_edit');
  assert.equal(illegalChartEdit.conflict?.lockedBlockId, 'blk-chart-locked');
  assert.deepEqual(illegalChartEdit.conflict?.resolutions, ALL_LOCK_RESOLUTIONS);

  const atomicRollback = applyPatches(deck, [
    { op: 'slide_patch', slideId: 'sci-s1', patch: { title: 'Should Rollback' } },
    { op: 'block_patch', slideId: 'sci-s1', blockId: 'blk-chart-locked', patch: { chart: { showLegend: false } } },
  ]);
  assert.equal(atomicRollback.ok, false);
  assert.equal(atomicRollback.deck, deck);
  assert.equal(atomicRollback.deck.slides[0].title, 'Ablation & Formula');

  const encroachOp = { op: 'block_patch', slideId: 'sci-s1', blockId: 'blk-svg-free', patch: { bbox: { x: 400, y: 200, w: 400, h: 180 } } };
  const collision = applyPatch(deck, encroachOp);
  assert.equal(collision.ok, false);
  assert.equal(collision.conflict?.reason, 'layout_collision');
  assert.equal(collision.conflict?.lockedBlockId, 'blk-chart-locked');

  const shrunk = resolveAndApplyPatch(deck, encroachOp, 'shrink_target');
  assert.equal(shrunk.ok, true);
  assert.equal(boxesOverlap(shrunk.deck.slides[0].blocks[2].bbox, shrunk.deck.slides[0].blocks[0].bbox), false);

  const tempUnlock = resolveAndApplyPatch(
    deck,
    { op: 'block_patch', slideId: 'sci-s1', blockId: 'blk-chart-locked', patch: { chart: { title: 'Approved Edit' } } },
    'unlock_temp',
  );
  assert.equal(tempUnlock.ok, true);
  assert.equal(tempUnlock.deck.slides[0].blocks[0].chart.title, 'Approved Edit');
  assert.equal(tempUnlock.deck.slides[0].blocks[0].locked, true);
});
