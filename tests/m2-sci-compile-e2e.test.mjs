import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import JSZip from 'jszip';
import { DEFAULT_CANVAS_16_9, IR_SCHEMA_VERSION } from '../src/types/ir.ts';
import { verifySidecarBinary } from '../src/sidecar/officecli-bin.ts';
import { buildDeck, renderSlide } from '../src/core/compiler.ts';
import { checkOoxmlPackage } from '../src/ooxml/ooxml-check.ts';

const PROJECT_ROOT = resolve(import.meta.dirname, '..');

function makeScientificCompileDeck() {
  return {
    schemaVersion: IR_SCHEMA_VERSION,
    deckId: 'deck-m2-sci-e2e',
    title: 'M2 Native Chart + OMML + SVG E2E',
    canvas: DEFAULT_CANVAS_16_9,
    slides: [
      {
        slideId: 'sci-slide-1',
        title: '原生科研三件套端到端验真',
        backgroundHex: '#FFFFFF',
        speakerNotes: '验证原生图表嵌入工作表、原生 OMML 公式与 SVG 矢量图。',
        blocks: [
          {
            blockId: 'blk_sci_title',
            kind: 'text',
            bbox: { x: 48, y: 24, w: 1184, h: 64 },
            locked: false,
            partRole: 'title',
            text: {
              value: 'M2 科研对象原生编译验真：Chart + OMML + SVG',
              fontFamily: 'Microsoft YaHei',
              fontSizePt: 22,
              bold: true,
              colorHex: '#161616',
            },
          },
          {
            blockId: 'blk_sci_bar',
            kind: 'chart',
            bbox: { x: 48, y: 112, w: 580, h: 320 },
            locked: false,
            partRole: 'figure',
            chart: {
              chartKind: 'bar',
              title: '消融实验准确率 (%)',
              categories: ['Baseline', '+GridLint', '+NativeChart'],
              series: [
                { name: 'Top-1', values: [78.4, 85.1, 91.7], colorHex: '#0F62FE' },
                { name: 'Macro-F1', values: [74.2, 82.8, 89.5], colorHex: '#198038' },
              ],
              showLegend: true,
              showDataLabels: true,
              xAxisTitle: 'Method',
              yAxisTitle: 'Score',
              morphMode: 'native_progressive',
            },
          },
          {
            blockId: 'blk_sci_math',
            kind: 'math',
            bbox: { x: 660, y: 112, w: 572, h: 150 },
            locked: false,
            partRole: 'equation',
            math: {
              latex: '$$\\mathcal{L}_{total} = \\frac{1}{N} \\sum_{i=1}^{N} (y_i - \\hat{y}_i)^2 + \\lambda \\alpha$$',
              displayMode: true,
              fontSizePt: 18,
              colorHex: '#161616',
            },
          },
          {
            blockId: 'blk_sci_svg',
            kind: 'svg',
            bbox: { x: 660, y: 288, w: 572, h: 160 },
            locked: false,
            partRole: 'diagram',
            svg: {
              svgXml: [
                '<svg xmlns="http://www.w3.org/2000/svg" width="572" height="160" viewBox="0 0 572 160">',
                '<rect x="8" y="20" width="160" height="100" rx="6" fill="#EDF5FF" stroke="#0F62FE" stroke-width="2"/>',
                '<rect x="210" y="20" width="160" height="100" rx="6" fill="#DEFBE6" stroke="#198038" stroke-width="2"/>',
                '<rect x="412" y="20" width="152" height="100" rx="6" fill="#F6F2FF" stroke="#8A3FFC" stroke-width="2"/>',
                '<line x1="168" y1="70" x2="210" y2="70" stroke="#161616" stroke-width="2"/>',
                '<line x1="370" y1="70" x2="412" y2="70" stroke="#161616" stroke-width="2"/>',
                '</svg>',
              ].join(''),
              altText: 'Three-stage scientific pipeline',
            },
          },
          {
            blockId: 'blk_sci_line',
            kind: 'chart',
            bbox: { x: 48, y: 460, w: 1184, h: 220 },
            locked: false,
            chart: {
              chartKind: 'line',
              title: 'Latency Trend (ms)',
              categories: ['v1', 'v2', 'v3', 'v4'],
              series: [{ name: 'P95', values: [420, 290, 180, 115], colorHex: '#8A3FFC' }],
              showLegend: true,
              morphMode: 'native_progressive',
            },
          },
        ],
      },
      {
        slideId: 'sci-slide-2',
        title: 'Pie & Scatter Charts',
        backgroundHex: '#FAFAFA',
        blocks: [
          {
            blockId: 'blk_sci_pie',
            kind: 'chart',
            bbox: { x: 48, y: 80, w: 540, h: 420 },
            locked: false,
            chart: {
              chartKind: 'pie',
              title: 'Compute Breakdown',
              categories: ['Forward', 'Backward', 'AllReduce'],
              series: [{ name: 'Ratio', values: [45, 38, 17] }],
            },
          },
          {
            blockId: 'blk_sci_scatter',
            kind: 'chart',
            bbox: { x: 640, y: 80, w: 580, h: 420 },
            locked: false,
            chart: {
              chartKind: 'scatter',
              title: 'Scaling Law',
              categories: ['1', '2', '4', '8'],
              series: [{ name: 'Samples/s', values: [120, 232, 448, 865], colorHex: '#0F62FE' }],
            },
          },
        ],
      },
    ],
  };
}

