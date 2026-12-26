import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CANVAS_16_9, IR_SCHEMA_VERSION } from '../src/types/ir.ts';
import {
  SfntParseError,
  clearFontCache,
  findSystemFontPath,
  getLineHeightPx,
  isCffFontBuffer,
  loadSfntFont,
  measureCharAdvancePx,
  measureTextWidthPx,
  parseSfntBuffer,
} from '../src/core/sfnt-metrics.ts';
import {
  POWERPOINT_SAFETY_MARGIN,
  lintDeckLayout,
  wrapMixedText,
} from '../src/core/layout-lint.ts';
import { lintDeck } from '../src/core/compiler.ts';

function makeDeckWithBlocks(blocks) {
  return {
    schemaVersion: IR_SCHEMA_VERSION,
    deckId: 'deck-sfnt-lint',
    title: 'SFNT & Layout Lint Test',
    canvas: DEFAULT_CANVAS_16_9,
    slides: [{ slideId: 'slide-1', blocks }],
  };
}

test('sfnt-metrics: parses real Windows TrueType (.ttc & .ttf) tables and measures mixed CJK/English widths', () => {
  clearFontCache();
  const yaheiPath = findSystemFontPath('Microsoft YaHei');
  const arialPath = findSystemFontPath('Arial');
  assert.ok(yaheiPath, 'Expected Microsoft YaHei font on Windows');
  assert.ok(arialPath, 'Expected Arial font on Windows');

  const yahei = loadSfntFont(yaheiPath);
  assert.equal(yahei.sfntVersion, 'TTC');
  assert.equal(yahei.isCffOtf, false);
  assert.equal(yahei.hasParsedTables, true);
  assert.ok(yahei.unitsPerEm >= 256);
  assert.ok(yahei.numGlyphs > 5000, `Expected CJK glyph count, got ${yahei.numGlyphs}`);
  assert.ok(yahei.getGlyphId('中'.codePointAt(0)) > 0, 'CJK glyph "中" must resolve via cmap');
  assert.ok(yahei.getGlyphId('排'.codePointAt(0)) > 0, 'CJK glyph "排" must resolve via cmap');

  const arial = loadSfntFont(arialPath);
  assert.equal(arial.sfntVersion, 'TTF');
  assert.equal(arial.isCffOtf, false);
  assert.equal(arial.hasParsedTables, true);
  assert.equal(isCffFontBuffer(readFileSync(arialPath)), false);

  // Proportional width sanity on real Arial TrueType metrics
  const wWidth = measureCharAdvancePx(arial, 'W'.codePointAt(0), 20);
  const iWidth = measureCharAdvancePx(arial, 'i'.codePointAt(0), 20);
  assert.ok(wWidth > iWidth * 2, `Expected 'W' (${wWidth}) > 2x 'i' (${iWidth})`);

  // Mixed CJK/English width additivity and linear scaling on real Microsoft YaHei
  const sample = '数据看板 Architecture 2026 指标对比';
  const w16 = measureTextWidthPx(yahei, sample, 16);
  const w32 = measureTextWidthPx(yahei, sample, 32);
  assert.ok(w16 > 150, `Unexpected narrow mixed text width: ${w16}`);
  assert.ok(Math.abs(w32 - w16 * 2) < 1e-6, 'Font metrics must scale linearly with fontSizePx');

  const cjkCharW = measureCharAdvancePx(yahei, '数'.codePointAt(0), 16);
  const latinNarrowW = measureCharAdvancePx(yahei, 'i'.codePointAt(0), 16);
  assert.ok(cjkCharW > latinNarrowW * 2, `Expected CJK (${cjkCharW}) > 2x 'i' (${latinNarrowW})`);

  const lh = getLineHeightPx(yahei, 16, 1.4);
  assert.ok(lh >= 16 * 1.4, `Line height (${lh}) should respect 1.4x multiplier`);

  // Invalid garbage buffer must throw SfntParseError
  assert.throws(
    () => parseSfntBuffer(new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0, 0, 0, 0, 0, 0, 0, 0])),
    SfntParseError,
  );
});

test('layout-lint: passes clean non-overlapping mixed CJK/English deck including parent-child card', () => {
  const deck = makeDeckWithBlocks([
    {
      blockId: 'blk-card',
      kind: 'card',
      bbox: { x: 48, y: 48, w: 560, h: 240 },
      locked: false,
      shape: { preset: 'roundRect', fillHex: '#F4F4F4' },
      children: [
        {
          blockId: 'blk-card-title',
          kind: 'text',
          bbox: { x: 72, y: 72, w: 500, h: 80 },
          locked: false,
          text: {
            value: '科研汇报 · System Overview 2026',
            fontFamily: 'Microsoft YaHei',
            fontSizePt: 20,
            lineHeight: 1.35,
          },
        },
      ],
    },
    {
      blockId: 'blk-right-note',
      kind: 'text',
      bbox: { x: 640, y: 48, w: 560, h: 240 },
      locked: false,
      text: {
        value: '简明核心结论：采用纯 TS TrueType 字宽测量与 12% PowerPoint 安全余量。',
        fontFamily: 'Microsoft YaHei',
        fontSizePt: 14,
        lineHeight: 1.4,
      },
    },
  ]);

  const report = lintDeck(deck);
  assert.equal(report.ok, true);
  assert.equal(report.overflows.length, 0);
  assert.equal(report.collision_pairs.length, 0);
  assert.equal(report.cffFonts.length, 0);
  assert.equal(report.diagnostics.filter((d) => d.severity === 'error').length, 0);
});

