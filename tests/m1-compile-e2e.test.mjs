import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import JSZip from 'jszip';
import { DEFAULT_CANVAS_16_9, IR_SCHEMA_VERSION } from '../src/types/ir.ts';
import {
  computeFileSha256,
  loadSidecarLock,
  resolveVerifiedSidecarBinary,
  verifySidecarBinary,
} from '../src/sidecar/officecli-bin.ts';
import { checkOoxmlPackage } from '../src/ooxml/ooxml-check.ts';
import { inspectTemplate, isCffOtfBuffer } from '../src/ooxml/template-inspect.ts';
import { buildDeck, renderSlide } from '../src/core/compiler.ts';

const PROJECT_ROOT = resolve(import.meta.dirname, '..');

function makeE2EDeck() {
  return {
    schemaVersion: IR_SCHEMA_VERSION,
    deckId: 'deck-e2e-m1',
    title: 'M1 E2E OfficeCLI Verification',
    canvas: DEFAULT_CANVAS_16_9,
    slides: [
      {
        slideId: 'slide-1',
        title: 'Clean-Room Summary',
        backgroundHex: '#FFFFFF',
        speakerNotes: 'Speaker note for slide 1',
        blocks: [
          {
            blockId: 'blk_card',
            kind: 'card',
            bbox: { x: 48, y: 48, w: 560, h: 260 },
            locked: false,
            shape: { preset: 'roundRect', fillHex: '#F4F4F4', strokeHex: '#D9D9D9', strokeWidthPx: 1 },
            children: [
              {
                blockId: 'blk_title',
                kind: 'text',
                bbox: { x: 72, y: 72, w: 512, h: 72 },
                locked: false,
                partRole: 'title',
                text: {
                  value: '端到端编译验真 · M1 PoC',
                  fontFamily: 'Microsoft YaHei',
                  fontSizePt: 22,
                  bold: true,
                  colorHex: '#161616',
                },
              },
            ],
          },
          {
            blockId: 'blk_body',
            kind: 'text',
            bbox: { x: 640, y: 48, w: 580, h: 160 },
            locked: false,
            text: {
              value: '中英混排 Clean-Room 编译：验证 @descr 语义标签与 bbox 0..1 对齐精度。',
              fontFamily: 'Microsoft YaHei',
              fontSizePt: 15,
              colorHex: '#262626',
            },
          },
          {
            blockId: 'blk_badge',
            kind: 'shape',
            bbox: { x: 640, y: 230, w: 200, h: 70 },
            locked: false,
            morphId: 'hero-badge',
            shape: { preset: 'roundRect', fillHex: '#0F62FE' },
            text: { value: 'PASS', fontFamily: 'Arial', fontSizePt: 14, bold: true, colorHex: '#FFFFFF' },
          },
          {
            blockId: 'blk_table',
            kind: 'table',
            bbox: { x: 48, y: 350, w: 1172, h: 260 },
            locked: false,
            table: {
              headers: ['检查项', '目标阈值', '状态'],
              rows: [
                ['SHA256 锁验真', '精确匹配', 'OK'],
                ['单页 HTML 导出', '<15s', 'OK'],
              ],
              fontFamily: 'Microsoft YaHei',
              fontSizePt: 13,
            },
          },
        ],
      },
      {
        slideId: 'slide-2',
        title: 'Second Slide',
        backgroundHex: '#FAFAFA',
        blocks: [
          {
            blockId: 'blk_s2_title',
            kind: 'text',
            bbox: { x: 60, y: 60, w: 720, h: 90 },
            locked: false,
            text: { value: '第二页多页构建验证', fontFamily: 'Microsoft YaHei', fontSizePt: 24, bold: true },
          },
          {
            blockId: 'blk_s2_badge',
            kind: 'shape',
            bbox: { x: 860, y: 60, w: 200, h: 70 },
            locked: false,
            morphId: 'hero-badge',
            shape: { preset: 'roundRect', fillHex: '#1677FF' },
          },
        ],
      },
    ],
  };
}

