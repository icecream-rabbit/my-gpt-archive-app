/**
 * My GPT Archive — Independent Self-Updater Runner
 *
 * Executes completely outside the application code directory
 * (copied to <DATA_ROOT>/updater/runner/updater.mjs before launch) and uses
 * ONLY built-in Node.js modules so it never depends on files being replaced.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

export const DEFAULT_MIGRATION_TIMEOUT_MS = 120000;
export const DEFAULT_SERVER_STARTUP_TIMEOUT_MS = 60000;
export const DEFAULT_ROLLBACK_STARTUP_TIMEOUT_MS = 60000;

export function resolveNodeTsLaunchStrategy(versionStr = process.versions.node) {
  const clean = String(versionStr || '').trim().replace(/^v/i, '');
  const m = clean.match(/^(\d+)\.(\d+)\.(\d+)/);
  const major = m ? Number(m[1]) : 0;
  const minor = m ? Number(m[2]) : 0;
  const raw = m ? `${m[1]}.${m[2]}.${m[3]}` : clean;
  const supported = major > 22 || (major === 22 && minor >= 6);
  if (!supported) {
    return {
      supported: false,
      version: raw || String(versionStr || 'unknown'),
      supportsUnflaggedTs: false,
      stripTypesFlag: null,
      reason:
        `Node.js 22.6.0 or higher is required (recommended: 22.18+ LTS or 24+). Detected Node.js v${raw || versionStr}.`,
    };
  }
  const supportsUnflaggedTs =
    major >= 24 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18);
  return {
    supported: true,
    version: raw,
    supportsUnflaggedTs,
    stripTypesFlag: supportsUnflaggedTs ? null : '--experimental-strip-types',
    reason: null,
  };
}

export function buildServerLaunchPlan({
  appRoot,
  useTsx = false,
  versionStr = process.versions.node,
}) {
  const strategy = resolveNodeTsLaunchStrategy(versionStr);
  if (!strategy.supported) {
    throw new Error(strategy.reason);
  }
  const distIndex = path.join(appRoot, 'dist', 'index.html');
  const tsxCli = path.join(appRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const shouldUseTsx =
    Boolean(useTsx && fs.existsSync(tsxCli)) || (!fs.existsSync(distIndex) && fs.existsSync(tsxCli));

  if (shouldUseTsx) {
    return {
      args: [tsxCli, 'server.ts'],
      mode: 'tsx',
      distExists: fs.existsSync(distIndex),
      strategy,
    };
  }
  if (strategy.stripTypesFlag) {
    return {
      args: [strategy.stripTypesFlag, 'server.ts'],
      mode: 'node-strip-types',
      distExists: fs.existsSync(distIndex),
      strategy,
    };
  }
  return {
    args: ['server.ts'],
    mode: 'node-native-ts',
    distExists: fs.existsSync(distIndex),
    strategy,
  };
}

const DEFAULT_APP_MANAGED = [
  'server',
  'src',
  'scripts',
  'public',
  'dist',
  'tests',
  'index.html',
  'package.json',
  'package-lock.json',
  'bun.lock',
  'tsconfig.json',
  'vite.config.ts',
  'version.json',
  'metadata.json',
  'README.md',
  'start-my-gpt-archive.bat',
  'create-desktop-shortcut.ps1',
  '.env.example',
  '.gitignore',
  'server.ts',
];

const RETRYABLE_WIN_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const RETRY_DELAYS_MS = [50, 100, 200, 400, 800];
const sleepBuf = new SharedArrayBuffer(4);
const sleepInt32 = new Int32Array(sleepBuf);

function sleepSync(ms) {
  if (ms <= 0) return;
  try {
    Atomics.wait(sleepInt32, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // busy fallback
    }
  }
}

function withWindowsRetrySync(fn) {
  let lastErr;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      if (!err || !RETRYABLE_WIN_CODES.has(err.code) || attempt === RETRY_DELAYS_MS.length) {
        throw err;
      }
      sleepSync(RETRY_DELAYS_MS[attempt]);
    }
  }
  throw lastErr;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--job' && argv[i + 1]) {
      out.job = argv[i + 1];
      i++;
    } else if (argv[i] === '--recover' && argv[i + 1]) {
      out.recover = argv[i + 1];
      i++;
    }
  }
  return out;
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  withWindowsRetrySync(() => fs.renameSync(tmp, filePath));
}

function writeStatus(statusPath, patch) {
  let prev = {};
  if (fs.existsSync(statusPath)) {
    try {
      prev = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    } catch {
      prev = {};
    }
  }
  const next = {
    ...prev,
    ...patch,
    updated_at: Date.now(),
  };
  writeJsonAtomic(statusPath, next);
}

function appendLog(logPath, message) {
  try {
    const dir = path.dirname(logPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${message}\n`, 'utf8');
  } catch {
    // ignore log failures
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitForProcessExit(pid, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await sleep(150);
  }
  if (isPidAlive(pid)) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // ignore
    }
    const graceDeadline = Date.now() + 4000;
    while (Date.now() < graceDeadline) {
      if (!isPidAlive(pid)) return true;
      await sleep(150);
    }
  }
  return !isPidAlive(pid);
}

function isProtectedEntry(entry) {
  const clean = String(entry || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const top = clean.split('/')[0];
  if (!top || top === 'data' || top === 'node_modules') return true;
  if (top.startsWith('.env') && top !== '.env.example') return true;
  return false;
}

function copyEntry(src, dest) {
  const stat = fs.lstatSync(src);
  if (stat.isDirectory()) {
    withWindowsRetrySync(() => fs.cpSync(src, dest, { recursive: true, force: true }));
  } else {
    const parent = path.dirname(dest);
    if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true });
    withWindowsRetrySync(() => fs.copyFileSync(src, dest));
  }
}

function safeRemove(targetPath) {
  if (!fs.existsSync(targetPath)) return;
  withWindowsRetrySync(() => {
    if (fs.existsSync(targetPath)) {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }
  });
}

function safeUnlink(targetPath) {
  if (!fs.existsSync(targetPath)) return;
  withWindowsRetrySync(() => {
    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
    }
  });
}

function backupApplicationCode(appRoot, backupAppDir, appManagedEntries) {
  fs.mkdirSync(backupAppDir, { recursive: true });
  const backedUpEntries = [];
  for (const entry of appManagedEntries) {
    if (isProtectedEntry(entry)) continue;
    const src = path.join(appRoot, entry);
    if (fs.existsSync(src)) {
      const dest = path.join(backupAppDir, entry);
      copyEntry(src, dest);
      backedUpEntries.push(entry);
    }
  }
  return backedUpEntries;
}

function restoreApplicationCode(appRoot, backupAppDir, appManagedEntries) {
  if (!fs.existsSync(backupAppDir)) {
    throw new Error('Application backup directory is missing; cannot restore previous files.');
  }
  for (const entry of appManagedEntries) {
    if (isProtectedEntry(entry)) continue;
    const backupItem = path.join(backupAppDir, entry);
    const targetItem = path.join(appRoot, entry);
    if (fs.existsSync(backupItem)) {
      safeRemove(targetItem);
      copyEntry(backupItem, targetItem);
    } else if (fs.existsSync(targetItem)) {
      safeRemove(targetItem);
    }
  }
}

function collectSqliteTargets(dataDir) {
  const targets = [];
  const legacyDb = path.join(dataDir, 'archive.sqlite');
  if (fs.existsSync(legacyDb)) {
    targets.push({ id: 'legacy', dbPath: legacyDb });
  }
  const profilesDir = path.join(dataDir, 'profiles');
  if (fs.existsSync(profilesDir)) {
    for (const dirent of fs.readdirSync(profilesDir, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      const dbPath = path.join(profilesDir, dirent.name, 'archive.sqlite');
      if (fs.existsSync(dbPath)) {
        targets.push({ id: dirent.name, dbPath });
      }
    }
  }
  return targets;
}

function verifySqliteQuickCheck(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const chk = db.prepare('PRAGMA quick_check').get();
    const val = chk ? String(Object.values(chk)[0] || '') : '';
    if (val.toLowerCase() !== 'ok') {
      throw new Error(`SQLite quick_check failed for ${path.basename(dbPath)}: ${val || 'empty'}`);
    }
  } finally {
    db.close();
  }
}

function checkpointAndCopySqlite(dbPath, backupFile) {
  const dir = path.dirname(backupFile);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    db.close();
  }

  withWindowsRetrySync(() => fs.copyFileSync(dbPath, backupFile));
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(`${dbPath}${suffix}`)) {
      withWindowsRetrySync(() => fs.copyFileSync(`${dbPath}${suffix}`, `${backupFile}${suffix}`));
    }
  }

  // Verify the backup copy is readable and consistent before modifying application files
  verifySqliteQuickCheck(backupFile);
}

function restoreSqliteFile(backupFile, dbPath) {
  if (!fs.existsSync(backupFile)) {
    throw new Error(`SQLite backup file missing during restore: ${backupFile}`);
  }
  verifySqliteQuickCheck(backupFile);

  const tmp = `${dbPath}.restore-tmp-${process.pid}-${Date.now()}`;
  withWindowsRetrySync(() => fs.copyFileSync(backupFile, tmp));

  for (const suffix of ['-wal', '-shm']) {
    const side = `${dbPath}${suffix}`;
    if (fs.existsSync(side)) {
      safeUnlink(side);
      if (fs.existsSync(side)) {
        throw new Error(`Failed to remove stale SQLite sidecar before restore: ${side}`);
      }
    }
  }

  withWindowsRetrySync(() => fs.renameSync(tmp, dbPath));
  for (const suffix of ['-wal', '-shm']) {
    const bSide = `${backupFile}${suffix}`;
    if (fs.existsSync(bSide)) {
      withWindowsRetrySync(() => fs.copyFileSync(bSide, `${dbPath}${suffix}`));
    }
  }
}

function backupAllDatabasesAndConfigs(dataDir, backupDataDir) {
  fs.mkdirSync(backupDataDir, { recursive: true });
  const manifest = { databases: [], configs: [] };

  const appSettings = path.join(dataDir, 'application-settings.json');
  if (fs.existsSync(appSettings)) {
    const dest = path.join(backupDataDir, 'application-settings.json');
    withWindowsRetrySync(() => fs.copyFileSync(appSettings, dest));
    manifest.configs.push({ src: appSettings, backup: dest });
  }

  const dbTargets = collectSqliteTargets(dataDir);
  for (const t of dbTargets) {
    const profileBackupDir = path.join(backupDataDir, 'profiles', t.id);
    fs.mkdirSync(profileBackupDir, { recursive: true });
    const destDb = path.join(profileBackupDir, 'archive.sqlite');
    checkpointAndCopySqlite(t.dbPath, destDb);
    manifest.databases.push({ id: t.id, src: t.dbPath, backup: destDb });

    const profSettings = path.join(path.dirname(t.dbPath), 'profile-settings.json');
    if (fs.existsSync(profSettings)) {
      const destCfg = path.join(profileBackupDir, 'profile-settings.json');
      withWindowsRetrySync(() => fs.copyFileSync(profSettings, destCfg));
      manifest.configs.push({ src: profSettings, backup: destCfg });
    }
  }

  return manifest;
}

function restoreAllDatabasesAndConfigs(manifest) {
  if (!manifest) return;
  for (const dbEntry of manifest.databases || []) {
    restoreSqliteFile(dbEntry.backup, dbEntry.src);
  }
  for (const cfgEntry of manifest.configs || []) {
    if (fs.existsSync(cfgEntry.backup)) {
      const parent = path.dirname(cfgEntry.src);
      if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true });
      withWindowsRetrySync(() => fs.copyFileSync(cfgEntry.backup, cfgEntry.src));
    }
  }
}

function applyStagedAppFiles(appRoot, extractedDir, appManagedEntries) {
  for (const entry of appManagedEntries) {
    if (isProtectedEntry(entry)) {
      continue;
    }
    const stagedItem = path.join(extractedDir, entry);
    const targetItem = path.join(appRoot, entry);
    if (fs.existsSync(stagedItem)) {
      safeRemove(targetItem);
      copyEntry(stagedItem, targetItem);
    }
  }
}

function resolveNpmCliJs(appRoot) {
  const envExec = String(process.env.npm_execpath || '').trim();
  const candidates = [
    envExec && /\.(c|m)?js$/i.test(envExec) ? envExec : '',
    path.join(appRoot, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'node_modules', 'npm', 'bin', 'npm-cli.js') : '',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function toUtf8Text(val) {
  if (typeof val === 'string') return val.trim();
  if (Buffer.isBuffer(val)) return val.toString('utf8').trim();
  return '';
}

function formatExecFailure(err, fallbackMsg) {
  const parts = [err instanceof Error ? err.message : String(err || fallbackMsg)];
  if (err && typeof err === 'object') {
    const meta = [];
    if (err.code) meta.push(`code=${err.code}`);
    if (err.signal) meta.push(`signal=${err.signal}`);
    if (meta.length > 0) parts.push(`(${meta.join(', ')})`);
    const stderr = toUtf8Text(err.stderr);
    const stdout = toUtf8Text(err.stdout);
    const detail = [stderr ? `stderr: ${stderr}` : '', stdout ? `stdout: ${stdout}` : '']
      .filter(Boolean)
      .join(' ; ')
      .slice(-1500);
    if (detail) parts.push(detail);
  }
  return parts.join(' | ');
}

function runNpmCommandSafe(appRoot, npmArgs, timeoutMs = 180000, extraEnv = null) {
  const execEnv = extraEnv ? { ...process.env, ...extraEnv } : process.env;
  const npmCliJs = resolveNpmCliJs(appRoot);
  try {
    if (npmCliJs) {
      execFileSync(process.execPath, [npmCliJs, ...npmArgs], {
        cwd: appRoot,
        env: execEnv,
        timeout: timeoutMs,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      return;
    }

    if (process.platform === 'win32') {
      const comspec = process.env.ComSpec || 'cmd.exe';
      execFileSync(comspec, ['/d', '/s', '/c', 'npm', ...npmArgs], {
        cwd: appRoot,
        env: execEnv,
        timeout: timeoutMs,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      return;
    }

    execFileSync('npm', npmArgs, {
      cwd: appRoot,
      env: execEnv,
      timeout: timeoutMs,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    throw new Error(formatExecFailure(err, `npm ${npmArgs.join(' ')} failed`));
  }
}

function runViteBuildSafe(appRoot, timeoutMs = 180000, extraEnv = null) {
  const execEnv = extraEnv ? { ...process.env, ...extraEnv } : process.env;
  const viteBin = path.join(appRoot, 'node_modules', 'vite', 'bin', 'vite.js');
  try {
    if (fs.existsSync(viteBin)) {
      execFileSync(process.execPath, [viteBin, 'build'], {
        cwd: appRoot,
        env: execEnv,
        timeout: timeoutMs,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } else {
      runNpmCommandSafe(appRoot, ['run', 'build'], timeoutMs, extraEnv);
    }
  } catch (err) {
    throw new Error(formatExecFailure(err, 'vite build failed'));
  }

  const builtIndex = path.join(appRoot, 'dist', 'index.html');
  if (!fs.existsSync(builtIndex)) {
    throw new Error('Frontend build finished without producing dist/index.html.');
  }
}

export function runMigrationsAcrossAllProfiles(appRoot, dataDir, backupMigrationDir, options = {}) {
  const migrationsModule = path.join(appRoot, 'server', 'migrations.ts');
  const dbTargets = collectSqliteTargets(dataDir);
  if (dbTargets.length === 0) return [];

  const logPath = options?.logPath || null;
  const rawTimeout = Number(options?.timeoutMs);
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_MIGRATION_TIMEOUT_MS;

  const strategy = resolveNodeTsLaunchStrategy(process.versions.node);
  if (!strategy.supported) {
    throw new Error(strategy.reason);
  }

  const results = [];
  if (fs.existsSync(migrationsModule)) {
    const script = [
      `import { pathToFileURL } from 'node:url';`,
      `const mod = await import(pathToFileURL(process.env.MIGRATIONS_MODULE).href);`,
      `const res = mod.runDatabaseMigrationsSafely({ dbPath: process.env.TARGET_DB_PATH, backupDir: process.env.MIGRATION_BACKUP_DIR });`,
      `console.log(JSON.stringify(res));`,
    ].join('\n');

    const nodeFlags = strategy.stripTypesFlag
      ? [strategy.stripTypesFlag, '--input-type=module', '-e', script]
      : ['--input-type=module', '-e', script];

    for (const t of dbTargets) {
      const startedAt = Date.now();
      if (logPath) {
        appendLog(
          logPath,
          `Starting database migration for profile "${t.id}" (${path.basename(t.dbPath)}, timeout ${timeoutMs}ms)...`
        );
      }
      try {
        const out = execFileSync(process.execPath, nodeFlags, {
          cwd: appRoot,
          env: {
            ...process.env,
            MIGRATIONS_MODULE: migrationsModule,
            TARGET_DB_PATH: t.dbPath,
            MIGRATION_BACKUP_DIR: path.join(backupMigrationDir, t.id),
          },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: 10 * 1024 * 1024,
          timeout: timeoutMs,
          windowsHide: true,
        }).trim();
        const durationMs = Date.now() - startedAt;
        if (logPath) {
          appendLog(
            logPath,
            `Finished database migration for profile "${t.id}" in ${durationMs}ms.`
          );
        }
        results.push({ id: t.id, output: out, durationMs });
      } catch (migErr) {
        const detail = formatExecFailure(migErr, `Migration failed for profile "${t.id}"`);
        const isTimeout = Boolean(
          migErr && (migErr.code === 'ETIMEDOUT' || migErr.signal === 'SIGTERM')
        );
        const fullMsg = `Database migration ${
          isTimeout ? `timed out after ${timeoutMs}ms` : 'failed'
        } for profile "${t.id}": ${detail}`;
        if (logPath) {
          appendLog(logPath, fullMsg);
        }
        throw new Error(fullMsg);
      }
    }
  } else {
    for (const t of dbTargets) {
      const startedAt = Date.now();
      if (logPath) {
        appendLog(logPath, `Starting SQLite integrity check for profile "${t.id}"...`);
      }
      verifySqliteQuickCheck(t.dbPath);
      const durationMs = Date.now() - startedAt;
      if (logPath) {
        appendLog(
          logPath,
          `Finished SQLite integrity check for profile "${t.id}" in ${durationMs}ms.`
        );
      }
      results.push({ id: t.id, output: 'integrity_ok', durationMs });
    }
  }
  return results;
}

function readLogTail(filePath, maxChars = 4000) {
  if (!filePath || !fs.existsSync(filePath)) return '';
  try {
    const content = fs.readFileSync(filePath, 'utf8').trim();
    if (content.length <= maxChars) return content;
    return content.slice(-maxChars);
  } catch {
    return '';
  }
}

export function spawnServerProcess(job, options = {}) {
  const { appRoot, dataDir, port, useTsx, updaterDir, jobId } = job;
  const distExists = fs.existsSync(path.join(appRoot, 'dist', 'index.html'));
  // Prefer direct Node TS execution whenever dist/ exists so child.pid matches server process.pid
  const effectiveUseTsx = Boolean(useTsx) && !distExists;
  const plan = buildServerLaunchPlan({
    appRoot,
    useTsx: effectiveUseTsx,
    versionStr: process.versions.node,
  });

  const phase =
    String(options?.phase || 'updated')
      .replace(/[^a-zA-Z0-9_-]/g, '_') || 'updated';
  const baseUpdaterDir =
    updaterDir ||
    (dataDir ? path.join(dataDir, 'updater') : path.join(appRoot, 'data', 'updater'));
  const logsDir = options?.logsDir || path.join(baseUpdaterDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const safeJobId = String(jobId || `server-${Date.now()}`).replace(/[^a-zA-Z0-9_.-]/g, '_');
  const stamp = `${Date.now()}-${process.pid}`;
  const stdoutLogPath = path.join(logsDir, `${safeJobId}-${phase}-${stamp}.stdout.log`);
  const stderrLogPath = path.join(logsDir, `${safeJobId}-${phase}-${stamp}.stderr.log`);

  const env = {
    ...process.env,
    PORT: String(port || 3000),
    MY_GPT_ARCHIVE_DATA_DIR: dataDir,
    NODE_ENV:
      plan.distExists && !effectiveUseTsx ? 'production' : process.env.NODE_ENV || 'development',
  };

  let stdoutFd = null;
  let stderrFd = null;
  try {
    stdoutFd = fs.openSync(stdoutLogPath, 'a');
    stderrFd = fs.openSync(stderrLogPath, 'a');
    const exitState = { exited: false, code: null, signal: null };
    const child = spawn(process.execPath, plan.args, {
      cwd: appRoot,
      env,
      detached: true,
      stdio: ['ignore', stdoutFd, stderrFd],
      windowsHide: true,
    });
    child.once('exit', (code, signal) => {
      exitState.exited = true;
      exitState.code = code;
      exitState.signal = signal;
    });
    child.once('error', () => {
      exitState.exited = true;
    });
    child.unref();
    return {
      pid: child.pid,
      stdoutLogPath,
      stderrLogPath,
      mode: plan.mode,
      getExitState: () => ({ ...exitState }),
    };
  } finally {
    if (stdoutFd !== null) {
      try {
        fs.closeSync(stdoutFd);
      } catch {
        // ignore
      }
    }
    if (stderrFd !== null) {
      try {
        fs.closeSync(stderrFd);
      } catch {
        // ignore
      }
    }
  }
}

export function probeHealth(port, requestTimeoutMs = 2500) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const req = http.get(`http://127.0.0.1:${port}/api/health`, { timeout: requestTimeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => {
        const status = Number(res.statusCode || 0);
        if (status >= 200 && status < 300) {
          let parsed;
          try {
            parsed = JSON.parse(body);
          } catch {
            finish({
              ok: false,
              status,
              reason: 'Invalid JSON response from /api/health',
            });
            return;
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            finish({
              ok: false,
              status,
              reason: 'Health endpoint returned a non-object JSON payload',
            });
            return;
          }
          if (parsed.ok !== true) {
            finish({
              ok: false,
              status,
              data: parsed,
              reason: 'Health payload missing ok: true',
            });
            return;
          }
          if (typeof parsed.version !== 'string' || parsed.version.trim().length === 0) {
            finish({
              ok: false,
              status,
              data: parsed,
              reason: 'Health payload missing valid version string',
            });
            return;
          }
          if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
            finish({
              ok: false,
              status,
              data: parsed,
              reason: 'Health payload missing valid positive integer pid',
            });
            return;
          }
          finish({ ok: true, status, data: parsed });
        } else {
          finish({ ok: false, status, reason: `HTTP ${status}` });
        }
      });
    });
    req.on('error', (err) => finish({ ok: false, reason: err?.message || 'Request failed' }));
    req.on('timeout', () => {
      req.destroy();
      finish({ ok: false, reason: 'Health probe timed out' });
    });
  });
}

export async function waitForServerHealth(
  port,
  expectedVersion,
  expectedPid,
  timeoutMs = DEFAULT_SERVER_STARTUP_TIMEOUT_MS,
  options = {}
) {
  const effectiveTimeout =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : DEFAULT_SERVER_STARTUP_TIMEOUT_MS;
  const deadline = Date.now() + effectiveTimeout;
  const getExitState = typeof options?.getExitState === 'function' ? options.getExitState : null;
  let lastReason = 'No healthy response received';

  const evaluateResponse = (res) => {
    if (!res.ok) {
      return { passed: false, reason: res.reason || 'Health probe returned unhealthy status' };
    }
    if (expectedVersion && res.data.version !== expectedVersion) {
      return {
        passed: false,
        reason: `Version mismatch on /api/health (expected "${expectedVersion}", got "${res.data.version}")`,
      };
    }
    if (expectedPid && res.data.pid !== expectedPid) {
      return {
        passed: false,
        reason: `PID mismatch on /api/health (expected ${expectedPid}, got ${res.data.pid})`,
      };
    }
    return { passed: true, reason: null };
  };

  while (Date.now() < deadline) {
    const res = await probeHealth(port);
    const check = evaluateResponse(res);
    if (check.passed) {
      return res;
    }
    lastReason = check.reason || lastReason;

    const exitedLocally = getExitState ? getExitState().exited : false;
    const pidDead = expectedPid ? !isPidAlive(expectedPid) : false;
    if (exitedLocally || pidDead) {
      await sleep(100);
      const finalCheck = await probeHealth(port);
      const finalEval = evaluateResponse(finalCheck);
      if (finalEval.passed) {
        return finalCheck;
      }
      const exitInfo = getExitState ? getExitState() : null;
      const exitDesc = exitInfo?.exited
        ? `code=${exitInfo.code ?? 'null'}${exitInfo.signal ? `, signal=${exitInfo.signal}` : ''}`
        : 'process no longer running';
      return {
        ok: false,
        exitedEarly: true,
        reason: `Spawned server process (pid ${expectedPid || 'unknown'}) exited before passing health verification (${exitDesc}); last probe: ${finalEval.reason || lastReason}`,
      };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(350, remaining));
  }
  return {
    ok: false,
    exitedEarly: false,
    reason: `Timed out after ${effectiveTimeout}ms waiting for healthy /api/health response (${lastReason})`,
  };
}

function recoverInterruptedMarker(markerPath) {
  if (!fs.existsSync(markerPath)) return false;
  const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  if (marker.updaterPid && isPidAlive(marker.updaterPid)) {
    return false;
  }

  const entries =
    Array.isArray(marker.appManagedEntries) && marker.appManagedEntries.length > 0
      ? marker.appManagedEntries
      : DEFAULT_APP_MANAGED;

  if (marker.backupAppDir && fs.existsSync(marker.backupAppDir)) {
    restoreApplicationCode(marker.appRoot, marker.backupAppDir, entries);
  }
  if (marker.dbBackupManifest) {
    restoreAllDatabasesAndConfigs(marker.dbBackupManifest);
  }
  if (marker.installedStatePath && marker.previousVersion) {
    writeJsonAtomic(marker.installedStatePath, {
      version: marker.previousVersion,
      commit_sha: marker.previousCommitSha ?? null,
      branch: marker.branch || 'main',
      repo: marker.repo || 'icecream-rabbit/my-gpt-archive',
      updated_at: Date.now(),
      source: 'rollback',
    });
  }
  if (marker.statusPath) {
    writeStatus(marker.statusPath, {
      job_id: marker.jobId || null,
      state: 'rolled_back',
      progress_percent: 100,
      step_label: 'Recovered automatically from an interrupted update',
      previous_version: marker.previousVersion,
      target_version: marker.targetVersion,
      installed_version: marker.previousVersion,
      installed_commit_sha: marker.previousCommitSha ?? null,
      error: `Update to v${marker.targetVersion} was interrupted before completion. My GPT Archive automatically restored v${marker.previousVersion} and verified database backups safely.`,
      recovered: true,
      completed_at: Date.now(),
    });
  }
  if (marker.logPath) {
    appendLog(marker.logPath, `Recovered interrupted update ${marker.jobId} from phase ${marker.phase}`);
  }
  safeUnlink(markerPath);
  return true;
}

async function runJob(jobPath) {
  const job = JSON.parse(fs.readFileSync(jobPath, 'utf8'));
  const {
    jobId,
    appRoot,
    dataDir,
    updaterDir,
    extractedDir,
    backupAppDir,
    backupDataDir,
    statusPath,
    activeMarkerPath,
    installedStatePath,
    logPath,
    oldPid,
    port,
    previousVersion,
    targetVersion,
    previousCommitSha = null,
    targetCommitSha = null,
    repo = 'icecream-rabbit/my-gpt-archive',
    branch = 'main',
    appManagedEntries = DEFAULT_APP_MANAGED,
  } = job;

  let dbBackupManifest = null;
  let appBackedUp = false;
  let newPid = null;

  const updateActiveMarker = (phase) => {
    if (!activeMarkerPath) return;
    writeJsonAtomic(activeMarkerPath, {
      jobId,
      phase,
      updaterPid: process.pid,
      appRoot,
      dataDir,
      updaterDir: updaterDir || path.dirname(statusPath),
      backupAppDir,
      backupDataDir,
      statusPath,
      logPath,
      installedStatePath,
      previousVersion,
      targetVersion,
      previousCommitSha,
      targetCommitSha,
      repo,
      branch,
      appManagedEntries,
      dbBackupManifest,
      startedAt: Date.now(),
    });
  };

  const clearActiveMarker = () => {
    if (!activeMarkerPath) return;
    try {
      safeUnlink(activeMarkerPath);
    } catch {
      // ignore
    }
  };

  const rollbackEverything = async (reason, extraStatusFields = {}) => {
    appendLog(logPath, `Initiating coordinated rollback: ${reason}`);
    writeStatus(statusPath, {
      job_id: jobId,
      state: 'rolling_back',
      progress_percent: 80,
      step_label: 'Restoring previous version and database backup...',
      error: reason,
      ...extraStatusFields,
    });

    if (newPid && isPidAlive(newPid)) {
      try {
        process.kill(newPid, 'SIGTERM');
      } catch {
        // ignore
      }
      await waitForProcessExit(newPid, 4000);
    }

    let appRestoredOk = !appBackedUp;
    if (appBackedUp) {
      try {
        restoreApplicationCode(appRoot, backupAppDir, appManagedEntries);
        appRestoredOk = true;
        appendLog(logPath, 'Restored previous application files.');
      } catch (restoreAppErr) {
        appendLog(logPath, `App restore warning: ${restoreAppErr.message}`);
      }
    }

    let dbRestoredOk = !dbBackupManifest;
    if (dbBackupManifest) {
      try {
        restoreAllDatabasesAndConfigs(dbBackupManifest);
        dbRestoredOk = true;
        appendLog(logPath, 'Restored pre-update SQLite databases and configs.');
      } catch (restoreDbErr) {
        appendLog(logPath, `DB restore warning: ${restoreDbErr.message}`);
      }
    }

    if (installedStatePath && previousVersion) {
      writeJsonAtomic(installedStatePath, {
        version: previousVersion,
        commit_sha: previousCommitSha,
        branch,
        repo,
        updated_at: Date.now(),
        source: 'rollback',
      });
    }

    if (appRestoredOk && dbRestoredOk) {
      clearActiveMarker();
    }

    try {
      const rollbackTimeoutMs =
        Number.isFinite(Number(job.rollbackStartupTimeoutMs)) && Number(job.rollbackStartupTimeoutMs) > 0
          ? Number(job.rollbackStartupTimeoutMs)
          : DEFAULT_ROLLBACK_STARTUP_TIMEOUT_MS;
      const recoveredSpawn = spawnServerProcess(
        { ...job, useTsx: job.useTsx },
        { phase: 'rollback' }
      );
      appendLog(
        logPath,
        `Spawned rollback server (pid ${recoveredSpawn.pid}, mode ${recoveredSpawn.mode}) on port ${port}; stdout=${recoveredSpawn.stdoutLogPath}, stderr=${recoveredSpawn.stderrLogPath}`
      );
      const health = await waitForServerHealth(
        port,
        previousVersion,
        recoveredSpawn.pid,
        rollbackTimeoutMs,
        { getExitState: recoveredSpawn.getExitState }
      );
      const rbStdoutTail = !health.ok ? readLogTail(recoveredSpawn.stdoutLogPath) : '';
      const rbStderrTail = !health.ok ? readLogTail(recoveredSpawn.stderrLogPath) : '';
      if (!health.ok) {
        appendLog(
          logPath,
          `Rollback server startup verification failed: ${health.reason || 'unknown reason'}`
        );
        if (rbStderrTail) {
          appendLog(logPath, `Rollback server stderr (${recoveredSpawn.stderrLogPath}):\n${rbStderrTail}`);
        }
        if (rbStdoutTail) {
          appendLog(logPath, `Rollback server stdout (${recoveredSpawn.stdoutLogPath}):\n${rbStdoutTail}`);
        }
      }
      appendLog(
        logPath,
        `Previous version restart health: ${health.ok ? 'OK' : 'unconfirmed'} (pid ${recoveredSpawn.pid})`
      );
      writeStatus(statusPath, {
        job_id: jobId,
        state: 'rolled_back',
        progress_percent: 100,
        step_label: 'Rolled back safely to previous working version',
        previous_version: previousVersion,
        target_version: targetVersion,
        installed_version: previousVersion,
        installed_commit_sha: previousCommitSha,
        error: `${reason} Your previous version (v${previousVersion}) and all personal archive data were safely restored.`,
        ...extraStatusFields,
        ...(!health.ok
          ? {
              rollback_startup_stdout: rbStdoutTail || null,
              rollback_startup_stderr: rbStderrTail || null,
              rollback_startup_stdout_log: recoveredSpawn.stdoutLogPath,
              rollback_startup_stderr_log: recoveredSpawn.stderrLogPath,
            }
          : {}),
        recovered: Boolean(health.ok),
        completed_at: Date.now(),
      });
    } catch (restartErr) {
      writeStatus(statusPath, {
        job_id: jobId,
        state: 'failed',
        progress_percent: 100,
        step_label: 'Update failed and files were restored; manual restart needed',
        error: `${reason} Rollback files were restored, but automatic restart failed: ${restartErr.message}`,
        ...extraStatusFields,
        recovered: false,
        completed_at: Date.now(),
      });
    }
  };

  try {
    appendLog(
      logPath,
      `Starting update job ${jobId} (${previousVersion}${previousCommitSha ? `@${previousCommitSha.slice(0, 7)}` : ''} -> ${targetVersion}${targetCommitSha ? `@${targetCommitSha.slice(0, 7)}` : ''})`
    );

    // 1. Wait cleanly for old server process to close SQLite handles and stop
    writeStatus(statusPath, {
      job_id: jobId,
      state: 'stopping_server',
      progress_percent: 40,
      step_label: 'Stopping running server safely...',
      previous_version: previousVersion,
      target_version: targetVersion,
      target_commit_sha: targetCommitSha,
      error: null,
    });
    if (oldPid) {
      const exited = await waitForProcessExit(oldPid, 10000);
      appendLog(logPath, `Old server PID ${oldPid} exited: ${exited}`);
      if (process.platform === 'win32') {
        await sleep(300);
      }
    }

    // 2. Back up current application code
    writeStatus(statusPath, {
      job_id: jobId,
      state: 'backing_up',
      progress_percent: 50,
      step_label: 'Backing up current application version and verifying databases...',
    });
    backupApplicationCode(appRoot, backupAppDir, appManagedEntries);
    appBackedUp = true;
    appendLog(logPath, `Backed up application files to ${backupAppDir}`);

    // 3. Create consistent SQLite database backups & verify PRAGMA quick_check
    dbBackupManifest = backupAllDatabasesAndConfigs(dataDir, backupDataDir);
    appendLog(
      logPath,
      `Backed up and verified ${dbBackupManifest.databases.length} SQLite database(s) to ${backupDataDir}`
    );

    // Write recovery marker BEFORE modifying any application or database files
    updateActiveMarker('mutating_app');

    // 4. Install staged application files (preserving data/, .env*, node_modules)
    writeStatus(statusPath, {
      job_id: jobId,
      state: 'installing',
      progress_percent: 65,
      step_label: `Installing v${targetVersion} application files...`,
    });
    applyStagedAppFiles(appRoot, extractedDir, appManagedEntries);
    appendLog(logPath, 'Applied staged application files.');

    // Dependency sync & frontend build when dist was not included in package and skipBuild is false.
    // Must preserve devDependencies (tailwindcss, vite, typescript, tsx) required for Vite builds!
    if (!job.skipBuild && !fs.existsSync(path.join(extractedDir, 'dist', 'index.html'))) {
      const oldPkgPath = path.join(backupAppDir, 'package.json');
      const newPkgPath = path.join(appRoot, 'package.json');
      try {
        let shouldInstallDeps = false;
        if (fs.existsSync(newPkgPath)) {
          const newPkg = JSON.parse(fs.readFileSync(newPkgPath, 'utf8'));
          const oldPkg = fs.existsSync(oldPkgPath)
            ? JSON.parse(fs.readFileSync(oldPkgPath, 'utf8'))
            : null;
          const oldDeps = oldPkg ? JSON.stringify(oldPkg.dependencies || {}) : '';
          const newDeps = JSON.stringify(newPkg.dependencies || {});
          const oldDevDeps = oldPkg ? JSON.stringify(oldPkg.devDependencies || {}) : '';
          const newDevDeps = JSON.stringify(newPkg.devDependencies || {});
          const hasViteBin = fs.existsSync(path.join(appRoot, 'node_modules', 'vite', 'bin', 'vite.js'));
          const hasTailwind = fs.existsSync(
            path.join(appRoot, 'node_modules', 'tailwindcss', 'package.json')
          );
          const hasDeclaredDeps =
            Object.keys(newPkg.dependencies || {}).length > 0 ||
            Object.keys(newPkg.devDependencies || {}).length > 0;

          if (!oldPkg || oldDeps !== newDeps || oldDevDeps !== newDevDeps) {
            shouldInstallDeps = true;
          } else if (hasDeclaredDeps && (!hasViteBin || !hasTailwind)) {
            shouldInstallDeps = true;
          }
        }

        if (shouldInstallDeps) {
          appendLog(logPath, 'Installing dependencies (npm install --include=dev)...');
          runNpmCommandSafe(
            appRoot,
            ['install', '--include=dev', '--no-audit', '--no-fund'],
            180000,
            { NODE_ENV: 'development' }
          );
        }

        const hasViteConfig =
          fs.existsSync(path.join(appRoot, 'vite.config.ts')) ||
          fs.existsSync(path.join(appRoot, 'vite.config.mts')) ||
          fs.existsSync(path.join(appRoot, 'vite.config.js'));
        const hasIndexHtml = fs.existsSync(path.join(appRoot, 'index.html'));
        const viteBuildEnv = {
          ...(targetCommitSha ? { MY_GPT_ARCHIVE_BUILD_COMMIT_SHA: targetCommitSha } : {}),
          ...(branch ? { MY_GPT_ARCHIVE_BUILD_BRANCH: branch } : {}),
        };
        if (hasViteConfig && hasIndexHtml) {
          // Remove stale dist/ before rebuilding so failed builds cannot silently leave old bundles
          safeRemove(path.join(appRoot, 'dist'));
          appendLog(logPath, 'Rebuilding frontend bundle (vite build)...');
          runViteBuildSafe(appRoot, 180000, viteBuildEnv);
          appendLog(logPath, 'Verified fresh dist/index.html build output.');
        } else if (fs.existsSync(path.join(appRoot, 'dist'))) {
          appendLog(logPath, 'Rebuilding frontend bundle...');
          runViteBuildSafe(appRoot, 180000, viteBuildEnv);
        }
      } catch (buildErr) {
        throw new Error(`Dependency or build step failed: ${buildErr.message}`);
      }
    }

    // 5. Run controlled database migrations across all profiles
    updateActiveMarker('mutating_db');
    writeStatus(statusPath, {
      job_id: jobId,
      state: 'migrating',
      progress_percent: 80,
      step_label: 'Running database migrations and integrity checks...',
    });
    const migrationTimeoutMs =
      Number.isFinite(Number(job.migrationTimeoutMs)) && Number(job.migrationTimeoutMs) > 0
        ? Number(job.migrationTimeoutMs)
        : DEFAULT_MIGRATION_TIMEOUT_MS;
    const migResults = runMigrationsAcrossAllProfiles(
      appRoot,
      dataDir,
      path.join(backupDataDir, 'migrations'),
      { logPath, timeoutMs: migrationTimeoutMs }
    );
    appendLog(logPath, `Completed migrations for ${migResults.length} profile database(s).`);

    // 6. Restart updated application and verify health
    updateActiveMarker('restarting');
    writeStatus(statusPath, {
      job_id: jobId,
      state: 'restarting',
      progress_percent: 90,
      step_label: 'Restarting My GPT Archive and verifying startup...',
    });
    const startupTimeoutMs =
      Number.isFinite(Number(job.startupTimeoutMs)) && Number(job.startupTimeoutMs) > 0
        ? Number(job.startupTimeoutMs)
        : DEFAULT_SERVER_STARTUP_TIMEOUT_MS;
    const spawned = spawnServerProcess(job, { phase: 'updated' });
    newPid = spawned.pid;
    appendLog(
      logPath,
      `Spawned updated server (pid ${newPid}, mode ${spawned.mode}) on port ${port}; stdout=${spawned.stdoutLogPath}, stderr=${spawned.stderrLogPath}`
    );

    const health = await waitForServerHealth(port, targetVersion, newPid, startupTimeoutMs, {
      getExitState: spawned.getExitState,
    });
    if (!health.ok) {
      const stdoutTail = readLogTail(spawned.stdoutLogPath);
      const stderrTail = readLogTail(spawned.stderrLogPath);
      appendLog(
        logPath,
        `Updated server startup verification failed: ${health.reason || 'unknown reason'}`
      );
      if (stderrTail) {
        appendLog(logPath, `Updated server stderr (${spawned.stderrLogPath}):\n${stderrTail}`);
      }
      if (stdoutTail) {
        appendLog(logPath, `Updated server stdout (${spawned.stdoutLogPath}):\n${stdoutTail}`);
      }
      const err = new Error(
        `Updated application v${targetVersion} failed startup verification on port ${port}: ${
          health.reason || 'health check failed'
        }${stderrTail ? ` | stderr: ${stderrTail.slice(-600)}` : ''}${
          stdoutTail && !stderrTail ? ` | stdout: ${stdoutTail.slice(-400)}` : ''
        }`
      );
      err.extraStatusFields = {
        startup_stdout: stdoutTail || null,
        startup_stderr: stderrTail || null,
        startup_stdout_log: spawned.stdoutLogPath,
        startup_stderr_log: spawned.stderrLogPath,
      };
      throw err;
    }

    let distBuildMeta = null;
    try {
      const distMetaPath = path.join(appRoot, 'dist', 'build-info.json');
      if (fs.existsSync(distMetaPath)) {
        distBuildMeta = JSON.parse(fs.readFileSync(distMetaPath, 'utf8'));
      }
    } catch {
      // ignore missing/malformed optional dist build-info.json
    }

    if (installedStatePath) {
      writeJsonAtomic(installedStatePath, {
        version: targetVersion,
        commit_sha: targetCommitSha,
        branch,
        repo,
        source_hash: distBuildMeta?.source_hash ?? null,
        build_id: distBuildMeta?.build_id ?? null,
        build_date: distBuildMeta?.build_date ?? null,
        updated_at: Date.now(),
        source: 'self_update',
      });
    }

    writeStatus(statusPath, {
      job_id: jobId,
      state: 'completed',
      progress_percent: 100,
      step_label: `Updated to v${targetVersion} successfully`,
      previous_version: previousVersion,
      target_version: targetVersion,
      installed_version: targetVersion,
      installed_commit_sha: targetCommitSha,
      build_id: distBuildMeta?.build_id ?? health.data?.build_id ?? null,
      build_date: distBuildMeta?.build_date ?? health.data?.build_date ?? null,
      error: null,
      startup_stdout: null,
      startup_stderr: null,
      startup_stdout_log: spawned.stdoutLogPath,
      startup_stderr_log: spawned.stderrLogPath,
      recovered: false,
      completed_at: Date.now(),
    });
    clearActiveMarker();
    appendLog(logPath, `Update job ${jobId} completed and verified successfully.`);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const extraStatusFields =
      err && typeof err === 'object' && err.extraStatusFields ? err.extraStatusFields : {};
    await rollbackEverything(reason, extraStatusFields);
  }
}

const isMainModule =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMainModule) {
  const args = parseArgs(process.argv.slice(2));
  if (args.recover) {
    try {
      const recovered = recoverInterruptedMarker(args.recover);
      console.log(JSON.stringify({ recovered }));
      process.exit(0);
    } catch (err) {
      console.error('Interrupted update recovery error:', err);
      process.exit(1);
    }
  } else {
    if (!args.job || !fs.existsSync(args.job)) {
      console.error('Missing or invalid --job path.');
      process.exit(1);
    }

    runJob(args.job)
      .then(() => process.exit(0))
      .catch((err) => {
        console.error('Updater fatal error:', err);
        process.exit(1);
      });
  }
}
