import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';
import { DEFAULT_CANVAS_16_9, IR_SCHEMA_VERSION } from '../src/types/ir.ts';
import { verifySidecarBinary } from '../src/sidecar/officecli-bin.ts';
import { buildDeck, buildSlice } from '../src/core/compiler.ts';
import { checkOoxmlPackage } from '../src/ooxml/ooxml-check.ts';
import { postProcessMorphPptx } from '../src/ooxml/ooxml-postproc.ts';
import { parseSemanticDescr, parseXmlAttrs } from '../src/ooxml/bbox-extract.ts';

function makeM3MorphE2EDeck() {
  return {
    schemaVersion: IR_SCHEMA_VERSION,
    deckId: 'deck-m3-morph-e2e',
    title: 'M3 Cross-Slide Morph + Sanitizer + Slice E2E',
    canvas: DEFAULT_CANVAS_16_9,
    slides: [
      {
        slideId: 's1',
        title: 'Slide 1: Bound Card + Native Chart + OMML + Vector Chart',
        backgroundHex: '#FFFFFF',
        blocks: [
          {
            blockId: 'card_s1', kind: 'card', bbox: { x: 48, y: 48, w: 360, h: 200 }, locked: false,
            morphId: 'kpi', partRole: 'frame',
            shape: { preset: 'roundRect', fillHex: '#F4F4F4', strokeHex: '#D9D9D9' },
            children: [
              { blockId: 'card_s1_title', kind: 'text', bbox: { x: 64, y: 64, w: 320, h: 48 }, locked: false, partRole: 'title', text: { value: 'Baseline Accuracy', fontFamily: 'Microsoft YaHei', fontSizePt: 18, bold: true } },
              { blockId: 'card_s1_metric', kind: 'text', bbox: { x: 64, y: 128, w: 320, h: 64 }, locked: false, partRole: 'metric', text: { value: '82.4%', fontFamily: 'Arial', fontSizePt: 26, bold: true } },
            ],
          },
          {
            blockId: 'plain_card_s1', kind: 'card', bbox: { x: 48, y: 280, w: 360, h: 140 }, locked: false,
            shape: { preset: 'rect', fillHex: '#FAFAFA', strokeHex: '#E0E0E0' },
            children: [
              { blockId: 'plain_card_s1_txt', kind: 'text', bbox: { x: 64, y: 298, w: 320, h: 80 }, locked: false, text: { value: 'Plain unbound card stays clean', fontFamily: 'Microsoft YaHei', fontSizePt: 13 } },
            ],
          },
          {
            blockId: 'chart_native_s1', kind: 'chart', bbox: { x: 440, y: 48, w: 380, h: 240 }, locked: false,
            morphId: 'forbid_chart',
            chart: { chartKind: 'bar', title: 'Native Editable Chart', categories: ['M1', 'M2'], series: [{ name: 'Score', values: [78, 86], colorHex: '#0F62FE' }], morphMode: 'native_progressive' },
          },
          {
            blockId: 'math_omml_s1', kind: 'math', bbox: { x: 850, y: 48, w: 380, h: 120 }, locked: false,
            morphId: 'forbid_omml',
            math: { latex: '\\mathcal{L} = \\frac{1}{N} \\sum_{i=1}^{N} x_i^2', displayMode: true, fontSizePt: 18 },
          },
          {
            blockId: 'chart_vec_s1', kind: 'chart', bbox: { x: 440, y: 320, w: 780, h: 240 }, locked: false,
            morphId: 'vec_trend',
            chart: { chartKind: 'bar', title: 'Vector Morph Bars', categories: ['Base', 'Ours'], series: [{ name: 'F1', values: [75, 92], colorHex: '#198038' }], morphMode: 'static_vector_morph' },
          },
        ],
      },
      {
        slideId: 's2',
        title: 'Slide 2: Morph Target + Ghost Entry',
        backgroundHex: '#FFFFFF',
        morphDurationMs: 850,
        targetHost: 'ppt365',
        blocks: [
          {
            blockId: 'card_s2', kind: 'card', bbox: { x: 48, y: 48, w: 500, h: 240 }, locked: false,
            morphId: 'kpi', partRole: 'frame',
            shape: { preset: 'roundRect', fillHex: '#EDF5FF', strokeHex: '#0F62FE' },
            children: [
              { blockId: 'card_s2_title', kind: 'text', bbox: { x: 72, y: 68, w: 450, h: 52 }, locked: false, partRole: 'title', text: { value: 'Final Accuracy', fontFamily: 'Microsoft YaHei', fontSizePt: 20, bold: true } },
              { blockId: 'card_s2_metric', kind: 'text', bbox: { x: 72, y: 136, w: 450, h: 72 }, locked: false, partRole: 'metric', text: { value: '93.1%', fontFamily: 'Arial', fontSizePt: 30, bold: true } },
            ],
          },
          {
            blockId: 'chart_vec_s2', kind: 'chart', bbox: { x: 580, y: 48, w: 640, h: 240 }, locked: false,
            morphId: 'vec_trend',
            chart: { chartKind: 'bar', title: 'Vector Morph Bars', categories: ['Base', 'Ours'], series: [{ name: 'F1', values: [75, 96], colorHex: '#198038' }], morphMode: 'static_vector_morph' },
          },
          {
            blockId: 'ghost_callout_s2', kind: 'shape', bbox: { x: 48, y: 340, w: 480, h: 120 }, locked: false,
            morphId: 'callout', morphEnter: 'ghost',
            shape: { preset: 'roundRect', fillHex: '#DEFBE6', strokeHex: '#198038' },
            text: { value: 'Ghost Entered Callout', fontFamily: 'Microsoft YaHei', fontSizePt: 16, bold: true },
          },
        ],
      },
      {
        slideId: 's3',
        title: 'Slide 3: Callout Continuation',
        backgroundHex: '#FAFAFA',
        morphDurationMs: 600,
        blocks: [
          {
            blockId: 'ghost_callout_s3', kind: 'shape', bbox: { x: 700, y: 340, w: 480, h: 120 }, locked: false,
            morphId: 'callout',
            shape: { preset: 'roundRect', fillHex: '#DEFBE6', strokeHex: '#198038' },
            text: { value: 'Callout Shifted Right', fontFamily: 'Microsoft YaHei', fontSizePt: 16, bold: true },
          },
          { blockId: 'plain_note_s3', kind: 'text', bbox: { x: 48, y: 80, w: 560, h: 100 }, locked: false, text: { value: 'Unbound text on slide 3', fontFamily: 'Microsoft YaHei', fontSizePt: 15 } },
        ],
      },
      {
        slideId: 's4',
        title: 'Slide 4: Standalone Conclusion',
        backgroundHex: '#FFFFFF',
        blocks: [
          { blockId: 'summary_s4', kind: 'text', bbox: { x: 48, y: 120, w: 960, h: 120 }, locked: false, text: { value: 'Standalone slide without Morph transition', fontFamily: 'Microsoft YaHei', fontSizePt: 22, bold: true } },
        ],
      },
    ],
  };
}

