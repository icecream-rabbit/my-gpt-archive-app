import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveNodeTsLaunchStrategy as launcherStrategy } from '../scripts/nodeRuntime.mjs';
import { buildServerLaunchPlan, resolveNodeTsLaunchStrategy as updaterStrategy } from '../scripts/updater.mjs';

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

async function waitForHealth(port, expectedVersion, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) {
        const data = await res.json();
        if (!expectedVersion || data?.version === expectedVersion) {
          return data;
        }
      }
    } catch {
      // retry until timeout
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for health on port ${port} (expected ${expectedVersion || 'any'})`);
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
      const body = await res.json();
      if (body?.pid) killPidBestEffort(body.pid);
    }
  } catch {
    // already stopped
  }
}

function copyRealAppForIsolation(destRoot, { version = '1.0.0', includeDist = true } = {}) {
  const entries = [
    'server',
    'src',
    'scripts',
    'public',
    'index.html',
    'package.json',
    'tsconfig.json',
    'vite.config.ts',
    'metadata.json',
    'server.ts',
  ];
  fs.mkdirSync(destRoot, { recursive: true });
  for (const entry of entries) {
    const srcPath = path.join(REPO_ROOT, entry);
    if (!fs.existsSync(srcPath)) continue;
    fs.cpSync(srcPath, path.join(destRoot, entry), { recursive: true });
  }
  fs.writeFileSync(
    path.join(destRoot, 'version.json'),
    JSON.stringify({ version, schema_version: 2, release_date: '2026-12-03', channel: 'main' }, null, 2),
    'utf8'
  );
  if (includeDist && fs.existsSync(path.join(REPO_ROOT, 'dist', 'index.html'))) {
    fs.cpSync(path.join(REPO_ROOT, 'dist'), path.join(destRoot, 'dist'), { recursive: true });
  }
}

function seedRealProfileData(dataDir) {
  const profId = 'prof-e2e-main';
  const profDir = path.join(dataDir, 'profiles', profId);
  const attDir = path.join(profDir, 'attachments');
  fs.mkdirSync(attDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'updater'), { recursive: true });

  fs.writeFileSync(
    path.join(dataDir, 'application-settings.json'),
    JSON.stringify(
      {
        version: 1,
        default_profile_id: profId,
        profiles: [
          { id: profId, name: 'Personal E2E', created_at: Date.now(), updated_at: Date.now() },
        ],
      },
      null,
      2
    ),
    'utf8'
  );

  const dbPath = path.join(profDir, 'archive.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec(`
      CREATE TABLE conversations (
        id TEXT PRIMARY KEY,
        external_id TEXT,
        import_hash TEXT,
        title TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'chatgpt',
        is_external INTEGER NOT NULL DEFAULT 1,
        cloned_from_id TEXT,
        model_slug TEXT,
        project_id TEXT,
        folder_id TEXT,
        is_favorite INTEGER NOT NULL DEFAULT 0,
        is_archived INTEGER NOT NULL DEFAULT 0,
        is_trashed INTEGER NOT NULL DEFAULT 0,
        trashed_at INTEGER,
        current_node TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        imported_at INTEGER NOT NULL DEFAULT 0,
        raw_json TEXT,
        merged_into_id TEXT,
        is_true_merged INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        external_message_id TEXT,
        parent_external_id TEXT,
        branch_index INTEGER NOT NULL DEFAULT 0,
        is_active_branch INTEGER NOT NULL DEFAULT 1,
        role TEXT NOT NULL,
        author_name TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        content_type TEXT NOT NULL DEFAULT 'text',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        sequence_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER,
        updated_at INTEGER,
        is_edited INTEGER NOT NULL DEFAULT 0,
        original_conversation_id TEXT
      );
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    const now = Date.now();
    db.prepare(
      `INSERT INTO conversations (id, import_hash, title, source, is_external, message_count, created_at, updated_at, imported_at)
       VALUES (?, ?, ?, 'chatgpt', 1, 1, ?, ?, ?)`
    ).run('conv-e2e-1', 'hash-e2e-1', 'E2E Preserved Conversation', now, now, now);
    db.prepare(
      `INSERT INTO messages (id, conversation_id, role, author_name, content, sequence_order, created_at)
       VALUES (?, ?, 'user', 'User', ?, 0, ?)`
    ).run('msg-e2e-1', 'conv-e2e-1', 'Real archive message content preserved across update', now);
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('ai_ollama_url', 'http://localhost:11434');
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('ai_openai_api_key', 'sk-e2e-secret-key-987654');
  } finally {
    db.close();
  }

  fs.writeFileSync(path.join(attDir, 'kept-image.png'), Buffer.from([137, 80, 78, 71]));
  return { profId, dbPath, attPath: path.join(attDir, 'kept-image.png') };
}

