import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEFAULT_CANVAS_16_9, IR_SCHEMA_VERSION } from '../src/types/ir.ts';
import { initWorkspaceStream, saveDeck, WorkspacePathError } from '../src/core/workspace-store.ts';
import {
  createSnapshot, diffDecks, diffSnapshots, listSnapshots, loadSnapshot, rollbackToSnapshot,
} from '../src/core/snapshot-store.ts';
import { executeAgentTool, getAgentToolSchemas } from '../src/core/agent-tools.ts';
import { requestByokBlockPatch } from '../src/core/byok-client.ts';
import { startCoreDaemon } from '../src/server/http-server.ts';

const CLI_ENTRY = resolve(import.meta.dirname, '..', 'src', 'cli', 'pptwf-cli.ts');

function makeDeck(deckId = 'deck-m2-daemon') {
  return {
    schemaVersion: IR_SCHEMA_VERSION, deckId, title: 'M2 Daemon Test Deck', canvas: DEFAULT_CANVAS_16_9,
    slides: [{
      slideId: 's1', title: 'Intro', backgroundHex: '#FFFFFF',
      blocks: [
        { blockId: 'blk-locked', kind: 'text', bbox: { x: 48, y: 40, w: 500, h: 80 }, locked: true, text: { value: 'Locked Title', fontFamily: 'Microsoft YaHei', fontSizePt: 22, bold: true } },
        { blockId: 'blk-body', kind: 'text', bbox: { x: 48, y: 150, w: 540, h: 160 }, locked: false, text: { value: 'Original Body Copy', fontFamily: 'Microsoft YaHei', fontSizePt: 14 } },
        { blockId: 'blk-drop', kind: 'shape', bbox: { x: 640, y: 150, w: 200, h: 120 }, locked: false, shape: { preset: 'rect', fillHex: '#EDF5FF' } },
      ],
    }],
  };
}

function collectAllFilesText(dir) {
  let out = '';
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    out += entry.isDirectory() ? collectAllFilesText(full) : readFileSync(full, 'utf8');
  }
  return out;
}