function collectCNvPrList(slideXml) {
  const list = [];
  for (const m of slideXml.matchAll(/<p:cNvPr\b([^>]*)\/?>/g)) {
    const attrs = parseXmlAttrs(m[1]);
    list.push({ id: attrs.id ?? '', name: attrs.name ?? '', descr: attrs.descr ?? '', blockId: parseSemanticDescr(attrs.descr)?.b });
  }
  return list;
}

test('E2E M3 Morph compile + OOXML sanitization red-light + p159:morph + Ghost + 2-3 slide slice-export', async () => {
  const binCheck = verifySidecarBinary();
  assert.equal(binCheck.ok, true, `Sidecar binary verification failed: ${binCheck.error}`);

  const workDir = mkdtempSync(join(tmpdir(), 'pptwf-m3-e2e-'));
  try {
    const deck = makeM3MorphE2EDeck();
    const fullPptx = join(workDir, 'm3-full.pptx');

    // 1. Real OfficeCLI buildDeck with Morph flattening + postProcessMorphPptx + ooxml-check
    const built = await buildDeck(deck, { outputPptxPath: fullPptx, failOnLintError: true, verifyOoxml: true });
    assert.equal(built.ok, true, JSON.stringify(built.ooxmlCheck?.issues ?? built.lint.diagnostics));
    assert.equal(built.ooxmlCheck?.ok, true);
    assert.equal(built.build?.slideCount, 4);
    assert.ok(built.morphPlan && built.postProc);
    assert.deepEqual(built.postProc.flattenedCardIds, ['card_s1', 'card_s2']);
    assert.deepEqual(built.postProc.morphTransitionSlides, [2, 3]);
    assert.equal(built.postProc.injectedGhostCount, 1);

    const zip = await JSZip.loadAsync(readFileSync(fullPptx));
    const s1Xml = await zip.file('ppt/slides/slide1.xml').async('string');
    const s2Xml = await zip.file('ppt/slides/slide2.xml').async('string');
    const s3Xml = await zip.file('ppt/slides/slide3.xml').async('string');
    const s4Xml = await zip.file('ppt/slides/slide4.xml').async('string');
    const s1Shapes = collectCNvPrList(s1Xml);
    const byBlock = (list, id) => list.find((item) => item.blockId === id);

    // ① Flattened card @name strictly !!<morphId>__<partRole> with intact @descr
    assert.equal(byBlock(s1Shapes, 'card_s1')?.name, '!!kpi__frame');
    assert.equal(byBlock(s1Shapes, 'card_s1_title')?.name, '!!kpi__title');
    assert.equal(byBlock(s1Shapes, 'card_s1_metric')?.name, '!!kpi__metric');
    assert.equal(byBlock(s1Shapes, 'chart_vec_s1')?.name, '!!vec_trend__frame');
    assert.equal(byBlock(s1Shapes, 'plain_card_s1')?.name.startsWith('!!'), false);

    // Native Chart + .xlsx & OMML <m:oMath> exist and carry ZERO !! prefix
    assert.ok(zip.file('ppt/charts/chart1.xml') && zip.file('ppt/embeddings/chart1.xlsx'));
    assert.ok(s1Xml.includes('<m:oMath'));
    assert.equal(byBlock(s1Shapes, 'chart_native_s1')?.name.startsWith('!!'), false);
    assert.equal(byBlock(s1Shapes, 'math_omml_s1')?.name.startsWith('!!'), false);

    // ③ <p:sld> child order & <mc:AlternateContent><mc:Choice Requires="p159">...<p159:morph/> + <mc:Fallback><p:fade/>
    for (const [xml, expectedDur] of [[s2Xml, '850'], [s3Xml, '600']]) {
      assert.match(xml, /<mc:AlternateContent\b[^>]*>/);
      assert.match(xml, /<mc:Choice\b[^>]*Requires="p159"[\s\S]*?<p159:morph\b[^>]*option="byObject"/);
      assert.match(xml, new RegExp(`p14:dur="${expectedDur}"`));
      assert.match(xml, /<mc:Fallback>[\s\S]*?<p:transition\b[^>]*><p:fade\/><\/p:transition>[\s\S]*?<\/mc:Fallback>/);
      const afterCSld = xml.slice(xml.lastIndexOf('</p:cSld>'));
      const withoutAlt = afterCSld.replace(/<mc:AlternateContent\b[\s\S]*?<\/mc:AlternateContent>/g, '');
      assert.equal(/<p:transition\b/.test(withoutAlt), false, 'No bare <p:transition> alongside AlternateContent');
    }
    assert.equal(s1Xml.includes('p159:morph'), false);
    assert.equal(s4Xml.includes('p159:morph'), false);

    // ④ Ghost anchor shape precisely injected on slide 1 with noFill + alpha=0 + ghost:true
    const ghostEntry = s1Shapes.find((s) => s.name === '!!callout');
    assert.ok(ghostEntry, 'Expected injected ghost anchor !!callout on slide 1');
    assert.match(ghostEntry.descr, /"ghost":true|&quot;ghost&quot;:true/);
    assert.match(s1Xml, /<a:noFill\/><a:ln w="0"><a:solidFill><a:srgbClr val="FFFFFF"><a:alpha val="0"\/><\/a:srgbClr><\/a:solidFill><\/a:ln>/);

    // ② Negative sanitization red-light: forge dirty !!leak_chart, !!leak_plain & dual <p:transition>, verify red-light catch then 100% clean scrub
    const dirtyPptx = join(workDir, 'm3-dirty.pptx');
    const dirtyZip = await JSZip.loadAsync(readFileSync(fullPptx));
    const dS1 = (await dirtyZip.file('ppt/slides/slide1.xml').async('string'))
      .replace(/(<p:cNvPr\b[^>]*descr="[^"]*chart_native_s1[^"]*"[^>]*\bname=")([^"]*)(")/, '$1!!leak_chart$3')
      .replace(/(<p:cNvPr\b[^>]*\bname=")([^"]*)("[^>]*descr="[^"]*chart_native_s1[^"]*")/, '$1!!leak_chart$3')
      .replace(/(<p:cNvPr\b[^>]*descr="[^"]*plain_card_s1[^"]*"[^>]*\bname=")([^"]*)(")/, '$1!!leak_plain$3')
      .replace(/(<p:cNvPr\b[^>]*\bname=")([^"]*)("[^>]*descr="[^"]*plain_card_s1[^"]*")/, '$1!!leak_plain$3');
    assert.ok(dS1.includes('!!leak_chart') && dS1.includes('!!leak_plain'), 'Dirty fixture injection failed');
    dirtyZip.file('ppt/slides/slide1.xml', dS1);
    const dS2 = (await dirtyZip.file('ppt/slides/slide2.xml').async('string'))
      .replace('</p:sld>', '<p:transition spd="fast"><p:cut/></p:transition></p:sld>');
    dirtyZip.file('ppt/slides/slide2.xml', dS2);
    writeFileSync(dirtyPptx, await dirtyZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));

    const dirtyCheck = await checkOoxmlPackage(dirtyPptx, {
      morphWhitelistBySlide: built.morphPlan.whitelistBySlide,
      requireMorphSlides: built.morphPlan.morphSlideNumbers,
    });
    assert.equal(dirtyCheck.ok, false, 'Dirty .pptx MUST fail ooxml-check before sanitization');
    assert.ok(dirtyCheck.issues.some((i) => i.code === 'OOXML_MORPH_LEAK'));
    assert.ok(dirtyCheck.issues.some((i) => i.code === 'OOXML_DUAL_TRANSITION'));

    const scrubbed = await postProcessMorphPptx(dirtyPptx, built.morphPlan);
    assert.equal(scrubbed.strippedLeakCount, 2, `Expected 2 stripped leaks, got ${scrubbed.strippedLeakCount}`);
    assert.deepEqual(scrubbed.strippedLeaks.map((l) => l.originalName).sort(), ['!!leak_chart', '!!leak_plain']);
    assert.equal(scrubbed.removedBareTransitionCount, 1);

    const cleanCheck = await checkOoxmlPackage(dirtyPptx, {
      morphWhitelistBySlide: built.morphPlan.whitelistBySlide,
      requireMorphSlides: built.morphPlan.morphSlideNumbers,
    });
    assert.equal(cleanCheck.ok, true, JSON.stringify(cleanCheck.issues));

    const cleanZip = await JSZip.loadAsync(readFileSync(dirtyPptx));
    const wl1 = built.morphPlan.whitelistBySlide.get(1);
    for (const shape of collectCNvPrList(await cleanZip.file('ppt/slides/slide1.xml').async('string'))) {
      if (shape.name.startsWith('!!')) {
        assert.equal(shape.blockId && wl1.get(shape.blockId), shape.name, `Unexpected !! leak: ${shape.name}`);
      }
    }

    // ⑤ Slice-export: 3-slide window around s2 and 2-slide window around s1
    const slice3Path = join(workDir, 'slice-3.pptx');
    const slice3 = await buildSlice(deck, { slideId: 's2', windowSize: 3, outputPptxPath: slice3Path, verifyOoxml: true });
    assert.equal(slice3.ok, true, JSON.stringify(slice3.ooxmlCheck?.issues));
    assert.deepEqual(slice3.slideIds, ['s1', 's2', 's3']);
    assert.equal(slice3.ooxmlCheck?.slideCount, 3);
    assert.equal(existsSync(slice3Path), true);
    assert.deepEqual(slice3.postProc.morphTransitionSlides, [2, 3]);
    assert.equal(slice3.postProc.injectedGhostCount, 1);

    const slice2Path = join(workDir, 'slice-2.pptx');
    const slice2 = await buildSlice(deck, { slideId: 's1', windowSize: 2, outputPptxPath: slice2Path, verifyOoxml: true });
    assert.equal(slice2.ok, true, JSON.stringify(slice2.ooxmlCheck?.issues));
    assert.deepEqual(slice2.slideIds, ['s1', 's2']);
    assert.equal(slice2.ooxmlCheck?.slideCount, 2);
    assert.deepEqual(slice2.postProc.morphTransitionSlides, [2]);

    // Negative red-light: invalid slideId rejected without writing file
    const badSlicePath = join(workDir, 'slice-missing.pptx');
    await assert.rejects(() => buildSlice(deck, { slideId: 'no-such-slide', outputPptxPath: badSlicePath }), /not found/i);
    assert.equal(existsSync(badSlicePath), false);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
