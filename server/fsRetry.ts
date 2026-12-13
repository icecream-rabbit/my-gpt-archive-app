import fs from 'node:fs';
import path from 'node:path';

const RETRYABLE_WIN_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const RETRY_DELAYS_MS = [50, 100, 200, 400, 800];

const sleepBuffer = new SharedArrayBuffer(4);
const sleepInt32 = new Int32Array(sleepBuffer);

export function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(sleepInt32, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback busy wait if Atomics.wait is disallowed
    }
  }
}

export function withWindowsRetrySync<T>(fn: () => T, label = 'filesystem operation'): T {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      const code = (err as { code?: string } | null)?.code;
      if (!code || !RETRYABLE_WIN_CODES.has(code) || attempt === RETRY_DELAYS_MS.length) {
        throw err;
      }
      sleepSyncMs(RETRY_DELAYS_MS[attempt]);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`Failed during ${label}`);
}

export function copyFileSyncWithRetry(src: string, dest: string): void {
  const parent = path.dirname(dest);
  if (!fs.existsSync(parent)) {
    fs.mkdirSync(parent, { recursive: true });
  }
  withWindowsRetrySync(() => fs.copyFileSync(src, dest), `copy ${path.basename(src)}`);
}

export function renameSyncWithRetry(src: string, dest: string): void {
  const parent = path.dirname(dest);
  if (!fs.existsSync(parent)) {
    fs.mkdirSync(parent, { recursive: true });
  }
  withWindowsRetrySync(() => fs.renameSync(src, dest), `rename ${path.basename(dest)}`);
}

export function unlinkSyncWithRetry(targetPath: string): void {
  if (!fs.existsSync(targetPath)) return;
  withWindowsRetrySync(() => {
    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
    }
  }, `unlink ${path.basename(targetPath)}`);
}

export function rmSyncWithRetry(targetPath: string): void {
  if (!fs.existsSync(targetPath)) return;
  withWindowsRetrySync(() => {
    if (fs.existsSync(targetPath)) {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }
  }, `remove ${path.basename(targetPath)}`);
}

export function cpSyncWithRetry(src: string, dest: string): void {
  withWindowsRetrySync(
    () => fs.cpSync(src, dest, { recursive: true, force: true }),
    `copy directory ${path.basename(src)}`
  );
}

export function writeFileAtomicSync(
  filePath: string,
  content: string | Buffer,
  options?: { mode?: number }
): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  if (typeof content === 'string') {
    fs.writeFileSync(tmpPath, content, options?.mode ? { encoding: 'utf8', mode: options.mode } : 'utf8');
  } else {
    fs.writeFileSync(tmpPath, content, options?.mode ? { mode: options.mode } : undefined);
  }
  renameSyncWithRetry(tmpPath, filePath);
}

export function writeJsonAtomicSync(filePath: string, data: unknown, options?: { mode?: number }): void {
  writeFileAtomicSync(filePath, JSON.stringify(data, null, 2), options);
}
