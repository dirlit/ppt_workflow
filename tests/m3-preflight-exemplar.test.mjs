import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CANVAS_16_9, IR_SCHEMA_VERSION } from '../src/types/ir.ts';
import { validateDeckIR } from '../src/core/ir-schema.ts';
import { initWorkspaceStream, saveDeck, WorkspacePathError } from '../src/core/workspace-store.ts';
import { analyzeMorphLinks, estimateDeckPacing, estimateSlidePacing, runPreflightCheck } from '../src/core/preflight-rules.ts';
import { applyExemplarToDeck, deleteExemplar, listExemplars, loadExemplar, saveExemplar } from '../src/core/exemplar-store.ts';
import { executeAgentTool, getAgentToolSchemas, getAllAgentToolSchemas, getM3AgentToolSchemas } from '../src/core/agent-tools.ts';
import { createCompiler } from '../src/core/compiler.ts';
import { startCoreDaemon } from '../src/server/http-server.ts';

function makeResearchDeck(deckId = 'deck-m3-preflight') {
  return {
    schemaVersion: IR_SCHEMA_VERSION,
    deckId,
    title: 'M3 Preflight & Exemplar Research Deck',
    canvas: DEFAULT_CANVAS_16_9,
    slides: [
      {
        slideId: 's1',
        title: '研究背景与消融实验',
        backgroundHex: '#FFFFFF',
        speakerNotes: '本页介绍科研背景与核心指标对比，English benchmark latency improved by 38 percent across all ablations.',
        blocks: [
          {
            blockId: 'card_hero_s1', kind: 'card', bbox: { x: 48, y: 48, w: 420, h: 180 }, locked: false,
            morphId: 'hero-kpi', partRole: 'frame',
            shape: { preset: 'roundRect', fillHex: '#F4F4F4', strokeHex: '#D9D9D9' },
            children: [
              { blockId: 'card_hero_s1_txt', kind: 'text', bbox: { x: 64, y: 64, w: 380, h: 96 }, locked: false, partRole: 'title', text: { value: '核心方法与跨模态对比实验结果分析', fontFamily: 'Microsoft YaHei', fontSizePt: 18, bold: true } },
            ],
          },
          {
            blockId: 'chart_cited', kind: 'chart', bbox: { x: 500, y: 48, w: 720, h: 260 }, locked: false,
            sourceRef: { uri: 'doi:10.1000/ablation-2026', label: 'Table 2', page: 5 },
            chart: { chartKind: 'bar', title: 'Ablation Accuracy (%)', categories: ['Base', 'Ours'], series: [{ name: 'Top-1', values: [79.1, 91.8], colorHex: '#0F62FE' }], morphMode: 'native_progressive' },
          },
          {
            blockId: 'math_uncited', kind: 'math', bbox: { x: 48, y: 260, w: 420, h: 120 }, locked: false,
            math: { latex: '\\mathcal{L} = \\mathcal{L}_{ce} + \\lambda \\|W\\|_2^2', displayMode: true, fontSizePt: 18 },
          },
          {
            blockId: 'table_uncited', kind: 'table', bbox: { x: 48, y: 410, w: 1172, h: 220 }, locked: false,
            table: { headers: ['Method', 'Top-1', 'Latency'], rows: [['Baseline', '79.1%', '42ms'], ['Ours', '91.8%', '19ms']], fontFamily: 'Microsoft YaHei', fontSizePt: 13 },
          },
        ],
      },
      {
        slideId: 's2',
        title: '第二页结论与平滑过渡',
        backgroundHex: '#FFFFFF',
        speakerNotes: '第二页总结关键结论并展示平滑卡片缩放。',
        blocks: [
          {
            blockId: 'card_hero_s2', kind: 'card', bbox: { x: 48, y: 48, w: 620, h: 220 }, locked: false,
            morphId: 'hero-kpi', partRole: 'frame',
            shape: { preset: 'roundRect', fillHex: '#EDF5FF', strokeHex: '#0F62FE' },
            children: [
              { blockId: 'card_hero_s2_txt', kind: 'text', bbox: { x: 72, y: 72, w: 560, h: 110 }, locked: false, partRole: 'title', text: { value: 'Final Conclusions and Future Work', fontFamily: 'Microsoft YaHei', fontSizePt: 20, bold: true } },
            ],
          },
        ],
      },
    ],
  };
}