test('layout-lint [negative]: overlong mixed CJK/English text triggers overflow_px > 0 and table overflow', () => {
  assert.equal(POWERPOINT_SAFETY_MARGIN, 1.12);
  const yaheiPath = findSystemFontPath('Microsoft YaHei');
  const yahei = loadSfntFont(yaheiPath);

  const longMixed =
    '这是用于验证中英混排自动折行与 12% PowerPoint 安全余量的超长压力测试文本：' +
    'Deterministic TrueType SFNT glyph advance metrics prevent silent text clipping ' +
    'across Chinese/English executive slides with dense KPI annotations and Architecture specs.';

  const wrapped = wrapMixedText(longMixed, 200, yahei, 16 * (96 / 72));
  assert.ok(wrapped.lines.length >= 6, `Expected >=6 wrapped lines, got ${wrapped.lines.length}`);

  const deck = makeDeckWithBlocks([
    {
      blockId: 'blk-overflow-text',
      kind: 'text',
      bbox: { x: 48, y: 48, w: 220, h: 64 },
      locked: false,
      text: {
        value: longMixed,
        fontFamily: 'Microsoft YaHei',
        fontSizePt: 16,
        lineHeight: 1.35,
      },
    },
    {
      blockId: 'blk-overflow-table',
      kind: 'table',
      bbox: { x: 320, y: 48, w: 260, h: 48 },
      locked: false,
      table: {
        headers: ['模块 Module', '说明 Description'],
        rows: [
          ['SFNT 解析器', '解析真实 cmap/hmtx 精确计算中英字宽'],
          ['布局体检 Lint', '检测溢框与块间碰撞并输出量化像素'],
          ['OOXML 验包', '拦截 XML 损坏与悬空关系'],
        ],
        fontFamily: 'Microsoft YaHei',
        fontSizePt: 13,
      },
    },
  ]);

  const report = lintDeckLayout(deck);
  assert.equal(report.ok, false);
  const textOv = report.overflows.find((o) => o.blockId === 'blk-overflow-text');
  assert.ok(textOv, 'Expected overflow entry for blk-overflow-text');
  assert.ok(textOv.overflow_px > 0, `Expected overflow_px > 0, got ${textOv.overflow_px}`);
  assert.ok(textOv.lineCount >= 6);

  const tableOv = report.overflows.find((o) => o.blockId === 'blk-overflow-table');
  assert.ok(tableOv && tableOv.overflow_px > 0, 'Expected positive overflow_px for tight table');

  const textDiag = report.diagnostics.find(
    (d) => d.code === 'TEXT_OVERFLOW' && d.blockId === 'blk-overflow-text',
  );
  assert.ok(textDiag && textDiag.severity === 'error' && (textDiag.overflow_px ?? 0) > 0);
});

test('layout-lint [negative]: overlapping blocks report exact collision_pairs and out-of-bounds warning', () => {
  const deck = makeDeckWithBlocks([
    {
      blockId: 'blk-a',
      kind: 'shape',
      bbox: { x: 100, y: 100, w: 200, h: 120 },
      locked: false,
      shape: { preset: 'rect', fillHex: '#F4F4F4' },
    },
    {
      blockId: 'blk-b',
      kind: 'shape',
      bbox: { x: 200, y: 170, w: 200, h: 120 }, // overlap: x 200..300 (100px), y 170..220 (50px) = 5000px²
      locked: false,
      shape: { preset: 'rect', fillHex: '#E0E0E0' },
    },
    {
      blockId: 'blk-oob',
      kind: 'shape',
      bbox: { x: 1200, y: 650, w: 150, h: 120 }, // exceeds 1280x720
      locked: false,
      shape: { preset: 'rect', fillHex: '#D9D9D9' },
    },
  ]);

  const report = lintDeckLayout(deck);
  assert.equal(report.ok, false);
  assert.equal(report.collision_pairs.length, 1);
  assert.equal(report.collision_pairs[0].blockIdA, 'blk-a');
  assert.equal(report.collision_pairs[0].blockIdB, 'blk-b');
  assert.equal(report.collision_pairs[0].overlapAreaPx, 5000);
  assert.ok(report.diagnostics.some((d) => d.code === 'BLOCK_COLLISION' && d.severity === 'error'));
  assert.ok(report.diagnostics.some((d) => d.code === 'OUT_OF_BOUNDS' && d.blockId === 'blk-oob'));
});

test('sfnt-metrics & layout-lint [negative]: forged OTTO CFF OpenType header triggers red-light error', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'pptwf-cff-'));
  try {
    const forgedOtto = Buffer.from([
      0x4f, 0x54, 0x54, 0x4f, // 'OTTO' CFF magic
      0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00,
    ]);
    assert.equal(isCffFontBuffer(forgedOtto), true);
    const parsed = parseSfntBuffer(forgedOtto, 'forged.otf');
    assert.equal(parsed.sfntVersion, 'OTTO');
    assert.equal(parsed.isCffOtf, true);

    const otfPath = join(workDir, 'ForgedSourceHan.otf');
    writeFileSync(otfPath, forgedOtto);

    const deck = makeDeckWithBlocks([
      {
        blockId: 'blk-cff-text',
        kind: 'text',
        bbox: { x: 60, y: 60, w: 500, h: 120 },
        locked: false,
        text: {
          value: 'CFF 字体红灯测试',
          fontFamily: 'ForgedSourceHan',
          fontSizePt: 18,
          fontPath: otfPath,
        },
      },
    ]);

    const report = lintDeck(deck);
    assert.equal(report.ok, false);
    assert.deepEqual(report.cffFonts, ['ForgedSourceHan']);
    const cffDiag = report.diagnostics.find((d) => d.code === 'CFF_OTF_UNSUPPORTED');
    assert.ok(cffDiag, 'Expected CFF_OTF_UNSUPPORTED diagnostic');
    assert.equal(cffDiag.severity, 'error');
    assert.equal(cffDiag.blockId, 'blk-cff-text');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