test('snapshot-store: create/list/diff changedBlockIds, byte-exact rollback & traversal red-lights', () => {
  const root = mkdtempSync(join(tmpdir(), 'pptwf-snap-'));
  try {
    initWorkspaceStream(root, { streamId: 'lab-a', name: 'Lab A', preset: 'research' });
    const v1 = makeDeck();
    const deckPath = saveDeck(root, 'lab-a', v1);
    const v1RawBytes = readFileSync(deckPath);
    const snap1 = createSnapshot(root, 'lab-a', v1, { summary: 'Initial v1' });

    const v2 = structuredClone(v1);
    v2.slides[0].blocks[1].text.value = 'Modified Body v2';
    v2.slides[0].blocks = v2.slides[0].blocks.filter((b) => b.blockId !== 'blk-drop');
    v2.slides[0].blocks.push({ blockId: 'blk-added', kind: 'math', bbox: { x: 640, y: 300, w: 400, h: 100 }, locked: false, math: { latex: 'E=mc^2', displayMode: true } });
    saveDeck(root, 'lab-a', v2);
    const snap2 = createSnapshot(root, 'lab-a', v2, { previousDeck: v1, parentSnapshotId: snap1.snapshotId });

    const listed = listSnapshots(root, 'lab-a', v1.deckId);
    assert.equal(listed.length, 2);
    assert.equal(listed[0].snapshotId, snap2.snapshotId);
    assert.deepEqual(listed[0].changedBlockIds, ['blk-added', 'blk-body', 'blk-drop']);

    const diff = diffSnapshots(root, 'lab-a', v1.deckId, snap1.snapshotId, snap2.snapshotId);
    assert.deepEqual(diff.addedBlockIds, ['blk-added']);
    assert.deepEqual(diff.modifiedBlockIds, ['blk-body']);
    assert.deepEqual(diff.removedBlockIds, ['blk-drop']);
    assert.deepEqual(diff.changedBlockIds, ['blk-added', 'blk-body', 'blk-drop']);
    assert.ok(diff.capsules.length >= 3);
    assert.deepEqual(diffDecks(v1, v1).changedBlockIds, []);

    const rolled = rollbackToSnapshot(root, 'lab-a', v1.deckId, snap1.snapshotId);
    assert.deepEqual(rolled.deck, v1);
    assert.equal(Buffer.compare(readFileSync(deckPath), v1RawBytes), 0, 'Rollback must restore byte-exact JSON');

    assert.throws(() => loadSnapshot(root, 'lab-a', v1.deckId, '../evil'), WorkspacePathError);
    assert.throws(() => loadSnapshot(root, 'lab-a', v1.deckId, 'snap_missing_404'), /ENOENT/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('agent-tools & pptwf-cli.ts: 16 schemas, lock denial, CLI subprocess & --mcp-stdio JSON-RPC 2.0', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pptwf-cli-'));
  try {
    assert.equal(getAgentToolSchemas().length, 16);
    const ctx = { workspacesRoot: root };
    const call = (name, args) => executeAgentTool(ctx, { name, arguments: args });

    assert.equal((await call('workspace_create', { streamId: 'cli-stream', name: 'CLI Stream', preset: 'research' })).ok, true);
    assert.equal((await call('deck_save', { streamId: 'cli-stream', deck: makeDeck('cli-deck') })).ok, true);
    assert.equal((await call('block_patch', {
      streamId: 'cli-stream', deckId: 'cli-deck', slideId: 's1', blockId: 'blk-body',
      patch: { text: { value: 'CLI Patched', fontFamily: 'Microsoft YaHei', fontSizePt: 14 } },
    })).ok, true);
    assert.equal((await call('slide_patch', { streamId: 'cli-stream', deckId: 'cli-deck', slideId: 's1', patch: { speakerNotes: 'Note A' } })).ok, true);

    const lockDenied = await call('block_patch', {
      streamId: 'cli-stream', deckId: 'cli-deck', slideId: 's1', blockId: 'blk-locked',
      patch: { text: { value: 'Illegal', fontFamily: 'Microsoft YaHei', fontSizePt: 22 } },
    });
    assert.equal(lockDenied.ok, false);
    assert.equal(lockDenied.error?.code, 'LOCK_VIOLATION');
    assert.equal((await call('no_such_tool', {})).error?.code, 'UNKNOWN_TOOL');

    const cliRun = spawnSync(process.execPath, [CLI_ENTRY, '--workspaces', root, 'workspace_list'], { encoding: 'utf8', windowsHide: true });
    assert.equal(cliRun.status, 0, cliRun.stderr);
    const cliJson = JSON.parse(cliRun.stdout);
    assert.equal(cliJson.ok, true);
    assert.equal(cliJson.data.streams[0].streamId, 'cli-stream');

    const mcpInput = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'deck_get', arguments: { streamId: 'cli-stream', deckId: 'cli-deck' } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'block_patch', arguments: { streamId: 'cli-stream', deckId: 'cli-deck', slideId: 's1', blockId: 'blk-locked', patch: { bbox: { x: 10, y: 10, w: 100, h: 50 } } } } },
      { jsonrpc: '2.0', id: 5, method: 'nonexistent/method' },
    ].map((m) => JSON.stringify(m)).join('\n') + '\n';

    const mcpRun = spawnSync(process.execPath, [CLI_ENTRY, '--workspaces', root, '--mcp-stdio'], { input: mcpInput, encoding: 'utf8', windowsHide: true });
    assert.equal(mcpRun.status, 0, mcpRun.stderr);
    const responses = mcpRun.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(responses.length, 5, 'Notification must not emit a response');
    assert.equal(responses[0].result.serverInfo.name, 'pptwf-mcp');
    assert.equal(responses[1].result.tools.length, 16);
    assert.equal(responses[2].result.isError, false);
    assert.equal(responses[2].result.structuredContent.data.deck.slides[0].speakerNotes, 'Note A');
    assert.equal(responses[3].result.isError, true);
    assert.equal(responses[3].result.structuredContent.error.code, 'LOCK_VIOLATION');
    assert.equal(responses[4].error.code, -32601);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('byok-client: OpenAI / Gemini / Anthropic request protocols, patch parsing & redacted error red-lights', async () => {
  const deck = makeDeck();
  const samplePatchJson = JSON.stringify({
    summary: 'Refined body wording',
    ops: [{ op: 'block_patch', slideId: 's1', blockId: 'blk-body', patch: { text: { value: 'AI Refined Copy', fontFamily: 'Microsoft YaHei', fontSizePt: 14 } } }],
  });

  const captured = [];
  const runProvider = (provider, apiKey, model, replyBody) =>
    requestByokBlockPatch({ deck, slideId: 's1', instruction: 'Tighten copy', selectedBlockIds: ['blk-body'], config: { provider, apiKey, model } }, {
      fetchImpl: async (url, init) => {
        captured.push({ provider, url: String(url), headers: init?.headers, body: JSON.parse(String(init?.body)) });
        return new Response(JSON.stringify(replyBody), { status: 200 });
      },
    });

  const oRes = await runProvider('openai', 'sk-openai-secret-999', 'gpt-4o-mini', { choices: [{ message: { content: `\`\`\`json\n${samplePatchJson}\n\`\`\`` } }] });
  const gRes = await runProvider('gemini', 'AIza-gemini-secret-888', 'gemini-2.5-flash', { candidates: [{ content: { parts: [{ text: samplePatchJson }] } }] });
  const aRes = await runProvider('anthropic', 'sk-ant-secret-777', 'claude-3-5-sonnet-latest', { content: [{ type: 'text', text: samplePatchJson }] });
  assert.equal(oRes.ok && gRes.ok && aRes.ok, true);
  assert.equal(oRes.ops.length, 1);

  assert.match(captured[0].url, /\/chat\/completions$/);
  assert.equal(captured[0].headers['authorization'], 'Bearer sk-openai-secret-999');
  assert.equal(captured[0].body.response_format.type, 'json_object');
  assert.match(captured[1].url, /\/models\/gemini-2\.5-flash:generateContent$/);
  assert.equal(captured[1].headers['x-goog-api-key'], 'AIza-gemini-secret-888');
  assert.ok(captured[1].body.systemInstruction && captured[1].body.contents);
  assert.match(captured[2].url, /\/messages$/);
  assert.equal(captured[2].headers['x-api-key'], 'sk-ant-secret-777');
  assert.equal(captured[2].headers['anthropic-version'], '2023-06-01');

  const secretKey = 'sk-must-never-leak-42';
  const httpErr = await requestByokBlockPatch(
    { deck, slideId: 's1', instruction: 'Edit', config: { provider: 'openai', apiKey: secretKey, model: 'gpt-4o-mini' } },
    { fetchImpl: async () => new Response(`Invalid key: ${secretKey}`, { status: 401 }) },
  );
  assert.equal(httpErr.ok, false);
  assert.equal(httpErr.error?.code, 'HTTP_ERROR');
  assert.equal(httpErr.error?.status, 401);
  assert.equal(httpErr.error?.message.includes(secretKey), false, 'API key must be redacted in errors');

  const parseErr = await requestByokBlockPatch(
    { deck, slideId: 's1', instruction: 'Edit', config: { provider: 'openai', apiKey: secretKey, model: 'gpt-4o-mini' } },
    { fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: 'not json' } }] }), { status: 200 }) },
  );
  assert.equal(parseErr.error?.code, 'PATCH_PARSE_ERROR');

  const badOpErr = await requestByokBlockPatch(
    { deck, slideId: 's1', instruction: 'Edit', config: { provider: 'openai', apiKey: secretKey, model: 'gpt-4o-mini' } },
    { fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"ops":[{"op":"hack_op"}]}' } }] }), { status: 200 }) },
  );
  assert.equal(badOpErr.error?.code, 'PATCH_VALIDATION_ERROR');

  let fetchCalled = false;
  const badCfg = await requestByokBlockPatch(
    { deck, slideId: 's1', instruction: 'Edit', config: { provider: 'openai', apiKey: '   ', model: 'gpt-4o-mini' } },
    { fetchImpl: async () => { fetchCalled = true; return new Response('', { status: 200 }); } },
  );
  assert.equal(badCfg.error?.code, 'INVALID_CONFIG');
  assert.equal(fetchCalled, false);
});

