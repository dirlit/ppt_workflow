/**
 * OfficeCLI sidecar lock loader, external binary locator, and SHA256 verifier.
 * Binary MUST remain outside the project source tree (default under %LOCALAPPDATA%).
 */

import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface SidecarLock {
  readonly tool: string;
  readonly repo: string;
  readonly version: string;
  readonly platform: string;
  readonly asset: string;
  readonly downloadUrl: string;
  readonly checksumsUrl: string;
  readonly sha256: string;
  readonly localRelativePath: string;
}

export interface SidecarVerifyResult {
  readonly ok: boolean;
  readonly binaryPath: string;
  readonly expectedSha256: string;
  readonly actualSha256?: string;
  readonly version: string;
  readonly error?: string;
}

export interface ResolveSidecarOptions {
  readonly binaryPath?: string;
  readonly lockPath?: string;
  readonly localAppDataDir?: string;
  readonly verifyHash?: boolean;
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const HASH_CHUNK_BYTES = 256 * 1024;

export function getDefaultLockPath(): string {
  return fileURLToPath(new URL('../../sidecar.lock.json', import.meta.url));
}

function assertNonEmptyString(record: Record<string, unknown>, field: string, lockPath: string): string {
  const val = record[field];
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new Error(`Invalid sidecar lock (${lockPath}): missing or empty "${field}".`);
  }
  return val.trim();
}

export function loadSidecarLock(lockPath?: string): SidecarLock {
  const resolvedPath = resolve(lockPath ?? getDefaultLockPath());
  if (!existsSync(resolvedPath)) {
    throw new Error(`Sidecar lock file not found: ${resolvedPath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolvedPath, 'utf8'));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse sidecar lock (${resolvedPath}): ${detail}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid sidecar lock (${resolvedPath}): root must be a JSON object.`);
  }
  const rec = parsed as Record<string, unknown>;
  const sha256 = assertNonEmptyString(rec, 'sha256', resolvedPath).toLowerCase();
  if (!SHA256_HEX_RE.test(sha256)) {
    throw new Error(`Invalid sidecar lock (${resolvedPath}): "sha256" must be 64 hex chars.`);
  }
  return {
    tool: assertNonEmptyString(rec, 'tool', resolvedPath),
    repo: assertNonEmptyString(rec, 'repo', resolvedPath),
    version: assertNonEmptyString(rec, 'version', resolvedPath),
    platform: assertNonEmptyString(rec, 'platform', resolvedPath),
    asset: assertNonEmptyString(rec, 'asset', resolvedPath),
    downloadUrl: assertNonEmptyString(rec, 'downloadUrl', resolvedPath),
    checksumsUrl: assertNonEmptyString(rec, 'checksumsUrl', resolvedPath),
    sha256,
    localRelativePath: assertNonEmptyString(rec, 'localRelativePath', resolvedPath),
  };
}

export function computeFileSha256(filePath: string): string {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  const fd = openSync(filePath, 'r');
  try {
    let bytesRead = 0;
    do {
      bytesRead = readSync(fd, buf, 0, buf.length, null);
      if (bytesRead > 0) {
        hash.update(buf.subarray(0, bytesRead));
      }
    } while (bytesRead > 0);
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex').toLowerCase();
}

export function resolveDefaultSidecarPath(lock?: SidecarLock, localAppDataDir?: string): string {
  const effectiveLock = lock ?? loadSidecarLock();
  if (isAbsolute(effectiveLock.localRelativePath)) {
    return resolve(effectiveLock.localRelativePath);
  }
  const baseDir =
    localAppDataDir ??
    process.env['LOCALAPPDATA'] ??
    join(homedir(), 'AppData', 'Local');
  return resolve(baseDir, effectiveLock.localRelativePath);
}

export function verifySidecarBinary(options?: ResolveSidecarOptions): SidecarVerifyResult {
  const lock = loadSidecarLock(options?.lockPath);
  const binaryPath = resolve(
    options?.binaryPath ?? resolveDefaultSidecarPath(lock, options?.localAppDataDir),
  );

  if (!existsSync(binaryPath)) {
    return {
      ok: false,
      binaryPath,
      expectedSha256: lock.sha256,
      version: lock.version,
      error: `OfficeCLI binary not found at ${binaryPath}. Download ${lock.downloadUrl} into external sidecar cache.`,
    };
  }

  let isFile = false;
  try {
    isFile = statSync(binaryPath).isFile();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      binaryPath,
      expectedSha256: lock.sha256,
      version: lock.version,
      error: `Unable to stat OfficeCLI binary at ${binaryPath}: ${detail}`,
    };
  }

  if (!isFile) {
    return {
      ok: false,
      binaryPath,
      expectedSha256: lock.sha256,
      version: lock.version,
      error: `OfficeCLI sidecar path is not a regular file: ${binaryPath}`,
    };
  }

  const actualSha256 = computeFileSha256(binaryPath);
  if (actualSha256 !== lock.sha256) {
    return {
      ok: false,
      binaryPath,
      expectedSha256: lock.sha256,
      actualSha256,
      version: lock.version,
      error: `SHA256 mismatch for ${binaryPath}: expected ${lock.sha256}, got ${actualSha256}.`,
    };
  }

  return {
    ok: true,
    binaryPath,
    expectedSha256: lock.sha256,
    actualSha256,
    version: lock.version,
  };
}

export function resolveVerifiedSidecarBinary(options?: ResolveSidecarOptions): string {
  if (options?.verifyHash === false) {
    const lock = loadSidecarLock(options.lockPath);
    const binaryPath = resolve(
      options.binaryPath ?? resolveDefaultSidecarPath(lock, options.localAppDataDir),
    );
    if (!existsSync(binaryPath) || !statSync(binaryPath).isFile()) {
      throw new Error(`OfficeCLI binary not found at ${binaryPath}`);
    }
    return binaryPath;
  }

  const result = verifySidecarBinary(options);
  if (!result.ok) {
    throw new Error(result.error ?? `OfficeCLI sidecar verification failed: ${result.binaryPath}`);
  }
  return result.binaryPath;
}
