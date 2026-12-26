/**
 * Desktop launcher unit & contract tests (local Electron resolution + env hygiene).
 * Runs fully offline inside os.tmpdir() with zero project-tree mutations.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildCleanElectronEnv,
  resolveLocalElectronExecutable,
} from '../shell/launch.mjs';

test('buildCleanElectronEnv strips ELECTRON_RUN_AS_NODE without mutating input', () => {
  const original = { PATH: 'C:\\Windows', ELECTRON_RUN_AS_NODE: '1', PPTWF_KEEP: 'yes' };
  const cleaned = buildCleanElectronEnv(original);
  assert.equal('ELECTRON_RUN_AS_NODE' in cleaned, false);
  assert.equal(cleaned.PPTWF_KEEP, 'yes');
  assert.equal(original.ELECTRON_RUN_AS_NODE, '1');
});

test('resolveLocalElectronExecutable finds platform-specific local electron binary', () => {
  const root = mkdtempSync(join(tmpdir(), 'pptwf-launch-test-'));
  try {
    const fakeDist = join(root, 'node_modules', 'electron', 'dist');
    mkdirSync(fakeDist, { recursive: true });
    writeFileSync(join(fakeDist, 'electron.exe'), 'FAKE_WIN', 'utf8');
    writeFileSync(join(fakeDist, 'electron'), 'FAKE_LINUX', 'utf8');

    assert.equal(
      resolveLocalElectronExecutable({ projectRoot: root, platform: 'win32' }),
      join(fakeDist, 'electron.exe'),
    );
    assert.equal(
      resolveLocalElectronExecutable({ projectRoot: root, platform: 'linux' }),
      join(fakeDist, 'electron'),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveLocalElectronExecutable throws clear error when binary is missing (red-light)', () => {
  const emptyProj = mkdtempSync(join(tmpdir(), 'pptwf-launch-missing-'));
  try {
    assert.throws(
      () => resolveLocalElectronExecutable({ projectRoot: emptyProj, platform: 'win32' }),
      /Electron binary not found/,
    );
  } finally {
    rmSync(emptyProj, { recursive: true, force: true });
  }
});
