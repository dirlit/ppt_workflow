import { spawn, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readdirSync, statSync } from 'node:fs';

const root = dirname(fileURLToPath(import.meta.url));
const flags = process.argv.slice(2);
for (const f of flags) {
  if (f !== '--fast' && f !== '--full') { console.error(`[verify] Unsupported flag: ${f}`); process.exit(2); }
}
const fastOnly = flags.includes('--fast');
const tDir = join(root, 'tests');
const targets = readdirSync(tDir)
  .filter((n) => n.startsWith('test_') && n.endsWith('.py') && (!fastOnly || n !== 'test_live_powerpoint_e2e.py'))
  .sort((a, b) => statSync(join(tDir, b)).size - statSync(join(tDir, a)).size)
  .map((n) => `tests.${n.slice(0, -3)}`);
const py = ['python', 'python3'].find((c) => spawnSync(c, ['--version'], { stdio: 'ignore', windowsHide: true }).status === 0);
if (!py) { console.error('[verify] FAIL: python not found'); process.exit(1); }

const runOne = (mod) => new Promise((resolve) => {
  const p = spawn(py, ['-m', 'unittest', '-v', mod], { cwd: root, windowsHide: true });
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { out += d; });
  p.on('close', (code) => {
    process.stderr.write(`[verify] ${code === 0 ? 'PASS' : 'FAIL'} ${mod}\n${code === 0 ? '' : out}`);
    resolve(code ?? 1);
  });
});

let failed = 0;
await Promise.all(Array.from({ length: Math.min(4, targets.length) }, async () => {
  while (targets.length) if ((await runOne(targets.shift())) !== 0) failed = 1;
}));
process.exit(failed);
