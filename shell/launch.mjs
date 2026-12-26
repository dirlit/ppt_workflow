/**
 * Minimal cross-platform desktop launcher for ppt_workflow.
 * Resolves the local Electron executable directly and strips inherited `ELECTRON_RUN_AS_NODE`
 * (commonly set by VS Code / IDE integrated terminals) before launching `dist/shell/main.js`.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = resolve(THIS_DIR, '..');

export function resolveLocalElectronExecutable(options = {}) {
  const projectRoot = options.projectRoot ?? PROJECT_ROOT;
  const platform = options.platform ?? process.platform;
  const relExe = platform === 'win32'
    ? 'electron.exe'
    : platform === 'darwin'
      ? join('Electron.app', 'Contents', 'MacOS', 'Electron')
      : 'electron';
  const executablePath = join(projectRoot, 'node_modules', 'electron', 'dist', relExe);
  if (!existsSync(executablePath)) {
    throw new Error(`Electron binary not found at ${executablePath}. Run "npm install" first.`);
  }
  return executablePath;
}

export function buildCleanElectronEnv(env = process.env) {
  const next = { ...env };
  delete next.ELECTRON_RUN_AS_NODE;
  return next;
}

export function launchDesktopApp(extraArgs = process.argv.slice(2)) {
  const mainEntry = join(PROJECT_ROOT, 'dist', 'shell', 'main.js');
  if (!existsSync(mainEntry)) {
    throw new Error(`Missing built shell entry: ${mainEntry}. Run "npm run build:shell" first.`);
  }
  const executablePath = resolveLocalElectronExecutable();
  const child = spawn(executablePath, [mainEntry, ...extraArgs], {
    cwd: PROJECT_ROOT,
    env: buildCleanElectronEnv(process.env),
    stdio: 'inherit',
  });
  child.once('error', (err) => {
    console.error('[launch] Failed to start Electron:', err.message);
    process.exit(1);
  });
  child.once('exit', (code, signal) => {
    if (signal) process.exit(1);
    process.exit(code ?? 0);
  });
  return child;
}

const isDirectEntry = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirectEntry) {
  launchDesktopApp();
}
