/**
 * M1 Verification Entrypoint for engineering-guard (`--fast` and `--full`).
 * - Always runs `npx tsc --noEmit` first.
 * - `--fast`: runs deterministic unit & contract tests (core, lock-guard, SFNT, lint).
 * - `--full`: additionally runs E2E OfficeCLI sidecar compilation, HTML render timing,
 *             template inspection, bbox alignment, and OOXML unpack validation.
 * Zero files are written inside the project tree (all test artifacts stay in os.tmpdir()).
 */

import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = dirname(fileURLToPath(import.meta.url));
const FAST_SUITES = [
  'tests/m1-core-guard.test.mjs',
  'tests/m1-sfnt-lint.test.mjs',
];
const FULL_ONLY_SUITES = [
  'tests/m1-compile-e2e.test.mjs',
];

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

  runStep('tsc --noEmit', 'npx', ['tsc', '--noEmit'], process.platform === 'win32');

  const testFiles = mode === 'full'
    ? [...FAST_SUITES, ...FULL_ONLY_SUITES]
    : [...FAST_SUITES];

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