async function mutateZip(srcPptx, dstPptx, mutator) {
  const zip = await JSZip.loadAsync(readFileSync(srcPptx));
  await mutator(zip);
  writeFileSync(dstPptx, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
}

test('officecli-bin: verifies external binary SHA256 against lock and rejects tampered/missing binary', () => {
  const lock = loadSidecarLock();
  assert.equal(lock.version, 'v1.0.166');
  assert.match(lock.sha256, /^[a-f0-9]{64}$/);

  const okRes = verifySidecarBinary();
  assert.equal(okRes.ok, true, okRes.error);
  assert.equal(okRes.actualSha256, lock.sha256);
  assert.equal(
    resolve(okRes.binaryPath).toLowerCase().startsWith(PROJECT_ROOT.toLowerCase()),
    false,
    'OfficeCLI binary must stay outside project source tree',
  );
  assert.equal(resolveVerifiedSidecarBinary(), okRes.binaryPath);

  const workDir = mkdtempSync(join(tmpdir(), 'pptwf-bin-'));
  try {
    const fakeExe = join(workDir, 'tampered-officecli.exe');
    writeFileSync(fakeExe, 'not-the-real-officecli-binary');
    const badHash = verifySidecarBinary({ binaryPath: fakeExe });
    assert.equal(badHash.ok, false);
    assert.notEqual(badHash.actualSha256, lock.sha256);
    assert.match(badHash.error ?? '', /SHA256 mismatch/);
    assert.throws(() => resolveVerifiedSidecarBinary({ binaryPath: fakeExe }), /SHA256 mismatch/);

    const missing = verifySidecarBinary({ binaryPath: join(workDir, 'missing.exe') });
    assert.equal(missing.ok, false);
    assert.match(missing.error ?? '', /not found/);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('E2E compile: renderSlide + HTML timing + bbox alignment + buildDeck + template-inspect + ooxml-check red-lights', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'pptwf-e2e-'));
  try {
    const deck = makeE2EDeck();
    const slicePptx = join(workDir, 'slice.pptx');
    const sliceHtml = join(workDir, 'slice.html');

    // 1. Single-slide Clean-Room render + HTML export + bbox alignment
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
    assert.ok(htmlText.length > 500, 'Rendered HTML must be non-trivial');
    assert.ok(htmlText.includes('端到端编译验真'), 'Rendered HTML must contain compiled Chinese text');
    assert.ok(rendered.manifest.elapsedMs > 0 && rendered.manifest.elapsedMs < 15000,
      `Single-slide render elapsedMs=${rendered.manifest.elapsedMs} exceeded 15000ms budget`);

    const expectedBlocks = [
      deck.slides[0].blocks[0],
      deck.slides[0].blocks[0].children[0],
      deck.slides[0].blocks[1],
      deck.slides[0].blocks[2],
      deck.slides[0].blocks[3],
    ];
    for (const blk of expectedBlocks) {
      const entry = rendered.manifest.bboxes.find((b) => b.blockId === blk.blockId);
      assert.ok(entry, `Missing bbox entry for blockId=${blk.blockId}`);
      assert.ok(Math.abs(entry.norm.x - blk.bbox.x / 1280) <= 0.005, `x mismatch for ${blk.blockId}`);
      assert.ok(Math.abs(entry.norm.y - blk.bbox.y / 720) <= 0.005, `y mismatch for ${blk.blockId}`);
      assert.ok(Math.abs(entry.norm.w - blk.bbox.w / 1280) <= 0.005, `w mismatch for ${blk.blockId}`);
      assert.ok(Math.abs(entry.norm.h - blk.bbox.h / 720) <= 0.005, `h mismatch for ${blk.blockId}`);
    }
    const badgeEntry = rendered.manifest.bboxes.find((b) => b.blockId === 'blk_badge');
    assert.equal(badgeEntry?.shapeName, '!!hero-badge');

    // 2. Full multi-slide buildDeck + failOnLintError negative guard
    const fullPptx = join(workDir, 'full-deck.pptx');
    const built = await buildDeck(deck, {
      outputPptxPath: fullPptx,
      failOnLintError: true,
      verifyOoxml: true,
    });
    assert.equal(built.ok, true, JSON.stringify(built.ooxmlCheck?.issues));
    assert.equal(built.build?.slideCount, 2);
    assert.equal(built.ooxmlCheck?.ok, true);
    assert.equal(built.ooxmlCheck?.slideCount, 2);
    assert.equal(built.bboxesBySlide?.size, 2);
    for (const id of ['blk_card', 'blk_title', 'blk_body', 'blk_badge', 'blk_table', 'blk_s2_title', 'blk_s2_badge']) {
      assert.ok(built.ooxmlCheck?.taggedBlockIds.includes(id), `Missing @descr tag for ${id}`);
    }

    const blockedPptx = join(workDir, 'should-not-exist.pptx');
    const badLintDeck = {
      ...deck,
      slides: [{
        slideId: 's-bad',
        blocks: [
          { blockId: 'ov1', kind: 'shape', bbox: { x: 10, y: 10, w: 200, h: 100 }, locked: false, shape: { preset: 'rect' } },
          { blockId: 'ov2', kind: 'shape', bbox: { x: 50, y: 50, w: 200, h: 100 }, locked: false, shape: { preset: 'rect' } },
        ],
      }],
    };
    const gatedBuild = await buildDeck(badLintDeck, { outputPptxPath: blockedPptx, failOnLintError: true });
    assert.equal(gatedBuild.ok, false);
    assert.equal(existsSync(blockedPptx), false);

    // 3. template-inspect (clean .pptx + forged CFF .potx + read-only template compile)
    const cleanTplManifest = await inspectTemplate(fullPptx, { checkSystemFonts: false });
    assert.equal(cleanTplManifest.format, 'pptx');
    assert.deepEqual(cleanTplManifest.canvas, { widthPx: 1280, heightPx: 720 });
    assert.ok(cleanTplManifest.layouts.length >= 1, 'Template must expose true slideLayouts');
    assert.equal(cleanTplManifest.sampleSlides.length, 2);
    assert.equal(cleanTplManifest.sampleSlides[0].isClonableSample, true);
    assert.equal(cleanTplManifest.hasCffFontRisk, false);

    const cffPotx = join(workDir, 'risky-template.potx');
    await mutateZip(fullPptx, cffPotx, async (zip) => {
      const ct = await zip.file('[Content_Types].xml').async('string');
      zip.file(
        '[Content_Types].xml',
        ct.replace('presentationml.presentation.main+xml', 'presentationml.template.main+xml'),
      );
      zip.file('ppt/fonts/SourceHanFake.otf', Buffer.from([0x4f, 0x54, 0x54, 0x4f, 0, 0, 0, 0]));
      const themePath = Object.keys(zip.files).find((p) => /^ppt\/theme\/theme\d+\.xml$/i.test(p));
      if (themePath) {
        const themeXml = await zip.file(themePath).async('string');
        zip.file(themePath, themeXml.replace(/<a:latin\b[^>]*\/>/, '<a:latin typeface="Source Han Sans CN"/>'));
      }
    });
    assert.equal(isCffOtfBuffer(Buffer.from([0x4f, 0x54, 0x54, 0x4f])), true);
    const riskyManifest = await inspectTemplate(cffPotx, { checkSystemFonts: false });
    assert.equal(riskyManifest.format, 'potx');
    assert.equal(riskyManifest.hasCffFontRisk, true);
    assert.ok(riskyManifest.fontRisks.some((r) => r.source === 'embedded' && r.isCffOtf));
    assert.ok(riskyManifest.fontRisks.some((r) => r.source === 'theme' && r.isCffOtf));

    const tplHashBefore = computeFileSha256(fullPptx);
    const fromTplPptx = join(workDir, 'from-template.pptx');
    const fromTplRes = await buildDeck(
      { ...deck, slides: [deck.slides[1]] },
      { outputPptxPath: fromTplPptx, templatePath: fullPptx, verifyOoxml: true },
    );
    assert.equal(fromTplRes.ok, true);
    assert.equal(fromTplRes.ooxmlCheck?.slideCount, 1);
    assert.equal(computeFileSha256(fullPptx), tplHashBefore, 'Source template must stay read-only');

    // 4. ooxml-check [negative red-lights]: malformed XML, dangling .rels, illegal order, dup id, bad ZIP
    const badXmlPptx = join(workDir, 'bad-xml.pptx');
    await mutateZip(slicePptx, badXmlPptx, async (zip) => {
      const s1 = await zip.file('ppt/slides/slide1.xml').async('string');
      zip.file('ppt/slides/slide1.xml', s1.replace('</p:spTree>', '<p:broken></p:mismatch></p:spTree>'));
    });
    const badXmlCheck = await checkOoxmlPackage(badXmlPptx);
    assert.equal(badXmlCheck.ok, false);
    assert.ok(badXmlCheck.issues.some((i) => i.code === 'OOXML_MALFORMED_XML'));

    const danglingRelPptx = join(workDir, 'dangling-rel.pptx');
    await mutateZip(slicePptx, danglingRelPptx, async (zip) => {
      const relPath = 'ppt/slides/_rels/slide1.xml.rels';
      const relXml = await zip.file(relPath).async('string');
      const injected = '<Relationship Id="rId999" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/ghost_missing.png"/>';
      zip.file(relPath, relXml.replace('</Relationships>', `${injected}</Relationships>`));
    });
    const danglingCheck = await checkOoxmlPackage(danglingRelPptx);
    assert.equal(danglingCheck.ok, false);
    assert.ok(danglingCheck.issues.some((i) => i.code === 'OOXML_DANGLING_REL'));

    const badOrderPptx = join(workDir, 'bad-order.pptx');
    await mutateZip(slicePptx, badOrderPptx, async (zip) => {
      let s1 = await zip.file('ppt/slides/slide1.xml').async('string');
      s1 = s1.replace(/<p:clrMapOvr\b[\s\S]*?<\/p:clrMapOvr>/g, '');
      s1 = s1.replace('<p:cSld', '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr><p:cSld');
      zip.file('ppt/slides/slide1.xml', s1);
    });
    const badOrderCheck = await checkOoxmlPackage(badOrderPptx);
    assert.equal(badOrderCheck.ok, false);
    assert.ok(badOrderCheck.issues.some((i) => i.code === 'OOXML_SLIDE_CHILD_ORDER'));

    const dupIdPptx = join(workDir, 'dup-id.pptx');
    await mutateZip(slicePptx, dupIdPptx, async (zip) => {
      const s1 = await zip.file('ppt/slides/slide1.xml').async('string');
      zip.file('ppt/slides/slide1.xml', s1.replace('id="102"', 'id="101"'));
    });
    const dupIdCheck = await checkOoxmlPackage(dupIdPptx, { expectedBlockIds: ['blk_card', 'blk_missing_ghost'] });
    assert.equal(dupIdCheck.ok, false);
    assert.ok(dupIdCheck.issues.some((i) => i.code === 'OOXML_DUPLICATE_CNVPR_ID'));
    assert.ok(dupIdCheck.issues.some((i) => i.code === 'OOXML_MISSING_SEMANTIC_TAG'));

    const brokenZip = join(workDir, 'not-a-zip.pptx');
    writeFileSync(brokenZip, 'corrupted-non-zip-content');
    const zipCheck = await checkOoxmlPackage(brokenZip);
    assert.equal(zipCheck.ok, false);
    assert.ok(zipCheck.issues.some((i) => i.code === 'OOXML_INVALID_ZIP'));

    console.log(
      `[e2e-metrics] renderSlide=${rendered.manifest.elapsedMs}ms htmlBytes=${Buffer.byteLength(htmlText)} ` +
      `buildDeck2Slides=${built.build?.elapsedMs}ms bboxes=${rendered.manifest.bboxes.length}`,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