test('preflight-rules: 6-dimension gate, mixed CJK/English pacing red-light, citation coverage, WPS & CFF template', () => {
  const deck = makeResearchDeck();

  // 1. Pacing: mixed CJK/English + visual dwell (chart 12s + math 9s + table 10s)
  const s1Pacing = estimateSlidePacing(deck.slides[0], undefined, 0);
  assert.ok(s1Pacing.cjkCharCount > 30 && s1Pacing.latinWordCount > 10);
  assert.equal(s1Pacing.visualElementCount, 3);
  assert.ok(s1Pacing.estimatedSeconds >= 45, `Unexpectedly short slide pacing: ${s1Pacing.estimatedSeconds}s`);

  const passPacing = estimateDeckPacing(deck, 300);
  assert.equal(passPacing.severity, 'pass');
  assert.ok((passPacing.utilizationRatio ?? 1) < 0.9);
  const nearBudget = Math.round(passPacing.totalEstimatedSeconds / 0.95);
  assert.equal(estimateDeckPacing(deck, nearBudget).severity, 'warn');

  // Negative red-light: over-budget defense timing triggers error
  const overBudget = runPreflightCheck(deck, { budgetSeconds: 20, targetHost: 'ppt365' });
  assert.equal(overBudget.ok, false);
  assert.equal(overBudget.severity, 'error');
  assert.equal(overBudget.pacing.severity, 'error');
  assert.ok((overBudget.pacing.deltaSeconds ?? 0) > 0);
  assert.deepEqual(overBudget.checks.map((c) => c.dimension), ['layout', 'fonts', 'morph', 'citations', 'pacing', 'template']);
  assert.equal(overBudget.checks.find((c) => c.dimension === 'pacing')?.severity, 'error');

  // 2. Research citation coverage: 1/3 cited -> warn; 3/3 cited -> pass
  assert.equal(overBudget.citationCoverage.totalResearchBlocks, 3);
  assert.equal(overBudget.citationCoverage.citedBlocks, 1);
  assert.deepEqual(overBudget.citationCoverage.missingBlockIds, ['math_uncited', 'table_uncited']);
  assert.equal(overBudget.checks.find((c) => c.dimension === 'citations')?.severity, 'warn');

  const fullyCited = structuredClone(deck);
  fullyCited.slides[0].blocks[2].sourceRef = { uri: 'arXiv:2601.00001', label: 'Eq. (1)' };
  fullyCited.slides[0].blocks[3].sourceRef = { uri: 'csv://metrics.csv', label: 'Exp Log' };
  const cleanPpt365 = runPreflightCheck(fullyCited, { budgetSeconds: 300, targetHost: 'ppt365' });
  assert.equal(cleanPpt365.ok, true);
  assert.equal(cleanPpt365.citationCoverage.ratio, 1);
  assert.equal(cleanPpt365.checks.find((c) => c.dimension === 'citations')?.severity, 'pass');
  assert.equal(cleanPpt365.checks.find((c) => c.dimension === 'morph')?.severity, 'pass');
  assert.deepEqual(cleanPpt365.flattenedCardIds, ['card_hero_s1', 'card_hero_s2']);

  // 3. WPS degradation turns morph check yellow (warn) & records degradedMorphIds
  const wpsLinks = analyzeMorphLinks(fullyCited, 'wps');
  assert.equal(wpsLinks.targetHost, 'wps');
  assert.ok(wpsLinks.degradedMorphIds.includes('hero-kpi'));
  const wpsReport = runPreflightCheck(fullyCited, { budgetSeconds: 300, targetHost: 'wps' });
  assert.equal(wpsReport.ok, true);
  assert.equal(wpsReport.checks.find((c) => c.dimension === 'morph')?.severity, 'warn');
  assert.ok(wpsReport.checks.find((c) => c.dimension === 'morph')?.details.some((d) => d.includes('WPS')));

  // 4. Negative red-light: CFF .otf risk in templateManifest triggers error on fonts & template
  const cffManifest = {
    templatePath: 'C:/fake/risky.potx', format: 'potx', canvas: DEFAULT_CANVAS_16_9,
    layouts: [{ layoutIndex: 1, name: 'Title', partPath: 'ppt/slideLayouts/slideLayout1.xml', placeholders: [] }],
    sampleSlides: [{ slideIndex: 1, partPath: 'ppt/slides/slide1.xml', shapeCount: 4, isClonableSample: true }],
    hasCffFontRisk: true,
    fontRisks: [{ fontFamily: 'Source Han Sans', source: 'embedded', isCffOtf: true, severity: 'error', message: 'CFF OTF not embeddable' }],
  };
  const cffReport = runPreflightCheck(fullyCited, { budgetSeconds: 300, templateManifest: cffManifest });
  assert.equal(cffReport.ok, false);
  assert.equal(cffReport.templateHasCffRisk, true);
  assert.equal(cffReport.templateSampleSlideCount, 1);
  assert.ok(cffReport.cffFonts.includes('Source Han Sans'));
  assert.equal(cffReport.checks.find((c) => c.dimension === 'fonts')?.severity, 'error');
  assert.equal(cffReport.checks.find((c) => c.dimension === 'template')?.severity, 'error');
});

