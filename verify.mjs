/**
 * Verification Entrypoint for engineering-guard (`--fast` and `--full`).
 * - Always runs `npx tsc --noEmit`, plus `npx tsc -p tsconfig.ui.json --noEmit` if present.
 * - Auto-discovers `tests/m*-*.test.mjs` in deterministic sorted order:
 *     - files ending with `-e2e.test.mjs` run under `--full` only;
 *     - all other matching files run under both `--fast` and `--full`.
 * Zero files are written inside the project tree (all test artifacts stay in os.tmpdir()).
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = dirname(fileURLToPath(import.meta.url));
const TESTS_DIR = join(PROJECT_ROOT, 'tests');
const SUITE_PATTERN = /^m\d+-.*\.test\.mjs$/;
const E2E_SUFFIX = '-e2e.test.mjs';

function parseCliMode(argv) {
  const flags = argv.slice(2);
  let mode = 'fast';
  for (const arg of flags) {
    if (arg === '--full') {
      mode = 'full';
    } else if (arg === '--fast') {
      mode = 'fast';
    } else {
      console.error(`[verify] Unknown argument: ${arg}. Supported flags: --fast, --full`);
      process.exit(2);
    }
  }
  return mode;
}

function discoverTestSuites() {
  if (!existsSync(TESTS_DIR)) {
    console.error(`[verify] FAIL: tests directory not found at ${TESTS_DIR}`);
    process.exit(1);
  }
  const matched = readdirSync(TESTS_DIR)
    .filter((name) => SUITE_PATTERN.test(name))
    .sort();
  const fastSuites = [];
  const fullOnlySuites = [];
  for (const name of matched) {
    const rel = `tests/${name}`;
    if (name.endsWith(E2E_SUFFIX)) {
      fullOnlySuites.push(rel);
    } else {
      fastSuites.push(rel);
    }
  }
  if (fastSuites.length === 0) {
    console.error('[verify] FAIL: no fast test suites matched tests/m*-*.test.mjs');
    process.exit(1);
  }
  return { fastSuites, fullOnlySuites };
}

function runStep(label, command, args, useShell = false) {
  const t0 = performance.now();
  const opts = { cwd: PROJECT_ROOT, stdio: 'inherit', shell: useShell, windowsHide: true };
  const res = useShell
    ? spawnSync([command, ...args].join(' '), opts)
    : spawnSync(command, args, opts);
  const ms = Math.round(performance.now() - t0);
  if (res.error) {
    console.error(`[verify] FAIL (${label}): ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error(`[verify] FAIL (${label}) exit=${res.status} (${ms}ms)`);
    process.exit(res.status ?? 1);
  }
  console.log(`[verify] PASS (${label}) in ${ms}ms`);
}

function main() {
  const mode = parseCliMode(process.argv);
  const tStart = performance.now();
  const useShell = process.platform === 'win32';

  runStep('tsc --noEmit', 'npx', ['tsc', '--noEmit'], useShell);
  if (existsSync(join(PROJECT_ROOT, 'tsconfig.ui.json'))) {
    runStep('tsc -p tsconfig.ui.json --noEmit', 'npx', ['tsc', '-p', 'tsconfig.ui.json', '--noEmit'], useShell);
  }

  const { fastSuites, fullOnlySuites } = discoverTestSuites();
  const testFiles = mode === 'full'
    ? [...fastSuites, ...fullOnlySuites]
    : [...fastSuites];

  runStep(
    `node --test (${mode})`,
    process.execPath,
    ['--test', ...testFiles],
    false,
  );

  const totalMs = Math.round(performance.now() - tStart);
  console.log(`[verify] ALL OK mode=${mode} suites=${testFiles.length} totalMs=${totalMs}`);
}

main();
