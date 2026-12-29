import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readdirSync } from 'node:fs';

const root = dirname(fileURLToPath(import.meta.url));
const flags = process.argv.slice(2);
for (const f of flags) {
  if (f !== '--fast' && f !== '--full') {
    console.error(`[verify] Unsupported flag: ${f}`);
    process.exit(2);
  }
}
const fastOnly = flags.includes('--fast');
const testsDir = join(root, 'tests');
const targets = readdirSync(testsDir)
  .filter((n) => n.startsWith('test_') && n.endsWith('.py'))
  .filter((n) => !fastOnly || n !== 'test_live_powerpoint_e2e.py')
  .sort()
  .map((n) => `tests.${n.slice(0, -3)}`);

const args = ['-m', 'unittest', '-v', ...targets];
let res = spawnSync('python', args, { cwd: root, stdio: 'inherit', windowsHide: true });
if (res.error) {
  res = spawnSync('python3', args, { cwd: root, stdio: 'inherit', windowsHide: true });
}
if (res.error) {
  console.error(`[verify] FAIL: ${res.error.message}`);
  process.exit(1);
}
process.exit(res.status ?? 1);
