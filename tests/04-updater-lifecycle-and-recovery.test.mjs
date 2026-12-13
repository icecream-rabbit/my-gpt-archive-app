import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { recoverInterruptedUpdateIfNeeded } from '../server/updateRecovery.ts';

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

function setupIsolatedAppAndData(initialVersion = '1.0.0') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-e2e-'));
  const appRoot = path.join(root, 'app');
  const dataDir = path.join(root, 'data');
  const updaterDir = path.join(dataDir, 'updater');

  fs.mkdirSync(path.join(appRoot, 'server'), { recursive: true });
  fs.mkdirSync(path.join(appRoot, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(appRoot, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'profiles', 'prof-main', 'attachments'), { recursive: true });
  fs.mkdirSync(updaterDir, { recursive: true });

  // Symlink node_modules & copy migrations.ts + updater.mjs
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(appRoot, 'node_modules'));
  fs.copyFileSync(path.join(REPO_ROOT, 'server', 'fsRetry.ts'), path.join(appRoot, 'server', 'fsRetry.ts'));
  fs.copyFileSync(
    path.join(REPO_ROOT, 'server', 'migrations.ts'),
    path.join(appRoot, 'server', 'migrations.ts')
  );
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'updater.mjs'), path.join(appRoot, 'scripts', 'updater.mjs'));

  fs.writeFileSync(
    path.join(appRoot, 'version.json'),
    JSON.stringify({ version: initialVersion, schema_version: 2, channel: 'main' }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(appRoot, 'package.json'),
    JSON.stringify({ name: 'my-gpt-archive', version: initialVersion, type: 'module' }),
    'utf8'
  );
  fs.writeFileSync(path.join(appRoot, 'dist', 'index.html'), '<html><body>v1</body></html>\n', 'utf8');
  fs.writeFileSync(path.join(appRoot, '.env'), `MY_GPT_ARCHIVE_DATA_DIR=${dataDir}\nUSER_SECRET=preserve_me\n`, 'utf8');

  // Lightweight self-contained test server matching My GPT Archive /api/health contract
  const serverCode = `
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
const ver = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'version.json'), 'utf8')).version;
const port = Number(process.env.PORT || 3000);
const srv = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, version: ver, pid: process.pid }));
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(port, '127.0.0.1');
process.on('SIGTERM', () => srv.close(() => process.exit(0)));
process.on('SIGINT', () => srv.close(() => process.exit(0)));
`;
  fs.writeFileSync(path.join(appRoot, 'server.ts'), serverCode, 'utf8');

  // Seed user SQLite DB, attachments, and Ollama settings
  const dbPath = path.join(dataDir, 'profiles', 'prof-main', 'archive.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT);');
    db.exec('CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, content TEXT);');
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);');
    db.prepare('INSERT INTO conversations (id, title) VALUES (?, ?)').run('conv-1', 'Preserved Conversation');
    db.prepare('INSERT INTO messages (id, conversation_id, content) VALUES (?, ?, ?)').run(
      'msg-1',
      'conv-1',
      'Preserved user history'
    );
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('ai_ollama_url', 'http://localhost:11434');
  } finally {
    db.close();
  }
  fs.writeFileSync(
    path.join(dataDir, 'application-settings.json'),
    JSON.stringify({ version: 1, default_profile_id: 'prof-main', profiles: [{ id: 'prof-main', name: 'Personal' }] }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dataDir, 'profiles', 'prof-main', 'attachments', 'photo.png'),
    Buffer.from([137, 80, 78, 71])
  );

  return { root, appRoot, dataDir, updaterDir, dbPath };
}

function killPidBestEffort(pid) {
  if (!pid) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // ignore
  }
}