test('Node.js runtime launch strategy handles <22.6 rejection, 22.6-22.17/23.0-23.5 strip-types flag, and 22.18+/23.6+/24+ unflagged execution', () => {
  const unsupportedVersions = ['v20.19.0', '22.5.9', 'v21.7.3'];
  for (const v of unsupportedVersions) {
    const l = launcherStrategy(v);
    const u = updaterStrategy(v);
    assert.equal(l.supported, false);
    assert.equal(u.supported, false);
    assert.match(l.reason, /22\.6\.0/);
    assert.throws(
      () => buildServerLaunchPlan({ appRoot: REPO_ROOT, useTsx: false, versionStr: v }),
      /22\.6\.0/
    );
  }

  const flaggedVersions = ['v22.6.0', 'v22.14.0', 'v22.17.1', 'v23.0.0', 'v23.5.1'];
  for (const v of flaggedVersions) {
    const l = launcherStrategy(v);
    const u = updaterStrategy(v);
    assert.equal(l.supported, true);
    assert.equal(l.stripTypesFlag, '--experimental-strip-types');
    assert.deepEqual(u, l);
    const plan = buildServerLaunchPlan({ appRoot: REPO_ROOT, useTsx: false, versionStr: v });
    assert.deepEqual(plan.args, ['--experimental-strip-types', 'server.ts']);
    assert.equal(plan.mode, 'node-strip-types');
  }

  const unflaggedVersions = ['v22.18.0', 'v22.23.5', 'v23.6.0', 'v24.0.0'];
  for (const v of unflaggedVersions) {
    const l = launcherStrategy(v);
    const u = updaterStrategy(v);
    assert.equal(l.supported, true);
    assert.equal(l.supportsUnflaggedTs, true);
    assert.equal(l.stripTypesFlag, null);
    assert.deepEqual(u, l);
    const plan = buildServerLaunchPlan({ appRoot: REPO_ROOT, useTsx: false, versionStr: v });
    assert.deepEqual(plan.args, ['server.ts']);
    assert.equal(plan.mode, 'node-native-ts');
  }
});

