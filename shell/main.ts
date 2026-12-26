import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

interface DaemonConnection {
  readonly url: string;
  readonly token: string;
  readonly port: number;
  readonly host: string;
  readonly pid: number;
}

interface PickFileOptions {
  readonly title?: string;
  readonly extensions?: readonly string[];
}

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = basename(dirname(THIS_DIR)) === 'dist'
  ? resolve(THIS_DIR, '..', '..')
  : resolve(THIS_DIR, '..');
const PRELOAD_PATH = resolve(PROJECT_ROOT, 'shell', 'preload.cjs');
const DAEMON_ENTRY = resolve(PROJECT_ROOT, 'src', 'server', 'http-server.ts');
const STATIC_UI_DIR = resolve(PROJECT_ROOT, 'dist', 'ui');
const STARTUP_TIMEOUT_MS = 15000;

let daemonProc: ChildProcess | null = null;
let daemonConn: DaemonConnection | null = null;
let mainWindow: BrowserWindow | null = null;

function readArgValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return undefined;
}

function resolveWorkspacesDir(): string {
  const explicit = readArgValue('--workspaces');
  if (explicit) return resolve(explicit);
  return resolve(app.getPath('userData'), 'workspaces');
}

function parseConnectionLine(line: string): DaemonConnection | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(trimmed) as Partial<DaemonConnection>;
    if (
      typeof parsed.url === 'string' &&
      typeof parsed.token === 'string' &&
      typeof parsed.port === 'number' &&
      typeof parsed.host === 'string'
    ) {
      return {
        url: parsed.url,
        token: parsed.token,
        port: parsed.port,
        host: parsed.host,
        pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
      };
    }
  } catch {
    return null;
  }
  return null;
}

function startDaemonProcess(): Promise<DaemonConnection> {
  const nodeBin = readArgValue('--node') ?? 'node';
  const args = [
    DAEMON_ENTRY,
    '--workspaces',
    resolveWorkspacesDir(),
    '--port',
    '0',
  ];
  if (existsSync(STATIC_UI_DIR)) {
    args.push('--static-dir', STATIC_UI_DIR);
  }

  return new Promise((resolveConn, rejectConn) => {
    const child = spawn(nodeBin, args, {
      cwd: PROJECT_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    daemonProc = child;

    let settled = false;
    let stdoutBuf = '';
    let stderrBuf = '';

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        stopDaemonProcess();
        rejectConn(new Error(`Core Daemon startup timed out after ${STARTUP_TIMEOUT_MS}ms. ${stderrBuf}`));
      }
    }, STARTUP_TIMEOUT_MS);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const conn = parseConnectionLine(line);
        if (conn) {
          settled = true;
          clearTimeout(timer);
          resolveConn(conn);
          return;
        }
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });

    child.once('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectConn(err);
      }
    });

    child.once('exit', (code) => {
      daemonProc = null;
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectConn(new Error(`Core Daemon exited prematurely (code=${String(code)}): ${stderrBuf}`));
      }
    });
  });
}

function stopDaemonProcess(): void {
  if (!daemonProc) return;
  const proc = daemonProc;
  daemonProc = null;
  if (!proc.killed) {
    proc.kill('SIGTERM');
  }
}

function registerIpcHandlers(): void {
  ipcMain.handle('pptwf:get-daemon-connection', () => {
    if (!daemonConn) {
      throw new Error('Core Daemon is not initialized');
    }
    return { url: daemonConn.url, token: daemonConn.token };
  });

  ipcMain.handle('pptwf:pick-file', async (_event, rawOptions?: PickFileOptions) => {
    const extensions = rawOptions?.extensions && rawOptions.extensions.length > 0
      ? [...rawOptions.extensions]
      : ['pptx', 'potx'];
    const result = await dialog.showOpenDialog({
      title: rawOptions?.title ?? '选择文件',
      properties: ['openFile'],
      filters: [{ name: 'PowerPoint Templates', extensions }],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle('pptwf:open-external-file', async (_event, filePath: unknown) => {
    if (typeof filePath !== 'string' || filePath.trim().length === 0) {
      return { ok: false, error: 'Invalid file path' };
    }
    const resolvedPath = resolve(filePath);
    if (!existsSync(resolvedPath)) {
      return { ok: false, error: `File does not exist: ${resolvedPath}` };
    }
    const errMsg = await shell.openPath(resolvedPath);
    return errMsg ? { ok: false, error: errMsg } : { ok: true };
  });
}

function createMainWindow(daemonUrl: string): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1120,
    minHeight: 680,
    backgroundColor: '#F4F4F4',
    title: 'PPT Workflow — Scientific Workbench',
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!targetUrl.startsWith(daemonUrl)) {
      event.preventDefault();
    }
  });

  void win.loadURL(daemonUrl);
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  return win;
}

app.whenReady().then(async () => {
  registerIpcHandlers();
  daemonConn = await startDaemonProcess();
  mainWindow = createMainWindow(daemonConn.url);
}).catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  dialog.showErrorBox('PPT Workflow 启动失败', msg);
  stopDaemonProcess();
  app.quit();
});

app.on('before-quit', () => {
  stopDaemonProcess();
});

app.on('window-all-closed', () => {
  stopDaemonProcess();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