async function stopAllTestServersInHealth(port) {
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

test('[Linux/Local] Updater installs update cleanly, preserves SQLite/attachments/.env, updates SHA state, and cleans marker', async () => {
  const env = setupIsolatedAppAndData('1.0.0');
  const port = await getFreePort();
  const stagedDir = path.join(env.root, 'staged');
  fs.mkdirSync(path.join(stagedDir, 'server'), { recursive: true });
  fs.mkdirSync(path.join(stagedDir, 'dist'), { recursive: true });
  fs.copyFileSync(path.join(env.appRoot, 'server', 'fsRetry.ts'), path.join(stagedDir, 'server', 'fsRetry.ts'));
  fs.copyFileSync(
    path.join(env.appRoot, 'server', 'migrations.ts'),
    path.join(stagedDir, 'server', 'migrations.ts')
  );
  fs.copyFileSync(path.join(env.appRoot, 'server.ts'), path.join(stagedDir, 'server.ts'));
  fs.writeFileSync(
    path.join(stagedDir, 'version.json'),
    JSON.stringify({ version: '1.0.1', schema_version: 2, channel: 'main' }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(stagedDir, 'package.json'),
    JSON.stringify({ name: 'my-gpt-archive', version: '1.0.1', type: 'module' }),
    'utf8'
  );
  fs.writeFileSync(path.join(stagedDir, 'dist', 'index.html'), '<html><body>v1.0.1</body></html>\n', 'utf8');

  const runnerCopy = path.join(env.updaterDir, 'runner', 'updater.mjs');
  fs.mkdirSync(path.dirname(runnerCopy), { recursive: true });
  fs.copyFileSync(path.join(env.appRoot, 'scripts', 'updater.mjs'), runnerCopy);

  const oldChild = spawn(process.execPath, ['server.ts'], {
    cwd: env.appRoot,
    env: { ...process.env, PORT: String(port) },
    stdio: 'ignore',
  });
  await new Promise((r) => setTimeout(r, 400));

  const jobPath = path.join(env.updaterDir, 'job-success.json');
  const statusPath = path.join(env.updaterDir, 'status.json');
  const activeMarkerPath = path.join(env.updaterDir, 'active-update.json');
  const installedStatePath = path.join(env.updaterDir, 'installed-state.json');

  fs.writeFileSync(
    jobPath,
    JSON.stringify({
      jobId: 'job-e2e-success',
      appRoot: env.appRoot,
      dataDir: env.dataDir,
      updaterDir: env.updaterDir,
      extractedDir: stagedDir,
      backupAppDir: path.join(env.updaterDir, 'backups', 'app-v1.0.0'),
      backupDataDir: path.join(env.dataDir, 'backups', 'pre-update-v1.0.0'),
      statusPath,
      activeMarkerPath,
      installedStatePath,
      logPath: path.join(env.updaterDir, 'updater.log'),
      oldPid: oldChild.pid,
      port,
      previousVersion: '1.0.0',
      targetVersion: '1.0.1',
      previousCommitSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      targetCommitSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      useTsx: false,
      skipBuild: true,
      appManagedEntries: ['server', 'dist', 'version.json', 'package.json', 'server.ts'],
    }),
    'utf8'
  );

  try {
    execFileSync(process.execPath, [runnerCopy, '--job', jobPath], { encoding: 'utf8', timeout: 30000 });

    const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    assert.equal(status.state, 'completed');
    assert.equal(status.installed_version, '1.0.1');
    assert.equal(status.installed_commit_sha, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
    assert.equal(fs.existsSync(activeMarkerPath), false, 'Recovery marker must be cleared on completion');

    const installed = JSON.parse(fs.readFileSync(installedStatePath, 'utf8'));
    assert.equal(installed.version, '1.0.1');
    assert.equal(installed.commit_sha, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');

    // Verify DB & attachments & .env were preserved completely
    const db = new DatabaseSync(env.dbPath, { readOnly: true });
    try {
      const msg = db.prepare('SELECT content FROM messages WHERE id = ?').get('msg-1');
      assert.equal(msg.content, 'Preserved user history');
    } finally {
      db.close();
    }
    assert.equal(
      fs.existsSync(path.join(env.dataDir, 'profiles', 'prof-main', 'attachments', 'photo.png')),
      true
    );
    assert.match(fs.readFileSync(path.join(env.appRoot, '.env'), 'utf8'), /USER_SECRET=preserve_me/);
  } finally {
    oldChild.kill('SIGKILL');
    await stopAllTestServersInHealth(port);
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('[Linux/Local] Updater rolls back automatically when updated server crashes on startup OR migration fails', async () => {
  // Part A: Updated server crashes on startup
  const envCrash = setupIsolatedAppAndData('1.0.0');
  const portA = await getFreePort();
  const stagedCrash = path.join(envCrash.root, 'staged-crash');
  fs.mkdirSync(path.join(stagedCrash, 'server'), { recursive: true });
  fs.copyFileSync(
    path.join(envCrash.appRoot, 'server', 'fsRetry.ts'),
    path.join(stagedCrash, 'server', 'fsRetry.ts')
  );
  fs.copyFileSync(
    path.join(envCrash.appRoot, 'server', 'migrations.ts'),
    path.join(stagedCrash, 'server', 'migrations.ts')
  );
  fs.writeFileSync(
    path.join(stagedCrash, 'version.json'),
    JSON.stringify({ version: '1.0.2', schema_version: 2 }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(stagedCrash, 'package.json'),
    JSON.stringify({ name: 'my-gpt-archive', version: '1.0.2', type: 'module' }),
    'utf8'
  );
  fs.writeFileSync(path.join(stagedCrash, 'server.ts'), 'process.exit(1);\n', 'utf8');

  const runnerA = path.join(envCrash.updaterDir, 'runner', 'updater.mjs');
  fs.mkdirSync(path.dirname(runnerA), { recursive: true });
  fs.copyFileSync(path.join(envCrash.appRoot, 'scripts', 'updater.mjs'), runnerA);

  const jobA = path.join(envCrash.updaterDir, 'job-crash.json');
  const statusA = path.join(envCrash.updaterDir, 'status.json');
  const markerA = path.join(envCrash.updaterDir, 'active-update.json');
  fs.writeFileSync(
    jobA,
    JSON.stringify({
      jobId: 'job-crash-rollback',
      appRoot: envCrash.appRoot,
      dataDir: envCrash.dataDir,
      updaterDir: envCrash.updaterDir,
      extractedDir: stagedCrash,
      backupAppDir: path.join(envCrash.updaterDir, 'backups', 'app-v1.0.0'),
      backupDataDir: path.join(envCrash.dataDir, 'backups', 'pre-update-v1.0.0'),
      statusPath: statusA,
      activeMarkerPath: markerA,
      installedStatePath: path.join(envCrash.updaterDir, 'installed-state.json'),
      logPath: path.join(envCrash.updaterDir, 'updater.log'),
      oldPid: null,
      port: portA,
      previousVersion: '1.0.0',
      targetVersion: '1.0.2',
      previousCommitSha: 'sha_prev',
      targetCommitSha: 'sha_bad',
      useTsx: false,
      skipBuild: true,
      appManagedEntries: ['server', 'version.json', 'package.json', 'server.ts'],
    }),
    'utf8'
  );

  try {
    execFileSync(process.execPath, [runnerA, '--job', jobA], { encoding: 'utf8', timeout: 45000 });
    const st = JSON.parse(fs.readFileSync(statusA, 'utf8'));
    assert.equal(st.state, 'rolled_back');
    assert.equal(st.recovered, true);
    assert.equal(fs.existsSync(markerA), false);
    const restoredVer = JSON.parse(fs.readFileSync(path.join(envCrash.appRoot, 'version.json'), 'utf8')).version;
    assert.equal(restoredVer, '1.0.0');
  } finally {
    await stopAllTestServersInHealth(portA);
    fs.rmSync(envCrash.root, { recursive: true, force: true });
  }

  // Part B: Failed database migration rolls back DB + app files cleanly
  const envMigFail = setupIsolatedAppAndData('1.0.0');
  const portB = await getFreePort();
  const stagedMigFail = path.join(envMigFail.root, 'staged-migfail');
  fs.mkdirSync(path.join(stagedMigFail, 'server'), { recursive: true });
  fs.copyFileSync(
    path.join(envMigFail.appRoot, 'server', 'fsRetry.ts'),
    path.join(stagedMigFail, 'server', 'fsRetry.ts')
  );
  fs.writeFileSync(
    path.join(stagedMigFail, 'server', 'migrations.ts'),
    'export function runDatabaseMigrationsSafely() { throw new Error("Simulated migration crash"); }\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(stagedMigFail, 'version.json'),
    JSON.stringify({ version: '1.0.3', schema_version: 99 }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(stagedMigFail, 'package.json'),
    JSON.stringify({ name: 'my-gpt-archive', version: '1.0.3', type: 'module' }),
    'utf8'
  );
  fs.copyFileSync(path.join(envMigFail.appRoot, 'server.ts'), path.join(stagedMigFail, 'server.ts'));

  const runnerB = path.join(envMigFail.updaterDir, 'runner', 'updater.mjs');
  fs.mkdirSync(path.dirname(runnerB), { recursive: true });
  fs.copyFileSync(path.join(envMigFail.appRoot, 'scripts', 'updater.mjs'), runnerB);

  const jobB = path.join(envMigFail.updaterDir, 'job-migfail.json');
  const statusB = path.join(envMigFail.updaterDir, 'status.json');
  fs.writeFileSync(
    jobB,
    JSON.stringify({
      jobId: 'job-migfail-rollback',
      appRoot: envMigFail.appRoot,
      dataDir: envMigFail.dataDir,
      updaterDir: envMigFail.updaterDir,
      extractedDir: stagedMigFail,
      backupAppDir: path.join(envMigFail.updaterDir, 'backups', 'app-v1.0.0'),
      backupDataDir: path.join(envMigFail.dataDir, 'backups', 'pre-update-v1.0.0'),
      statusPath: statusB,
      activeMarkerPath: path.join(envMigFail.updaterDir, 'active-update.json'),
      installedStatePath: path.join(envMigFail.updaterDir, 'installed-state.json'),
      logPath: path.join(envMigFail.updaterDir, 'updater.log'),
      oldPid: null,
      port: portB,
      previousVersion: '1.0.0',
      targetVersion: '1.0.3',
      useTsx: false,
      skipBuild: true,
      appManagedEntries: ['server', 'version.json', 'package.json', 'server.ts'],
    }),
    'utf8'
  );

  try {
    execFileSync(process.execPath, [runnerB, '--job', jobB], { encoding: 'utf8', timeout: 30000 });
    const st = JSON.parse(fs.readFileSync(statusB, 'utf8'));
    assert.equal(st.state, 'rolled_back');
    assert.match(st.error, /Simulated migration crash/);
    const db = new DatabaseSync(envMigFail.dbPath, { readOnly: true });
    try {
      const msg = db.prepare('SELECT content FROM messages WHERE id = ?').get('msg-1');
      assert.equal(msg.content, 'Preserved user history');
    } finally {
      db.close();
    }
  } finally {
    await stopAllTestServersInHealth(portB);
    fs.rmSync(envMigFail.root, { recursive: true, force: true });
  }
});

test('[Linux/Local] Interrupted update recovery restores app files & SQLite backup when active-update.json has dead PID', () => {
  const env = setupIsolatedAppAndData('1.0.0');
  const backupAppDir = path.join(env.updaterDir, 'backups', 'app-v1.0.0');
  const backupDbFile = path.join(env.dataDir, 'backups', 'pre-update-v1.0.0', 'profiles', 'prof-main', 'archive.sqlite');

  try {
    // Create clean pre-update backups
    fs.mkdirSync(path.dirname(backupDbFile), { recursive: true });
    fs.copyFileSync(env.dbPath, backupDbFile);
    fs.mkdirSync(backupAppDir, { recursive: true });
    fs.copyFileSync(path.join(env.appRoot, 'version.json'), path.join(backupAppDir, 'version.json'));
    fs.copyFileSync(path.join(env.appRoot, 'server.ts'), path.join(backupAppDir, 'server.ts'));

    // Simulate power failure mid-update: corrupted app files + altered DB + stale active-update.json
    fs.writeFileSync(path.join(env.appRoot, 'server.ts'), 'CORRUPTED HALF WRITTEN FILE', 'utf8');
    fs.writeFileSync(path.join(env.appRoot, 'version.json'), '{"version":"1.9.9"}', 'utf8');
    const db = new DatabaseSync(env.dbPath);
    try {
      db.prepare('DELETE FROM messages WHERE id = ?').run('msg-1');
    } finally {
      db.close();
    }

    const markerPath = path.join(env.updaterDir, 'active-update.json');
    const statusPath = path.join(env.updaterDir, 'status.json');
    fs.writeFileSync(
      markerPath,
      JSON.stringify({
        jobId: 'job-powerloss',
        phase: 'mutating_app',
        updaterPid: 999999, // Dead PID
        appRoot: env.appRoot,
        dataDir: env.dataDir,
        updaterDir: env.updaterDir,
        backupAppDir,
        backupDataDir: path.join(env.dataDir, 'backups', 'pre-update-v1.0.0'),
        statusPath,
        logPath: path.join(env.updaterDir, 'updater.log'),
        installedStatePath: path.join(env.updaterDir, 'installed-state.json'),
        previousVersion: '1.0.0',
        targetVersion: '1.9.9',
        previousCommitSha: 'sha_clean',
        appManagedEntries: ['version.json', 'server.ts'],
        dbBackupManifest: {
          databases: [{ id: 'prof-main', src: env.dbPath, backup: backupDbFile }],
          configs: [],
        },
        startedAt: Date.now(),
      }),
      'utf8'
    );

    // First verify live updater PID is respected and NOT prematurely recovered
    fs.writeFileSync(
      markerPath,
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(markerPath, 'utf8')),
        phase: 'restarting',
        updaterPid: process.ppid, // Alive parent PID
      }),
      'utf8'
    );
    const liveSkip = recoverInterruptedUpdateIfNeeded({ updaterDir: env.updaterDir });
    assert.equal(liveSkip.recovered, false);
    assert.equal(liveSkip.activeUpdaterRunning, true);

    // Now mark dead PID and run actual interrupted-update recovery
    fs.writeFileSync(
      markerPath,
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(markerPath, 'utf8')),
        phase: 'mutating_app',
        updaterPid: 999999,
      }),
      'utf8'
    );
    const result = recoverInterruptedUpdateIfNeeded({ updaterDir: env.updaterDir });
    assert.equal(result.recovered, true);
    assert.equal(fs.existsSync(markerPath), false);

    // App and DB must be cleanly restored
    const restoredVer = JSON.parse(fs.readFileSync(path.join(env.appRoot, 'version.json'), 'utf8')).version;
    assert.equal(restoredVer, '1.0.0');
    const restoredStatus = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    assert.equal(restoredStatus.state, 'rolled_back');
    assert.equal(restoredStatus.recovered, true);

    const dbRead = new DatabaseSync(env.dbPath, { readOnly: true });
    try {
      const msg = dbRead.prepare('SELECT content FROM messages WHERE id = ?').get('msg-1');
      assert.equal(msg.content, 'Preserved user history');
    } finally {
      dbRead.close();
    }
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});
