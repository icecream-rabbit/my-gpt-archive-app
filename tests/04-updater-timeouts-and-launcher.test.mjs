import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_LAUNCHER_TIMEOUT_MS, waitForServer } from '../scripts/launcher.mjs';
import {
  DEFAULT_MIGRATION_TIMEOUT_MS,
  DEFAULT_ROLLBACK_STARTUP_TIMEOUT_MS,
  DEFAULT_SERVER_STARTUP_TIMEOUT_MS,
  probeHealth,
  waitForServerHealth,
} from '../scripts/updater.mjs';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function killPidBestEffort(pid) {
  if (!pid) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // ignore
  }
}

async function stopServerByHealth(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`);
    if (res.ok) {
      const data = await res.json();
      if (data?.pid) killPidBestEffort(data.pid);
    }
  } catch {
    // not running
  }
}

function seedProfileDb(dbPath, markerText) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT);');
    db.exec('CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, content TEXT);');
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);');
    db.prepare('INSERT INTO conversations (id, title) VALUES (?, ?)').run('conv-1', markerText);
    db.prepare('INSERT INTO messages (id, conversation_id, content) VALUES (?, ?, ?)').run(
      'msg-1',
      'conv-1',
      markerText
    );
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('ai_ollama_url', 'http://localhost:11434');
  } finally {
    db.close();
  }
}

function makeServerScript({ delayMs = 0, crash = false, stdoutMsg = '', stderrMsg = '' } = {}) {
  return `
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
const ver = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'version.json'), 'utf8')).version;
const port = Number(process.env.PORT || 3000);
${stdoutMsg ? `console.log(${JSON.stringify(stdoutMsg)});` : ''}
${stderrMsg ? `console.error(${JSON.stringify(stderrMsg)});` : ''}
${
  crash
    ? 'process.exit(1);'
    : `
const srv = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, version: ver, pid: process.pid }));
    return;
  }
  res.writeHead(404);
  res.end();
});
setTimeout(() => {
  srv.listen(port, '127.0.0.1');
}, ${Number(delayMs) || 0});
process.on('SIGTERM', () => srv.close(() => process.exit(0)));
process.on('SIGINT', () => srv.close(() => process.exit(0)));
`
}
`;
}

function setupFixture({ initialVersion = '1.0.0', initialServerOpts = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-timeout-e2e-'));
  const appRoot = path.join(root, 'app');
  const dataDir = path.join(root, 'data');
  const updaterDir = path.join(dataDir, 'updater');

  fs.mkdirSync(path.join(appRoot, 'server'), { recursive: true });
  fs.mkdirSync(path.join(appRoot, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(appRoot, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'profiles', 'prof-main', 'attachments'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'profiles', 'prof-work', 'attachments'), { recursive: true });
  fs.mkdirSync(updaterDir, { recursive: true });

  fs.copyFileSync(path.join(REPO_ROOT, 'server', 'fsRetry.ts'), path.join(appRoot, 'server', 'fsRetry.ts'));
  fs.copyFileSync(path.join(REPO_ROOT, 'server', 'migrations.ts'), path.join(appRoot, 'server', 'migrations.ts'));
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'updater.mjs'), path.join(appRoot, 'scripts', 'updater.mjs'));

  fs.writeFileSync(
    path.join(appRoot, 'version.json'),
    JSON.stringify({ version: initialVersion, schema_version: 5, channel: 'main' }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(appRoot, 'package.json'),
    JSON.stringify({ name: 'my-gpt-archive', version: initialVersion, type: 'module' }),
    'utf8'
  );
  fs.writeFileSync(path.join(appRoot, 'dist', 'index.html'), `<html><body>${initialVersion}</body></html>\n`, 'utf8');
  const envContent = `MY_GPT_ARCHIVE_DATA_DIR=${dataDir}\nUSER_PRIVATE_ENV_KEY=keep_intact_991\n`;
  fs.writeFileSync(path.join(appRoot, '.env'), envContent, 'utf8');
  fs.writeFileSync(path.join(appRoot, 'server.ts'), makeServerScript(initialServerOpts), 'utf8');

  const mainDbPath = path.join(dataDir, 'profiles', 'prof-main', 'archive.sqlite');
  const workDbPath = path.join(dataDir, 'profiles', 'prof-work', 'archive.sqlite');
  seedProfileDb(mainDbPath, 'Main profile history preserved');
  seedProfileDb(workDbPath, 'Work profile history preserved');

  const appSettingsPath = path.join(dataDir, 'application-settings.json');
  const appSettingsContent = JSON.stringify(
    {
      version: 1,
      default_profile_id: 'prof-main',
      profiles: [
        { id: 'prof-main', name: 'Personal' },
        { id: 'prof-work', name: 'Work' },
      ],
    },
    null,
    2
  );
  fs.writeFileSync(appSettingsPath, appSettingsContent, 'utf8');

  const profMainSettingsPath = path.join(dataDir, 'profiles', 'prof-main', 'profile-settings.json');
  fs.writeFileSync(profMainSettingsPath, JSON.stringify({ theme: 'dark', label: 'Personal' }), 'utf8');

  const attMainBytes = crypto.randomBytes(256);
  const attMainPath = path.join(dataDir, 'profiles', 'prof-main', 'attachments', 'receipt.png');
  fs.writeFileSync(attMainPath, attMainBytes);

  const runnerCopy = path.join(updaterDir, 'runner', 'updater.mjs');
  fs.mkdirSync(path.dirname(runnerCopy), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'updater.mjs'), runnerCopy);

  return {
    root,
    appRoot,
    dataDir,
    updaterDir,
    runnerCopy,
    mainDbPath,
    workDbPath,
    appSettingsPath,
    appSettingsContent,
    profMainSettingsPath,
    attMainPath,
    attMainBytes,
    envContent,
  };
}

function createStaged(root, { version, serverOpts = {}, migrationsCode = null } = {}) {
  const stagedDir = path.join(root, `staged-${version}-${Date.now()}`);
  fs.mkdirSync(path.join(stagedDir, 'server'), { recursive: true });
  fs.mkdirSync(path.join(stagedDir, 'dist'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'server', 'fsRetry.ts'), path.join(stagedDir, 'server', 'fsRetry.ts'));
  if (migrationsCode) {
    fs.writeFileSync(path.join(stagedDir, 'server', 'migrations.ts'), migrationsCode, 'utf8');
  } else {
    fs.copyFileSync(path.join(REPO_ROOT, 'server', 'migrations.ts'), path.join(stagedDir, 'server', 'migrations.ts'));
  }
  fs.writeFileSync(
    path.join(stagedDir, 'version.json'),
    JSON.stringify({ version, schema_version: 5, channel: 'main' }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(stagedDir, 'package.json'),
    JSON.stringify({ name: 'my-gpt-archive', version, type: 'module' }),
    'utf8'
  );
  fs.writeFileSync(path.join(stagedDir, 'dist', 'index.html'), `<html><body>${version}</body></html>\n`, 'utf8');
  fs.writeFileSync(path.join(stagedDir, 'server.ts'), makeServerScript(serverOpts), 'utf8');
  return stagedDir;
}

test('Default updater & launcher timeout constants match hardened specifications', () => {
  assert.ok(DEFAULT_MIGRATION_TIMEOUT_MS >= 120000);
  assert.ok(DEFAULT_SERVER_STARTUP_TIMEOUT_MS >= 60000);
  assert.ok(DEFAULT_ROLLBACK_STARTUP_TIMEOUT_MS >= 60000);
  assert.ok(DEFAULT_LAUNCHER_TIMEOUT_MS >= 60000);
});

test('Scenario 5: Invalid or incomplete /api/health responses are strictly rejected by probeHealth and waitForServerHealth', async () => {
  let mode = 'html';
  const expectedVer = '1.2.0';
  const expectedPid = process.pid;

  const srv = http.createServer((req, res) => {
    if (req.url !== '/api/health') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (mode === 'html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>fallback</body></html>');
    } else if (mode === 'ok_false') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, version: expectedVer, pid: expectedPid }));
    } else if (mode === 'missing_version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, pid: expectedPid }));
    } else if (mode === 'missing_pid') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: expectedVer }));
    } else if (mode === 'wrong_version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: '1.0.0', pid: expectedPid }));
    } else if (mode === 'wrong_pid') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: expectedVer, pid: expectedPid + 12345 }));
    } else if (mode === 'http_500') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: expectedVer, pid: expectedPid }));
    } else if (mode === 'valid') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: expectedVer, pid: expectedPid }));
    }
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;

  try {
    for (const badMode of [
      'html',
      'ok_false',
      'missing_version',
      'missing_pid',
      'http_500',
    ]) {
      mode = badMode;
      const probe = await probeHealth(port);
      assert.equal(probe.ok, false, `probeHealth must reject "${badMode}"`);
    }

    for (const mismatchMode of ['wrong_version', 'wrong_pid']) {
      mode = mismatchMode;
      const check = await waitForServerHealth(port, expectedVer, expectedPid, 800);
      assert.equal(check.ok, false, `waitForServerHealth must reject "${mismatchMode}"`);
    }

    mode = 'valid';
    const goodProbe = await probeHealth(port);
    assert.equal(goodProbe.ok, true);
    const goodWait = await waitForServerHealth(port, expectedVer, expectedPid, 1500);
    assert.equal(goodWait.ok, true);
    assert.equal(goodWait.data.version, expectedVer);
    assert.equal(goodWait.data.pid, expectedPid);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('Scenario 4 & 7: Crashing server captures stdout/stderr to separate logs, updater.log, status.json, and leaves all personal data untouched', async () => {
  const fix = setupFixture({ initialVersion: '1.0.0' });
  const port = await getFreePort();
  const staged = createStaged(fix.root, {
    version: '1.0.1',
    serverOpts: {
      crash: true,
      stdoutMsg: 'STARTUP_STDOUT_DIAGNOSTIC_ALPHA',
      stderrMsg: 'FATAL_CRASH_STDERR_OMEGA_9182',
    },
  });

  const jobPath = path.join(fix.updaterDir, 'job-crash.json');
  const statusPath = path.join(fix.updaterDir, 'status.json');
  const logPath = path.join(fix.updaterDir, 'updater.log');
  fs.writeFileSync(
    jobPath,
    JSON.stringify({
      jobId: 'job-crash-diag',
      appRoot: fix.appRoot,
      dataDir: fix.dataDir,
      updaterDir: fix.updaterDir,
      extractedDir: staged,
      backupAppDir: path.join(fix.updaterDir, 'backups', 'app-v1.0.0'),
      backupDataDir: path.join(fix.dataDir, 'backups', 'pre-update-v1.0.0'),
      statusPath,
      activeMarkerPath: path.join(fix.updaterDir, 'active-update.json'),
      installedStatePath: path.join(fix.updaterDir, 'installed-state.json'),
      logPath,
      oldPid: null,
      port,
      previousVersion: '1.0.0',
      targetVersion: '1.0.1',
      useTsx: false,
      skipBuild: true,
      appManagedEntries: ['server', 'dist', 'version.json', 'package.json', 'server.ts'],
    }),
    'utf8'
  );

  try {
    await execFileAsync(process.execPath, [fix.runnerCopy, '--job', jobPath], {
      encoding: 'utf8',
      timeout: 30000,
    });

    const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    assert.equal(status.state, 'rolled_back');
    assert.equal(status.recovered, true);
    assert.equal(status.installed_version, '1.0.0');

    // Separate stdout/stderr log files captured
    assert.ok(status.startup_stdout_log && fs.existsSync(status.startup_stdout_log));
    assert.ok(status.startup_stderr_log && fs.existsSync(status.startup_stderr_log));
    assert.match(fs.readFileSync(status.startup_stdout_log, 'utf8'), /STARTUP_STDOUT_DIAGNOSTIC_ALPHA/);
    assert.match(fs.readFileSync(status.startup_stderr_log, 'utf8'), /FATAL_CRASH_STDERR_OMEGA_9182/);

    // status.json & updater.log both contain the captured stderr output
    assert.match(status.startup_stderr || '', /FATAL_CRASH_STDERR_OMEGA_9182/);
    assert.match(status.error || '', /FATAL_CRASH_STDERR_OMEGA_9182/);
    const updaterLog = fs.readFileSync(logPath, 'utf8');
    assert.match(updaterLog, /FATAL_CRASH_STDERR_OMEGA_9182/);
    assert.match(updaterLog, /STARTUP_STDOUT_DIAGNOSTIC_ALPHA/);

    // Scenario 7: Personal DBs, profiles, attachments, settings, and .env untouched
    for (const [dbPath, expected] of [
      [fix.mainDbPath, 'Main profile history preserved'],
      [fix.workDbPath, 'Work profile history preserved'],
    ]) {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.equal(db.prepare('SELECT content FROM messages WHERE id = ?').get('msg-1').content, expected);
      } finally {
        db.close();
      }
    }
    assert.deepEqual(fs.readFileSync(fix.attMainPath), fix.attMainBytes);
    assert.equal(fs.readFileSync(fix.appSettingsPath, 'utf8'), fix.appSettingsContent);
    assert.equal(
      JSON.parse(fs.readFileSync(fix.profMainSettingsPath, 'utf8')).label,
      'Personal'
    );
    assert.equal(fs.readFileSync(path.join(fix.appRoot, '.env'), 'utf8'), fix.envContent);
  } finally {
    await stopServerByHealth(port);
    fs.rmSync(fix.root, { recursive: true, force: true });
  }
});

describe('Slow-timing updater & launcher recovery tests (run concurrently across isolated temp workspaces)', { concurrency: 4 }, () => {
  test('Scenario 1: Database migration taking >30 seconds succeeds under default 120s timeout and logs start/finish per profile', async () => {
    const fix = setupFixture({ initialVersion: '1.0.0' });
    const port = await getFreePort();
    // Custom migration pauses ~16s per profile across 2 profiles (~32s total; or >30s on prof-main alone)
    const slowMigrationCode = `