test('exemplar-store: save/list/load/delete, collision-free nested ID apply & path-traversal red-lights', () => {
  const root = mkdtempSync(join(tmpdir(), 'pptwf-exemplar-'));
  try {
    initWorkspaceStream(root, { streamId: 'lab-ex', name: 'Exemplar Lab', preset: 'research' });
    const deck = makeResearchDeck('deck-ex');

    const ex1 = saveExemplar(root, 'lab-ex', {
      slide: deck.slides[0], title: '双栏消融范式页', tags: ['消融', '双栏', '消融'],
      sourceDeckId: deck.deckId, sourceSlideId: 's1',
    });
    assert.equal(ex1.streamId, 'lab-ex');
    assert.deepEqual(ex1.tags, ['消融', '双栏']);
    assert.equal(ex1.blockCount, 5);

    const ex2 = saveExemplar(root, 'lab-ex', { slide: deck.slides[1], title: '结论范式页', tags: ['结论'] });
    const listed = listExemplars(root, 'lab-ex');
    assert.equal(listed.length, 2);
    assert.equal(listed[0].exemplarId, ex2.exemplarId);
    assert.equal(loadExemplar(root, 'lab-ex', ex1.exemplarId).title, '双栏消融范式页');

    // Apply same exemplar TWICE -> zero slideId or nested blockId collisions, structure preserved
    const first = applyExemplarToDeck(deck, ex1, 1);
    assert.equal(first.deck.slides.length, 3);
    assert.equal(first.deck.slides[1].slideId, first.addedSlideId);
    assert.notEqual(first.addedSlideId, 's1');
    assert.notEqual(first.blockIdMap['card_hero_s1'], 'card_hero_s1');
    assert.notEqual(first.blockIdMap['card_hero_s1_txt'], 'card_hero_s1_txt');
    assert.equal(first.addedSlide.blocks[0].children?.[0].blockId, first.blockIdMap['card_hero_s1_txt']);
    assert.equal(first.addedSlide.blocks[1].chart?.title, 'Ablation Accuracy (%)');
    assert.equal(validateDeckIR(first.deck).ok, true);

    const second = applyExemplarToDeck(first.deck, ex1);
    assert.equal(second.deck.slides.length, 4);
    assert.notEqual(second.addedSlideId, first.addedSlideId);
    assert.notEqual(second.blockIdMap['card_hero_s1'], first.blockIdMap['card_hero_s1']);
    assert.equal(validateDeckIR(second.deck).ok, true);

    assert.equal(deleteExemplar(root, 'lab-ex', ex1.exemplarId), true);
    assert.equal(deleteExemplar(root, 'lab-ex', ex1.exemplarId), false);
    assert.equal(listExemplars(root, 'lab-ex').length, 1);

    // Negative red-lights: path traversal MUST throw WorkspacePathError
    assert.throws(() => saveExemplar(root, '../evil', { slide: deck.slides[0] }), WorkspacePathError);
    assert.throws(() => saveExemplar(root, 'lab-ex', { slide: deck.slides[0], exemplarId: '../escape' }), WorkspacePathError);
    assert.throws(() => loadExemplar(root, 'lab-ex', '../workspace'), WorkspacePathError);
    assert.throws(() => deleteExemplar(root, 'lab-ex', 'sub/evil'), WorkspacePathError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('M3 HTTP routes (401 red-lights + /api/patch M3 fields + preflight/morph-links/exemplars/export-slice) & agent-tools', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pptwf-m3-http-'));
  const mockCompiler = {
    ...createCompiler(),
    async buildSlice(deck, request) {
      return {
        ok: true, deckId: deck.deckId, targetSlideId: request.slideId,
        slideIds: deck.slides.slice(0, Math.min(request.windowSize ?? 3, deck.slides.length)).map((s) => s.slideId),
        slideIndices: [0, 1].slice(0, deck.slides.length), pptxPath: request.outputPptxPath, elapsedMs: 12,
        postProc: {
          pptxPath: request.outputPptxPath, modified: true, slideCount: Math.min(2, deck.slides.length),
          appliedMorphNameCount: 2, strippedLeakCount: 0, strippedLeaks: [], morphTransitionSlides: [2],
          removedBareTransitionCount: 0, injectedGhostCount: 0, flattenedCardIds: ['card_hero_s1'],
        },
      };
    },
  };

  const daemon = await startCoreDaemon({ workspacesRoot: root, port: 0, compiler: mockCompiler });
  try {
    const headers = { authorization: `Bearer ${daemon.token}`, 'content-type': 'application/json' };
    const api = (path, method = 'GET', body) =>
      fetch(`${daemon.url}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

    // 1. Negative 401 red-lights on ALL M3 endpoints (missing token & wrong token)
    const m3Checks = [
      ['/api/preflight', 'POST'], ['/api/export-slice', 'POST'], ['/api/morph-links/m3-lab/deck-m3', 'GET'],
      ['/api/workspaces/m3-lab/exemplars', 'GET'], ['/api/workspaces/m3-lab/exemplars', 'POST'],
      ['/api/workspaces/m3-lab/exemplars/ex-1', 'DELETE'], ['/api/workspaces/m3-lab/exemplars/ex-1/apply', 'POST'],
    ];
    for (const [path, method] of m3Checks) {
      assert.equal((await fetch(`${daemon.url}${path}`, { method })).status, 401, `Expected 401 on ${method} ${path}`);
      assert.equal((await fetch(`${daemon.url}${path}`, { method, headers: { authorization: 'Bearer bad-token' } })).status, 401);
    }

    initWorkspaceStream(root, { streamId: 'm3-lab', name: 'M3 Lab', preset: 'research' });
    saveDeck(root, 'm3-lab', makeResearchDeck('deck-m3'));

    // 2. Verify M3 patch fields (morphEnter / morphDurationMs / targetHost) via /api/patch + invalid rejection
    const m3PatchRes = await api('/api/patch', 'POST', {
      streamId: 'm3-lab', deckId: 'deck-m3',
      ops: [
        { op: 'block_patch', slideId: 's2', blockId: 'card_hero_s2', patch: { morphEnter: 'ghost' } },
        { op: 'slide_patch', slideId: 's2', patch: { morphDurationMs: 800, targetHost: 'wps' } },
      ],
    });
    assert.equal(m3PatchRes.status, 200);
    const patchedDeck = (await m3PatchRes.json()).deck;
    assert.equal(patchedDeck.slides[1].blocks[0].morphEnter, 'ghost');
    assert.equal(patchedDeck.slides[1].morphDurationMs, 800);
    assert.equal(patchedDeck.slides[1].targetHost, 'wps');
    assert.equal((await api('/api/patch', 'POST', {
      streamId: 'm3-lab', deckId: 'deck-m3', op: { op: 'slide_patch', slideId: 's2', patch: { morphDurationMs: -10, targetHost: 'invalid_host' } },
    })).status, 400);

    // 3. GET /api/morph-links & POST /api/preflight (+ negative 400 on bad budgetSeconds)
    const linksJson = await (await api('/api/morph-links/m3-lab/deck-m3?targetHost=wps')).json();
    assert.equal(linksJson.links.targetHost, 'wps');
    assert.ok(linksJson.links.degradedMorphIds.includes('hero-kpi'));

    const preJson = await (await api('/api/preflight', 'POST', { streamId: 'm3-lab', deckId: 'deck-m3', budgetSeconds: 15, targetHost: 'wps' })).json();
    assert.equal(preJson.report.checks.length, 6);
    assert.equal(preJson.report.pacing.severity, 'error');
    assert.equal(preJson.report.ok, false);
    assert.equal((await api('/api/preflight', 'POST', { streamId: 'm3-lab', deckId: 'deck-m3', budgetSeconds: -5 })).status, 400);

    // 4. Exemplar HTTP CRUD + apply + negative 404/400 red-lights
    const saveExRes = await api('/api/workspaces/m3-lab/exemplars', 'POST', { deckId: 'deck-m3', slideId: 's1', title: 'HTTP 范式页', tags: ['答辩'] });
    assert.equal(saveExRes.status, 201);
    const exId = (await saveExRes.json()).exemplar.exemplarId;
    assert.equal((await (await api('/api/workspaces/m3-lab/exemplars')).json()).exemplars.length, 1);

    const applyExJson = await (await api(`/api/workspaces/m3-lab/exemplars/${encodeURIComponent(exId)}/apply`, 'POST', { deckId: 'deck-m3', insertIndex: 1 })).json();
    assert.equal(applyExJson.deck.slides.length, 3);
    assert.ok(applyExJson.addedSlideId && applyExJson.snapshot?.snapshotId);

    assert.equal((await api(`/api/workspaces/m3-lab/exemplars/${encodeURIComponent(exId)}`, 'DELETE')).status, 200);
    assert.equal((await api(`/api/workspaces/m3-lab/exemplars/${encodeURIComponent(exId)}`, 'DELETE')).status, 404);
    assert.equal((await api('/api/workspaces/m3-lab/exemplars/..%2Fevil', 'DELETE')).status, 400);

    // 5. POST /api/export-slice + 404 red-light on missing slideId
    assert.equal((await (await api('/api/export-slice', 'POST', { streamId: 'm3-lab', deckId: 'deck-m3', slideId: 's1', windowSize: 2 })).json()).ok, true);
    assert.equal((await api('/api/export-slice', 'POST', { streamId: 'm3-lab', deckId: 'deck-m3', slideId: 'ghost-404' })).status, 404);

    // 6. Standardized agent-tools M3 primitives (16 M2 preserved + 5 M3 registered = 21 total)
    assert.equal(getAgentToolSchemas().length, 16);
    assert.equal(getM3AgentToolSchemas().length, 5);
    assert.equal(getAllAgentToolSchemas().length, 21);

    const ctx = { workspacesRoot: root, compiler: mockCompiler };
    const preTool = await executeAgentTool(ctx, { name: 'deck_preflight', arguments: { streamId: 'm3-lab', deckId: 'deck-m3', budgetSeconds: 300 } });
    assert.equal(preTool.ok, true);
    assert.equal(preTool.data.report.checks.length, 6);
    assert.equal((await executeAgentTool(ctx, { name: 'deck_preflight', arguments: { streamId: 'm3-lab', deckId: 'deck-m3', targetHost: 'bad_host' } })).ok, false);

    const exSaveTool = await executeAgentTool(ctx, { name: 'exemplar_save', arguments: { streamId: 'm3-lab', deckId: 'deck-m3', slideId: 's2', title: 'Tool Exemplar', tags: ['cli'] } });
    assert.equal(exSaveTool.ok, true);
    const toolExId = exSaveTool.data.exemplar.exemplarId;
    assert.equal((await executeAgentTool(ctx, { name: 'exemplar_list', arguments: { streamId: 'm3-lab' } })).data.exemplars.length, 1);
    assert.equal((await executeAgentTool(ctx, { name: 'exemplar_apply', arguments: { streamId: 'm3-lab', deckId: 'deck-m3', exemplarId: toolExId } })).data.deck.slides.length, 4);
    assert.equal((await executeAgentTool(ctx, { name: 'deck_export_slice', arguments: { streamId: 'm3-lab', deckId: 'deck-m3', slideId: 's1', windowSize: 2 } })).ok, true);

    const badSliceTool = await executeAgentTool(ctx, { name: 'deck_export_slice', arguments: { streamId: 'm3-lab', deckId: 'deck-m3', slideId: 's1', fileName: '../evil.pptx' } });
    assert.equal(badSliceTool.ok, false);
    assert.equal(badSliceTool.error?.code, 'PATH_TRAVERSAL');
  } finally {
    await daemon.close();
    rmSync(root, { recursive: true, force: true });
  }
});