test('[Linux/Local] Full non-stub Updater E2E (skipBuild: false) rebuilds real Vite dist/, restarts real server.ts, masks keys, and preserves data', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-real-e2e-'));
  const appRoot = path.join(root, 'app');
  const dataDir = path.join(root, 'data');
  const updaterDir = path.join(dataDir, 'updater');
  const stagedDir = path.join(root, 'staged-zip-without-dist');
  const port = await getFreePort();

  copyRealAppForIsolation(appRoot, { version: '1.0.0', includeDist: true });
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(appRoot, 'node_modules'));
  fs.writeFileSync(path.join(appRoot, '.env'), `MY_GPT_ARCHIVE_DATA_DIR=${dataDir}\nUSER_TOKEN_KEEP=true\n`, 'utf8');

  const { dbPath, attPath } = seedRealProfileData(dataDir);

  copyRealAppForIsolation(stagedDir, { version: '1.0.1', includeDist: false });
  // Confirm staged ZIP does NOT pre-contain dist/
  assert.equal(fs.existsSync(path.join(stagedDir, 'dist')), false);

  const runnerCopy = path.join(updaterDir, 'runner', 'updater.mjs');
  fs.mkdirSync(path.dirname(runnerCopy), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'updater.mjs'), runnerCopy);

  const tsxCli = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const oldChild = spawn(process.execPath, [tsxCli, 'server.ts'], {
    cwd: appRoot,
    env: {
      ...process.env,
      PORT: String(port),
      MY_GPT_ARCHIVE_DATA_DIR: dataDir,
      NODE_ENV: 'production',
    },
    stdio: 'ignore',
  });

  try {
    const initialHealth = await waitForHealth(port, '1.0.0');
    assert.equal(initialHealth.ok, true);

    const jobPath = path.join(updaterDir, 'job-real-e2e.json');
    const statusPath = path.join(updaterDir, 'status.json');
    const activeMarkerPath = path.join(updaterDir, 'active-update.json');
    const installedStatePath = path.join(updaterDir, 'installed-state.json');

    fs.writeFileSync(
      jobPath,
      JSON.stringify({
        jobId: 'job-real-e2e',
        appRoot,
        dataDir,
        updaterDir,
        extractedDir: stagedDir,
        backupAppDir: path.join(updaterDir, 'backups', 'app-v1.0.0'),
        backupDataDir: path.join(dataDir, 'backups', 'pre-update-v1.0.0'),
        statusPath,
        activeMarkerPath,
        installedStatePath,
        logPath: path.join(updaterDir, 'updater.log'),
        oldPid: oldChild.pid,
        port,
        previousVersion: '1.0.0',
        targetVersion: '1.0.1',
        previousCommitSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        targetCommitSha: 'cccccccccccccccccccccccccccccccccccccccc',
        useTsx: false,
        skipBuild: false,
      }),
      'utf8'
    );

    execFileSync(process.execPath, [runnerCopy, '--job', jobPath], {
      encoding: 'utf8',
      timeout: 120000,
    });

    const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    assert.equal(status.state, 'completed');
    assert.equal(status.installed_version, '1.0.1');
    assert.equal(fs.existsSync(path.join(appRoot, 'dist', 'index.html')), true);
    assert.equal(fs.existsSync(path.join(appRoot, 'node_modules', 'tailwindcss', 'package.json')), true);
    assert.equal(fs.existsSync(path.join(appRoot, 'node_modules', 'vite', 'bin', 'vite.js')), true);

    const newHealth = await waitForHealth(port, '1.0.1');
    assert.equal(newHealth.ok, true);
    assert.equal(newHealth.version, '1.0.1');

    // Verify built frontend HTML + bundled assets + live backend APIs on the real restarted server
    const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(htmlRes.status, 200);
    const htmlBody = await htmlRes.text();
    assert.match(htmlBody, /<title>My GPT Archive/i);
    assert.match(htmlBody, /\/assets\/.*\.js/);

    const statsRes = await fetch(`http://127.0.0.1:${port}/api/stats`);
    assert.equal(statsRes.status, 200);
    const stats = await statsRes.json();
    assert.equal(stats.total_conversations, 1);

    const convRes = await fetch(`http://127.0.0.1:${port}/api/conversations`);
    assert.equal(convRes.status, 200);
    const convs = await convRes.json();
    assert.equal(convs.items[0].title, 'E2E Preserved Conversation');

    const settingsRes = await fetch(`http://127.0.0.1:${port}/api/settings`);
    assert.equal(settingsRes.status, 200);
    const settings = await settingsRes.json();
    assert.equal(settings.ai_openai_api_key, undefined);
    assert.equal(settings.ai_openai_api_key_configured, '1');
    assert.equal(settings.ai_ollama_url, 'http://localhost:11434');

    // DB, attachments, and .env intact
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const msg = db.prepare('SELECT content FROM messages WHERE id = ?').get('msg-e2e-1');
      assert.equal(msg.content, 'Real archive message content preserved across update');
    } finally {
      db.close();
    }
    assert.equal(fs.existsSync(attPath), true);
    assert.match(fs.readFileSync(path.join(appRoot, '.env'), 'utf8'), /USER_TOKEN_KEEP=true/);
  } finally {
    killPidBestEffort(oldChild.pid);
    await stopServerByHealth(port);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('[Linux/Local] Updater rolls back dist/, src/, and restarts working previous server.ts when Vite build fails', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-build-rollback-'));
  const appRoot = path.join(root, 'app');
  const dataDir = path.join(root, 'data');
  const updaterDir = path.join(dataDir, 'updater');
  const brokenStage = path.join(root, 'staged-broken-vite');
  const port = await getFreePort();

  copyRealAppForIsolation(appRoot, { version: '1.0.0', includeDist: true });
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(appRoot, 'node_modules'));
  // Ensure clean pre-existing dist/index.html exists for rollback verification
  if (!fs.existsSync(path.join(appRoot, 'dist', 'index.html'))) {
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'], {
      cwd: appRoot,
      timeout: 120000,
    });
  }
  const origDistHtml = fs.readFileSync(path.join(appRoot, 'dist', 'index.html'), 'utf8');

  seedRealProfileData(dataDir);

  copyRealAppForIsolation(brokenStage, { version: '1.0.2', includeDist: false });
  fs.writeFileSync(path.join(brokenStage, 'src', 'App.tsx'), 'export default function Broken( { // invalid syntax\n', 'utf8');

  const runnerCopy = path.join(updaterDir, 'runner', 'updater.mjs');
  fs.mkdirSync(path.dirname(runnerCopy), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'updater.mjs'), runnerCopy);

  const tsxCli = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const oldChild = spawn(process.execPath, [tsxCli, 'server.ts'], {
    cwd: appRoot,
    env: {
      ...process.env,
      PORT: String(port),
      MY_GPT_ARCHIVE_DATA_DIR: dataDir,
      NODE_ENV: 'production',
    },
    stdio: 'ignore',
  });

  try {
    await waitForHealth(port, '1.0.0');

    const jobPath = path.join(updaterDir, 'job-build-fail.json');
    const statusPath = path.join(updaterDir, 'status.json');
    const activeMarkerPath = path.join(updaterDir, 'active-update.json');
    const installedStatePath = path.join(updaterDir, 'installed-state.json');

    fs.writeFileSync(
      jobPath,
      JSON.stringify({
        jobId: 'job-build-fail',
        appRoot,
        dataDir,
        updaterDir,
        extractedDir: brokenStage,
        backupAppDir: path.join(updaterDir, 'backups', 'app-v1.0.0'),
        backupDataDir: path.join(dataDir, 'backups', 'pre-update-v1.0.0'),
        statusPath,
        activeMarkerPath,
        installedStatePath,
        logPath: path.join(updaterDir, 'updater.log'),
        oldPid: oldChild.pid,
        port,
        previousVersion: '1.0.0',
        targetVersion: '1.0.2',
        useTsx: false,
        skipBuild: false,
      }),
      'utf8'
    );

    execFileSync(process.execPath, [runnerCopy, '--job', jobPath], {
      encoding: 'utf8',
      timeout: 120000,
    });

    const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    assert.equal(status.state, 'rolled_back');
    assert.equal(status.recovered, true);
    assert.equal(status.installed_version, '1.0.0');
    assert.equal(fs.existsSync(activeMarkerPath), false);

    // dist/ and version.json were restored cleanly
    assert.equal(fs.readFileSync(path.join(appRoot, 'dist', 'index.html'), 'utf8'), origDistHtml);
    assert.equal(JSON.parse(fs.readFileSync(path.join(appRoot, 'version.json'), 'utf8')).version, '1.0.0');

    // Rolled-back server.ts serves working v1.0.0 and UI again
    const rolledBackHealth = await waitForHealth(port, '1.0.0');
    assert.equal(rolledBackHealth.ok, true);
    const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(htmlRes.status, 200);
  } finally {
    killPidBestEffort(oldChild.pid);
    await stopServerByHealth(port);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('[Linux/Local] Dependency install during update uses --include=dev and preserves devDependencies even under NODE_ENV=production', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-devdeps-'));
  const appRoot = path.join(root, 'app');
  const dataDir = path.join(root, 'data');
  const updaterDir = path.join(dataDir, 'updater');
  const stagedDir = path.join(root, 'staged');
  const localPkgs = path.join(root, 'local-pkgs');
  const port = await getFreePort();

  // Create real local file packages (completely offline, never mutates repo node_modules)
  const runtimePkgDir = path.join(localPkgs, 'local-runtime');
  const runtimePkg2Dir = path.join(localPkgs, 'local-runtime-two');
  const devToolDir = path.join(localPkgs, 'local-dev-tool');
  for (const [dir, name] of [
    [runtimePkgDir, 'local-runtime'],
    [runtimePkg2Dir, 'local-runtime-two'],
    [devToolDir, 'local-dev-tool'],
  ]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0' }), 'utf8');
    fs.writeFileSync(path.join(dir, 'index.js'), 'export default 1;\n', 'utf8');
  }

  fs.mkdirSync(path.join(appRoot, 'dist'), { recursive: true });
  fs.mkdirSync(updaterDir, { recursive: true });
  fs.writeFileSync(path.join(appRoot, 'dist', 'index.html'), '<html><body>v1</body></html>\n', 'utf8');
  fs.writeFileSync(
    path.join(appRoot, 'version.json'),
    JSON.stringify({ version: '1.0.0', schema_version: 2 }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(appRoot, 'package.json'),
    JSON.stringify({
      name: 'isolated-devdeps-test',
      version: '1.0.0',
      type: 'module',
      scripts: { build: 'node -e "fs.writeFileSync(\'dist/index.html\', \'<html>built</html>\')"' },
      dependencies: { 'local-runtime': `file:${runtimePkgDir}` },
      devDependencies: { 'local-dev-tool': `file:${devToolDir}` },
    }),
    'utf8'
  );

  execFileSync('npm', ['install', '--include=dev', '--no-audit', '--no-fund'], {
    cwd: appRoot,
    encoding: 'utf8',
    timeout: 60000,
  });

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
`;
  fs.writeFileSync(path.join(appRoot, 'server.ts'), serverCode, 'utf8');

  // Staged update adds a dependency without dist/ -> triggers real npm install --include=dev
  fs.mkdirSync(stagedDir, { recursive: true });
  fs.writeFileSync(path.join(stagedDir, 'server.ts'), serverCode, 'utf8');
  fs.writeFileSync(path.join(stagedDir, 'index.html'), '<html></html>', 'utf8');
  fs.writeFileSync(
    path.join(stagedDir, 'vite.config.js'),
    'export default {};\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(stagedDir, 'version.json'),
    JSON.stringify({ version: '1.0.1', schema_version: 2 }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(stagedDir, 'package.json'),
    JSON.stringify({
      name: 'isolated-devdeps-test',
      version: '1.0.1',
      type: 'module',
      scripts: {
        build:
          'node -e "const fs=require(\'node:fs\'); if(!fs.existsSync(\'node_modules/local-dev-tool/package.json\')) process.exit(2); fs.mkdirSync(\'dist\',{recursive:true}); fs.writeFileSync(\'dist/index.html\',\'<html>v1.0.1</html>\');"',
      },
      dependencies: {
        'local-runtime': `file:${runtimePkgDir}`,
        'local-runtime-two': `file:${runtimePkg2Dir}`,
      },
      devDependencies: { 'local-dev-tool': `file:${devToolDir}` },
    }),
    'utf8'
  );

  const runnerCopy = path.join(updaterDir, 'runner', 'updater.mjs');
  fs.mkdirSync(path.dirname(runnerCopy), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'updater.mjs'), runnerCopy);

  const oldChild = spawn(process.execPath, ['server.ts'], {
    cwd: appRoot,
    env: { ...process.env, PORT: String(port) },
    stdio: 'ignore',
  });

  try {
    await waitForHealth(port, '1.0.0');

    const jobPath = path.join(updaterDir, 'job-devdeps.json');
    const statusPath = path.join(updaterDir, 'status.json');
    fs.writeFileSync(
      jobPath,
      JSON.stringify({
        jobId: 'job-devdeps',
        appRoot,
        dataDir,
        updaterDir,
        extractedDir: stagedDir,
        backupAppDir: path.join(updaterDir, 'backups', 'app-v1.0.0'),
        backupDataDir: path.join(dataDir, 'backups', 'pre-update-v1.0.0'),
        statusPath,
        activeMarkerPath: path.join(updaterDir, 'active-update.json'),
        installedStatePath: path.join(updaterDir, 'installed-state.json'),
        logPath: path.join(updaterDir, 'updater.log'),
        oldPid: oldChild.pid,
        port,
        previousVersion: '1.0.0',
        targetVersion: '1.0.1',
        useTsx: false,
        skipBuild: false,
        appManagedEntries: ['version.json', 'package.json', 'server.ts', 'index.html', 'vite.config.js', 'dist'],
      }),
      'utf8'
    );

    execFileSync(process.execPath, [runnerCopy, '--job', jobPath], {
      cwd: appRoot,
      env: { ...process.env, NODE_ENV: 'production' },
      encoding: 'utf8',
      timeout: 60000,
    });

    const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    assert.equal(status.state, 'completed');
    assert.equal(fs.existsSync(path.join(appRoot, 'node_modules', 'local-dev-tool', 'package.json')), true);
    assert.equal(fs.existsSync(path.join(appRoot, 'node_modules', 'local-runtime-two', 'package.json')), true);
    assert.match(fs.readFileSync(path.join(appRoot, 'dist', 'index.html'), 'utf8'), /v1\.0\.1/);
  } finally {
    killPidBestEffort(oldChild.pid);
    await stopServerByHealth(port);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