test('M2 architecture guard: shell/main.ts exists and stays strictly <= 250 LOC', () => {
  const shellMainPath = resolve(PROJECT_ROOT, 'shell', 'main.ts');
  assert.equal(existsSync(shellMainPath), true, 'Missing shell/main.ts');
  const lines = readFileSync(shellMainPath, 'utf8').split(/\r?\n/);
  assert.ok(lines.length > 20 && lines.length <= 250, `shell/main.ts line count ${lines.length} exceeds 250 LOC cap`);
});

test('E2E M2 scientific compile: native Chart + .xlsx + OMML <m:oMath> + SVG + @descr + bbox + HTML + ooxml-check', async () => {
  const binCheck = verifySidecarBinary();
  assert.equal(binCheck.ok, true, `Sidecar binary verification failed: ${binCheck.error}`);

  const workDir = mkdtempSync(join(tmpdir(), 'pptwf-m2-sci-e2e-'));
  try {
    const deck = makeScientificCompileDeck();
    const slicePptx = join(workDir, 'sci-slice.pptx');
    const sliceHtml = join(workDir, 'sci-slice.html');

    // 1. Single-slide renderSlide with Bar + Line Charts, OMML Math, SVG, and Title
    const rendered = await renderSlide(deck, {
      slideIndex: 0,
      outputPptxPath: slicePptx,
      outputHtmlPath: sliceHtml,
      verifyOoxml: true,
    });
    assert.equal(rendered.ok, true, JSON.stringify(rendered.ooxmlCheck?.issues));
    assert.equal(rendered.ooxmlCheck?.ok, true);
    assert.equal(existsSync(slicePptx), true);
    assert.equal(existsSync(sliceHtml), true);

    const htmlText = readFileSync(sliceHtml, 'utf8');
    assert.ok(htmlText.length > 1000, 'Rendered scientific HTML must be non-trivial');
    assert.ok(htmlText.includes('Chart + OMML + SVG'), 'Rendered HTML must contain slide title');
    assert.ok(rendered.manifest.elapsedMs < 15000, `Render took ${rendered.manifest.elapsedMs}ms (>15s)`);

    // 2. Unpack .pptx via JSZip and verify native Chart XML, embedded .xlsx, OMML <m:oMath>, and SVG
    const zip = await JSZip.loadAsync(readFileSync(slicePptx));
    const entryNames = Object.keys(zip.files);

    const chartXmlPaths = entryNames.filter((p) => /^ppt\/charts\/chart\d+\.xml$/i.test(p)).sort();
    const embedXlsxPaths = entryNames.filter((p) => /^ppt\/embeddings\/chart\d+\.xlsx$/i.test(p)).sort();
    assert.equal(chartXmlPaths.length, 2, `Expected 2 native chart XML parts, got ${chartXmlPaths.join(', ')}`);
    assert.equal(embedXlsxPaths.length, 2, `Expected 2 embedded chart .xlsx workbooks, got ${embedXlsxPaths.join(', ')}`);

    // Verify chart1.xml links to workbook via <c:externalData> and Sheet1! cell formulas
    const chart1Xml = await zip.file(chartXmlPaths[0]).async('string');
    assert.ok(chart1Xml.includes('<c:externalData'), 'chart1.xml must contain <c:externalData>');
    assert.ok(chart1Xml.includes('Sheet1!'), 'chart1.xml must reference embedded Sheet1! ranges');

    const chart1Rels = await zip.file('ppt/charts/_rels/chart1.xml.rels')?.async('string');
    assert.ok(chart1Rels && chart1Rels.includes('../embeddings/chart1.xlsx'), 'chart1.xml.rels must point to ../embeddings/chart1.xlsx');

    // Verify embedded .xlsx is a real readable OpenXML spreadsheet containing series & values
    const xlsxZip = await JSZip.loadAsync(await zip.file(embedXlsxPaths[0]).async('nodebuffer'));
    const sheet1Xml = await xlsxZip.file('xl/worksheets/sheet1.xml')?.async('string');
    assert.ok(sheet1Xml, 'Embedded chart1.xlsx missing xl/worksheets/sheet1.xml');
    assert.ok(sheet1Xml.includes('Top-1') && sheet1Xml.includes('91.7'), 'Embedded .xlsx missing chart data values');

    // Verify native OMML <m:oMath> in slide1.xml
    const slide1Xml = await zip.file('ppt/slides/slide1.xml')?.async('string');
    assert.ok(slide1Xml, 'Missing ppt/slides/slide1.xml');
    assert.ok(slide1Xml.includes('<m:oMath'), 'slide1.xml must contain native OMML <m:oMath');

    // Verify embedded SVG vector asset
    const svgMediaPaths = entryNames.filter((p) => /^ppt\/media\/.*\.svg$/i.test(p));
    assert.ok(svgMediaPaths.length >= 1, 'Expected at least 1 embedded .svg asset under ppt/media/');
    const embeddedSvgText = await zip.file(svgMediaPaths[0]).async('string');
    assert.ok(embeddedSvgText.includes('<svg') && embeddedSvgText.includes('#0F62FE'), 'Embedded SVG content mismatch');

    // 3. Verify @descr tags and normalized bbox alignment for ALL 5 blocks
    const expectedBlocks = deck.slides[0].blocks;
    for (const blk of expectedBlocks) {
      assert.ok(
        rendered.ooxmlCheck?.taggedBlockIds.includes(blk.blockId),
        `Missing @descr tag for ${blk.blockId}`,
      );
      const entry = rendered.manifest.bboxes.find((b) => b.blockId === blk.blockId);
      assert.ok(entry, `Missing extracted bbox for ${blk.blockId}`);
      assert.ok(Math.abs(entry.norm.x - blk.bbox.x / 1280) <= 0.005, `x drift for ${blk.blockId}`);
      assert.ok(Math.abs(entry.norm.y - blk.bbox.y / 720) <= 0.005, `y drift for ${blk.blockId}`);
      assert.ok(Math.abs(entry.norm.w - blk.bbox.w / 1280) <= 0.005, `w drift for ${blk.blockId}`);
      assert.ok(Math.abs(entry.norm.h - blk.bbox.h / 720) <= 0.005, `h drift for ${blk.blockId}`);
    }

    // 4. Multi-slide buildDeck covering all 4 chart kinds (bar, line, pie, scatter) + OMML + SVG
    const fullPptx = join(workDir, 'sci-full.pptx');
    const built = await buildDeck(deck, {
      outputPptxPath: fullPptx,
      failOnLintError: true,
      verifyOoxml: true,
    });
    assert.equal(built.ok, true, JSON.stringify(built.ooxmlCheck?.issues));
    assert.equal(built.build?.slideCount, 2);
    assert.equal(built.ooxmlCheck?.ok, true);
    const fullZip = await JSZip.loadAsync(readFileSync(fullPptx));
    const fullCharts = Object.keys(fullZip.files).filter((p) => /^ppt\/charts\/chart\d+\.xml$/i.test(p));
    const fullEmbeds = Object.keys(fullZip.files).filter((p) => /^ppt\/embeddings\/chart\d+\.xlsx$/i.test(p));
    assert.equal(fullCharts.length, 4, 'Multi-slide deck must contain all 4 native charts');
    assert.equal(fullEmbeds.length, 4, 'Multi-slide deck must contain all 4 embedded .xlsx workbooks');

    // 5. Negative red-lights: dangling chart embedding rel detected by ooxml-check; invalid SVG rejected before write
    const brokenRelPptx = join(workDir, 'broken-chart-rel.pptx');
    const brokenZip = await JSZip.loadAsync(readFileSync(slicePptx));
    brokenZip.remove('ppt/embeddings/chart1.xlsx');
    writeFileSync(brokenRelPptx, await brokenZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
    const brokenCheck = await checkOoxmlPackage(brokenRelPptx);
    assert.equal(brokenCheck.ok, false);
    assert.ok(brokenCheck.issues.some((i) => i.code === 'OOXML_DANGLING_REL'));

    const unsafeDeck = structuredClone(deck);
    unsafeDeck.slides[0].blocks[3].svg.svgXml = '<svg><script>evil()</script></svg>';
    const unsafeOut = join(workDir, 'should-not-compile.pptx');
    await assert.rejects(
      () => buildDeck(unsafeDeck, { outputPptxPath: unsafeOut }),
      /Invalid DeckIR|SCHEMA_SECURITY|Unsafe SVG/i,
    );
    assert.equal(existsSync(unsafeOut), false);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