test('http-server: 127.0.0.1:0, 401 auth red-lights, stream->deck->patch+snapshot->lint->AI->rollback E2E & zero key on disk', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pptwf-http-'));
  const secretKey = 'sk-ephemeral-memory-only-987654';
  const mockFetch = async () => new Response(JSON.stringify({
    choices: [{
      message: {
        content: JSON.stringify({
          summary: `Updated by AI (${secretKey})`,
          ops: [{ op: 'block_patch', slideId: 's1', blockId: 'blk-body', patch: { text: { value: 'AI Applied Text', fontFamily: 'Microsoft YaHei', fontSizePt: 14 } } }],
        }),
      },
    }],
  }), { status: 200 });

  const daemon = await startCoreDaemon({ workspacesRoot: root, port: 0, fetchImpl: mockFetch });
  try {
    assert.equal(daemon.host, '127.0.0.1');
    assert.ok(daemon.port > 0);
    const headers = { authorization: `Bearer ${daemon.token}`, 'content-type': 'application/json' };
    const api = (path, method = 'GET', body) =>
      fetch(`${daemon.url}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

    const healthRes = await fetch(`${daemon.url}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthText = await healthRes.text();
    assert.equal(JSON.parse(healthText).status, 'healthy');
    assert.equal(healthText.includes(daemon.token), false);

    // Red-lights: missing token and wrong token MUST return 401
    assert.equal((await fetch(`${daemon.url}/api/workspaces`)).status, 401);
    assert.equal((await fetch(`${daemon.url}/api/workspaces`, { headers: { authorization: 'Bearer wrong-token' } })).status, 401);

    assert.equal((await api('/api/workspaces', 'POST', { streamId: 'http-lab', name: 'HTTP Lab', preset: 'research' })).status, 201);

    const deck = makeDeck('http-deck');
    const saveJson = await (await api('/api/decks/http-lab/http-deck', 'PUT', { deck, summary: 'Init HTTP deck' })).json();
    const snap0Id = saveJson.snapshot.snapshotId;

    const patchRes = await api('/api/patch', 'POST', {
      streamId: 'http-lab', deckId: 'http-deck', summary: 'Update body text',
      op: { op: 'block_patch', slideId: 's1', blockId: 'blk-body', patch: { text: { value: 'Patched via HTTP', fontFamily: 'Microsoft YaHei', fontSizePt: 14 } } },
    });
    assert.equal(patchRes.status, 200);
    assert.deepEqual((await patchRes.json()).diff.modifiedBlockIds, ['blk-body']);

    // Hard lock 409 red-light + multi-op resolution ('unlock_temp' -> 200)
    const multiOps = [
      { op: 'slide_patch', slideId: 's1', patch: { title: 'Batch With Locked' } },
      { op: 'block_patch', slideId: 's1', blockId: 'blk-locked', patch: { text: { value: 'Override Locked', fontFamily: 'Microsoft YaHei', fontSizePt: 22 } } },
    ];
    const lockedRes = await api('/api/patch', 'POST', { streamId: 'http-lab', deckId: 'http-deck', ops: multiOps });
    assert.equal(lockedRes.status, 409);
    assert.equal((await lockedRes.json()).code, 'LOCK_VIOLATION');

    const resolvedRes = await api('/api/patch', 'POST', { streamId: 'http-lab', deckId: 'http-deck', resolution: 'unlock_temp', ops: multiOps });
    assert.equal(resolvedRes.status, 200);
    const resolvedJson = await resolvedRes.json();
    assert.equal(resolvedJson.deck.slides[0].blocks[0].text.value, 'Override Locked');
    assert.equal(resolvedJson.deck.slides[0].blocks[0].locked, true);

    const lintJson = await (await api('/api/lint', 'POST', { streamId: 'http-lab', deckId: 'http-deck' })).json();
    assert.equal(lintJson.lint.ok, true);

    const aiRes = await api('/api/ai/instruct', 'POST', {
      streamId: 'http-lab', deckId: 'http-deck', slideId: 's1', instruction: 'Polish body',
      config: { provider: 'openai', apiKey: secretKey, model: 'gpt-4o-mini' }, autoApply: true,
    });
    assert.equal(aiRes.status, 200);
    assert.equal((await aiRes.json()).applied, true);

    const snapsJson = await (await api('/api/snapshots/http-lab/http-deck')).json();
    assert.equal(snapsJson.snapshots.length, 4);

    const rbRes = await api('/api/snapshots/rollback', 'POST', { streamId: 'http-lab', deckId: 'http-deck', snapshotId: snap0Id });
    assert.equal(rbRes.status, 200);
    assert.deepEqual((await rbRes.json()).deck, deck);

    assert.equal(collectAllFilesText(root).includes(secretKey), false, 'BYOK API key leaked onto disk!');
  } finally {
    await daemon.close();
    rmSync(root, { recursive: true, force: true });
  }
});