import { DatabaseSync } from 'node:sqlite';
const sleepBuf = new SharedArrayBuffer(4);
const sleepArr = new Int32Array(sleepBuf);
export function runDatabaseMigrationsSafely({ dbPath }) {
  if (dbPath.includes('prof-main')) {
    Atomics.wait(sleepArr, 0, 0, 31500);
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const chk = db.prepare('PRAGMA quick_check').get();
    if (String(Object.values(chk)[0]).toLowerCase() !== 'ok') {
      throw new Error('Integrity failed');
    }
  } finally {
    db.close();
  }
  return { dbPath, verifiedQuickCheck: true, slowMigrationMs: 31500 };
}
`;
    const staged = createStaged(fix.root, {
      version: '1.1.0',
      migrationsCode: slowMigrationCode,
    });

    const jobPath = path.join(fix.updaterDir, 'job-slow-mig.json');
    const statusPath = path.join(fix.updaterDir, 'status.json');
    const logPath = path.join(fix.updaterDir, 'updater.log');
    fs.writeFileSync(
      jobPath,
      JSON.stringify({
        jobId: 'job-slow-mig',
        appRoot: fix.appRoot,
        dataDir: fix.dataDir,
        updaterDir: fix.updaterDir,
        extractedDir: staged,
        backupAppDir: path.join(fix.updaterDir, 'backups', 'app-v1.0.0'),
        backupDataDir: path.join(fix.dataDir, 'backups', 'pre-update-v1.0.0'),
        statusPath,
        activeMarkerPath: path.join(fix.updaterDir, 'active-update.json'),
        installedStatePath: path.join(fix.updaterDir, 'installed-state.json'),
        logPath,
        oldPid: null,
        port,
        previousVersion: '1.0.0',
        targetVersion: '1.1.0',
        useTsx: false,
        skipBuild: true,
        // Intentionally NO migrationTimeoutMs override — proves default > 30s
        appManagedEntries: ['server', 'dist', 'version.json', 'package.json', 'server.ts'],
      }),
      'utf8'
    );

    try {
      await execFileAsync(process.execPath, [fix.runnerCopy, '--job', jobPath], {
        encoding: 'utf8',
        timeout: 90000,
      });

      const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
      assert.equal(status.state, 'completed');
      assert.equal(status.installed_version, '1.1.0');

      const logText = fs.readFileSync(logPath, 'utf8');
      assert.match(logText, /Starting database migration for profile "prof-main"/);
      assert.match(logText, /Finished database migration for profile "prof-main" in \d+ms\./);
      assert.match(logText, /Starting database migration for profile "prof-work"/);
      assert.match(logText, /Finished database migration for profile "prof-work" in \d+ms\./);

      const db = new DatabaseSync(fix.mainDbPath, { readOnly: true });
      try {
        assert.equal(
          db.prepare('SELECT content FROM messages WHERE id = ?').get('msg-1').content,
          'Main profile history preserved'
        );
      } finally {
        db.close();
      }
      assert.deepEqual(fs.readFileSync(fix.attMainPath), fix.attMainBytes);
      assert.equal(fs.readFileSync(path.join(fix.appRoot, '.env'), 'utf8'), fix.envContent);
    } finally {
      await stopServerByHealth(port);
      fs.rmSync(fix.root, { recursive: true, force: true });
    }
  });

  test('Scenario 2: Updated server taking >20 seconds to become healthy completes under default 60s timeout', async () => {
    const fix = setupFixture({ initialVersion: '1.0.0' });
    const port = await getFreePort();
    const staged = createStaged(fix.root, {
      version: '1.1.0',
      serverOpts: { delayMs: 21500 },
    });

    const jobPath = path.join(fix.updaterDir, 'job-slow-start.json');
    const statusPath = path.join(fix.updaterDir, 'status.json');
    fs.writeFileSync(
      jobPath,
      JSON.stringify({
        jobId: 'job-slow-start',
        appRoot: fix.appRoot,
        dataDir: fix.dataDir,
        updaterDir: fix.updaterDir,
        extractedDir: staged,
        backupAppDir: path.join(fix.updaterDir, 'backups', 'app-v1.0.0'),
        backupDataDir: path.join(fix.dataDir, 'backups', 'pre-update-v1.0.0'),
        statusPath,
        activeMarkerPath: path.join(fix.updaterDir, 'active-update.json'),
        installedStatePath: path.join(fix.updaterDir, 'installed-state.json'),
        logPath: path.join(fix.updaterDir, 'updater.log'),
        oldPid: null,
        port,
        previousVersion: '1.0.0',
        targetVersion: '1.1.0',
        useTsx: false,
        skipBuild: true,
        // Intentionally NO startupTimeoutMs override — proves default > 20s
        appManagedEntries: ['server', 'dist', 'version.json', 'package.json', 'server.ts'],
      }),
      'utf8'
    );

    try {
      await execFileAsync(process.execPath, [fix.runnerCopy, '--job', jobPath], {
        encoding: 'utf8',
        timeout: 90000,
      });

      const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
      assert.equal(status.state, 'completed');
      assert.equal(status.installed_version, '1.1.0');

      const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = await healthRes.json();
      assert.equal(healthBody.ok, true);
      assert.equal(healthBody.version, '1.1.0');
    } finally {
      await stopServerByHealth(port);
      fs.rmSync(fix.root, { recursive: true, force: true });
    }
  });

  test('Scenario 3: Rollback server taking >15 seconds to become healthy succeeds under default 60s rollback timeout', async () => {
    const fix = setupFixture({
      initialVersion: '1.0.0',
      initialServerOpts: { delayMs: 16500 },
    });
    const port = await getFreePort();
    const staged = createStaged(fix.root, {
      version: '1.1.0',
      serverOpts: { crash: true, stderrMsg: 'Updated server crash triggering slow rollback' },
    });

    const jobPath = path.join(fix.updaterDir, 'job-slow-rollback.json');
    const statusPath = path.join(fix.updaterDir, 'status.json');
    fs.writeFileSync(
      jobPath,
      JSON.stringify({
        jobId: 'job-slow-rollback',
        appRoot: fix.appRoot,
        dataDir: fix.dataDir,
        updaterDir: fix.updaterDir,
        extractedDir: staged,
        backupAppDir: path.join(fix.updaterDir, 'backups', 'app-v1.0.0'),
        backupDataDir: path.join(fix.dataDir, 'backups', 'pre-update-v1.0.0'),
        statusPath,
        activeMarkerPath: path.join(fix.updaterDir, 'active-update.json'),
        installedStatePath: path.join(fix.updaterDir, 'installed-state.json'),
        logPath: path.join(fix.updaterDir, 'updater.log'),
        oldPid: null,
        port,
        previousVersion: '1.0.0',
        targetVersion: '1.1.0',
        useTsx: false,
        skipBuild: true,
        // Intentionally NO rollbackStartupTimeoutMs override — proves default > 15s
        appManagedEntries: ['server', 'dist', 'version.json', 'package.json', 'server.ts'],
      }),
      'utf8'
    );

    try {
      await execFileAsync(process.execPath, [fix.runnerCopy, '--job', jobPath], {
        encoding: 'utf8',
        timeout: 90000,
      });

      const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
      assert.equal(status.state, 'rolled_back');
      assert.equal(status.recovered, true);
      assert.equal(status.installed_version, '1.0.0');

      const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = await healthRes.json();
      assert.equal(healthBody.ok, true);
      assert.equal(healthBody.version, '1.0.0');
    } finally {
      await stopServerByHealth(port);
      fs.rmSync(fix.root, { recursive: true, force: true });
    }
  });

  test('Scenario 6: Launcher waitForServer and CLI tolerate >10s startup, per-request timeouts, and non-2xx responses before succeeding', async () => {
    // Part A: Direct waitForServer against a server that hangs 1 request, serves 503, then succeeds after ~11.2s
    const startAt = Date.now();
    let reqCount = 0;
    const srv = http.createServer((req, res) => {
      if (req.url !== '/api/health') {
        res.writeHead(404);
        res.end();
        return;
      }
      reqCount++;
      const elapsed = Date.now() - startAt;
      if (reqCount === 1) {
        // Deliberately hang first request so per-request timeout aborts and retries
        return;
      }
      if (elapsed < 11200) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, starting: true }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: '1.1.0', pid: process.pid }));
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const portA = srv.address().port;

    try {
      const result = await waitForServer({
        port: portA,
        requestTimeoutMs: 600,
        retryDelayMs: 250,
      });
      assert.equal(result.ok, true);
      assert.equal(result.status, 200);
      assert.ok(Date.now() - startAt >= 10500, 'Expected waitForServer to succeed after >10s delay');
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }

    // Part B: waitForServer rejects persistent HTTP 500 instead of treating error status as healthy
    const srv500 = http.createServer((_req, res) => {
      res.writeHead(500);
      res.end('Internal Error');
    });
    await new Promise((resolve) => srv500.listen(0, '127.0.0.1', resolve));
    const port500 = srv500.address().port;
    try {
      await assert.rejects(
        () => waitForServer({ port: port500, timeoutMs: 800, retryDelayMs: 150 }),
        /Timed out after 800ms.*HTTP 500/
      );
    } finally {
      await new Promise((resolve) => srv500.close(resolve));
    }

    // Part C: Real launcher.mjs subprocess in isolated workspace with slow server (~11s)
    const rootC = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-launcher-cli-'));
    const portC = await getFreePort();
    fs.mkdirSync(path.join(rootC, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(rootC, 'dist'), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'launcher.mjs'), path.join(rootC, 'scripts', 'launcher.mjs'));
    fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'nodeRuntime.mjs'), path.join(rootC, 'scripts', 'nodeRuntime.mjs'));
    fs.writeFileSync(path.join(rootC, 'package.json'), JSON.stringify({ name: 'launcher-test', type: 'module' }), 'utf8');
    fs.writeFileSync(path.join(rootC, 'version.json'), JSON.stringify({ version: '1.1.0' }), 'utf8');
    fs.writeFileSync(path.join(rootC, 'dist', 'index.html'), '<html><body>ok</body></html>', 'utf8');
    fs.writeFileSync(path.join(rootC, 'server.ts'), makeServerScript({ delayMs: 11200 }), 'utf8');

    const child = spawn(process.execPath, [path.join(rootC, 'scripts', 'launcher.mjs')], {
      cwd: rootC,
      env: {
        ...process.env,
        PORT: String(portC),
        MY_GPT_ARCHIVE_NO_BROWSER: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });

    try {
      const deadline = Date.now() + 25000;
      while (Date.now() < deadline && !stdout.includes('Server is healthy.')) {
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.match(stdout, /Server is healthy\. Opening http:\/\/localhost:/);
      assert.doesNotMatch(stderr, /Timed out waiting for My GPT Archive server/);
    } finally {
      killPidBestEffort(child.pid);
      await stopServerByHealth(portC);
      await new Promise((r) => setTimeout(r, 150));
      fs.rmSync(rootC, { recursive: true, force: true });
    }
  });
});
