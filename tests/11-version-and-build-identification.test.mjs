import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createViteBuildMetadata,
  resolveCurrentBuildMetadata,
  writeDistBuildInfo,
} from '../scripts/buildMetadata.mjs';
import { checkForGitHubUpdates } from '../server/githubUpdater.ts';
import { LATEST_SCHEMA_VERSION } from '../server/migrations.ts';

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

async function waitForHealth(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return await res.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for /api/health on port ${port}`);
}

function startMockGitHub(state) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (state.mode === 'offline_500') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Internal Server Error' }));
      return;
    }
    if (url.pathname === '/repos/icecream-rabbit/my-gpt-archive/contents/version.json') {
      const payload = JSON.stringify({
        version: state.remoteVersion,
        schema_version: LATEST_SCHEMA_VERSION,
        release_date: '2026-12-09',
        channel: 'main',
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          encoding: 'base64',
          content: Buffer.from(payload, 'utf8').toString('base64'),
        })
      );
      return;
    }
    if (url.pathname === '/repos/icecream-rabbit/my-gpt-archive/commits/main') {
      if (state.commitUnavailable) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Commits unavailable' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          sha: state.remoteSha,
          commit: { message: 'Main commit', author: { date: '2026-12-09T12:00:00Z' } },
        })
      );
      return;
    }
    if (url.pathname === '/repos/icecream-rabbit/my-gpt-archive/releases/latest') {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('Authoritative SemVer and schema version are synchronized across package.json, version.json, server health, and updates status', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'version.json'), 'utf8'));

  assert.notEqual(manifest.version, '1.0.0', 'Release version must not remain stuck at v1.0.0');
  assert.equal(pkg.version, manifest.version, 'package.json and version.json must match');
  assert.equal(manifest.schema_version, LATEST_SCHEMA_VERSION);

  const sandboxDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-ver-api-'));
  const port = await getFreePort();
  const tsxCli = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

  const child = spawn(process.execPath, [tsxCli, path.join(REPO_ROOT, 'server.ts')], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      MY_GPT_ARCHIVE_DATA_DIR: sandboxDataDir,
      NODE_ENV: 'production',
    },
    stdio: 'ignore',
  });

  try {
    const health = await waitForHealth(port);
    assert.equal(health.ok, true);
    assert.equal(health.version, manifest.version);
    assert.equal(health.schema_version, LATEST_SCHEMA_VERSION);
    assert.ok(health.build_id && typeof health.build_id === 'string');
    assert.ok(health.build_date && typeof health.build_date === 'string');

    const statusRes = await fetch(`http://127.0.0.1:${port}/api/updates/status`);
    assert.equal(statusRes.status, 200);
    const status = await statusRes.json();
    assert.equal(status.current_version, manifest.version);
    assert.equal(status.package_version, pkg.version);
    assert.equal(status.version_consistent, true);
    assert.equal(status.build_id, health.build_id);
    assert.equal(status.build_date, health.build_date);
    assert.equal(status.verification_status, health.verification_status);
    assert.equal(status.schema_version, LATEST_SCHEMA_VERSION);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      child.once('exit', resolve);
      setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 3000);
    });
    fs.rmSync(sandboxDataDir, { recursive: true, force: true });
  }
});

test('Real Git repo resolves branch/SHA/dirty state, updates build_id on source/commit edits, and never falsely marks dirty trees as outdated', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-git-meta-'));
  const appRoot = path.join(root, 'app');
  const dataDir = path.join(root, 'data');
  const updaterDir = path.join(dataDir, 'updater');
  fs.mkdirSync(path.join(appRoot, 'server'), { recursive: true });
  fs.mkdirSync(path.join(appRoot, 'src'), { recursive: true });
  fs.mkdirSync(updaterDir, { recursive: true });

  // Seed existing user SQLite archive inside dataDir to ensure preservation
  const profDir = path.join(dataDir, 'profiles', 'prof-1');
  fs.mkdirSync(path.join(profDir, 'attachments'), { recursive: true });
  const dbPath = path.join(profDir, 'archive.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT);');
    db.prepare('INSERT INTO conversations (id, title) VALUES (?, ?)').run('c1', 'Keep Me Intact');
  } finally {
    db.close();
  }

  fs.writeFileSync(
    path.join(appRoot, 'version.json'),
    JSON.stringify({ version: '1.1.0', schema_version: 5, channel: 'main' }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(appRoot, 'package.json'),
    JSON.stringify({ name: 'my-gpt-archive', version: '1.1.0' }),
    'utf8'
  );
  fs.writeFileSync(path.join(appRoot, '.gitignore'), 'dist\nnode_modules\n', 'utf8');
  fs.writeFileSync(path.join(appRoot, 'server.ts'), 'export const v = 1;\n', 'utf8');
  fs.writeFileSync(path.join(appRoot, 'src', 'main.tsx'), 'export const ui = 1;\n', 'utf8');

  execFileSync('git', ['init', '-b', 'main'], { cwd: appRoot, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: appRoot, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: appRoot, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: appRoot, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: appRoot, stdio: 'ignore' });
  const sha1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: appRoot, encoding: 'utf8' }).trim();

  const mockState = { mode: 'ok', remoteVersion: '1.1.0', remoteSha: sha1, commitUnavailable: false };
  const mock = await startMockGitHub(mockState);
  const prevBase = process.env.GITHUB_API_BASE_URL;
  const prevTok = process.env.GITHUB_UPDATE_TOKEN;

  try {
    process.env.GITHUB_API_BASE_URL = mock.baseUrl;
    process.env.GITHUB_UPDATE_TOKEN = 'github_pat_mock_git_test_123456';

    // 1. Clean Git build matches commit & version without changing across repeated checks
    const metaCleanA = resolveCurrentBuildMetadata({ appRoot, updaterDir });
    const metaCleanB = resolveCurrentBuildMetadata({ appRoot, updaterDir });
    assert.equal(metaCleanA.git_branch, 'main');
    assert.equal(metaCleanA.git_commit_sha, sha1);
    assert.equal(metaCleanA.git_commit_short, sha1.slice(0, 7));
    assert.equal(metaCleanA.is_dirty, false);
    assert.equal(metaCleanA.verification_status, 'verified');
    assert.equal(metaCleanA.build_id, metaCleanB.build_id);
    assert.equal(metaCleanA.build_date, metaCleanB.build_date);

    // 2. Write dist/build-info.json matching clean build
    const viteMeta = createViteBuildMetadata({ appRoot, updaterDir });
    writeDistBuildInfo(path.join(appRoot, 'dist'), viteMeta);

    const checkClean = await checkForGitHubUpdates({ appRoot, updaterDir });
    assert.equal(checkClean.ok, true);
    assert.equal(checkClean.status_category, 'up_to_date');
    assert.equal(checkClean.update_available, false);
    assert.equal(checkClean.current_commit_sha, sha1);

    // 3. Make uncommitted local edit (dirty working tree) -> base SHA stays sha1, NOT falsely outdated!
    fs.writeFileSync(path.join(appRoot, 'src', 'main.tsx'), 'export const ui = 2; // local edit\n', 'utf8');
    const metaDirty = resolveCurrentBuildMetadata({ appRoot, updaterDir });
    assert.equal(metaDirty.git_commit_sha, sha1);
    assert.equal(metaDirty.is_dirty, true);
    assert.equal(metaDirty.verification_status, 'modified_local');
    assert.notEqual(metaDirty.build_id, metaCleanA.build_id);
    assert.match(metaDirty.build_id, /-dirty$/);

    const checkDirty = await checkForGitHubUpdates({ appRoot, updaterDir });
    assert.equal(checkDirty.ok, true);
    assert.equal(checkDirty.is_dirty, true);
    assert.equal(checkDirty.verification_status, 'modified_local');
    assert.equal(checkDirty.status_category, 'up_to_date');
    assert.equal(checkDirty.update_available, false, 'Uncommitted local changes must NOT trigger false update alert');

    // 4. Commit change -> new SHA & new clean build_id
    execFileSync('git', ['add', '.'], { cwd: appRoot, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'Second commit'], { cwd: appRoot, stdio: 'ignore' });
    const sha2 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: appRoot, encoding: 'utf8' }).trim();
    assert.notEqual(sha2, sha1);

    const metaCommitted = resolveCurrentBuildMetadata({ appRoot, updaterDir });
    assert.equal(metaCommitted.git_commit_sha, sha2);
    assert.equal(metaCommitted.is_dirty, false);
    assert.equal(metaCommitted.verification_status, 'verified');
    assert.equal(metaCommitted.dist_stale, true, 'dist built on sha1 should be flagged dist_stale until rebuilt');
    assert.notEqual(metaCommitted.build_id, metaCleanA.build_id);

    // Rebuilding dist at sha2 clears dist_stale
    const rebuiltViteMeta = createViteBuildMetadata({ appRoot, updaterDir });
    writeDistBuildInfo(path.join(appRoot, 'dist'), rebuiltViteMeta);
    const metaRebuilt = resolveCurrentBuildMetadata({ appRoot, updaterDir });
    assert.equal(metaRebuilt.dist_stale, false);
    assert.equal(metaRebuilt.git_commit_sha, sha2);

    // 5. GitHub main moves ahead of sha2 -> update_available via new_commit
    mockState.remoteSha = '9999999999999999999999999999999999999999';
    const checkBehind = await checkForGitHubUpdates({ appRoot, updaterDir });
    assert.equal(checkBehind.ok, true);
    assert.equal(checkBehind.status_category, 'update_available');
    assert.equal(checkBehind.update_available, true);
    assert.equal(checkBehind.update_reason, 'new_commit');

    // 6. GitHub commit endpoint unavailable -> github_unavailable
    mockState.remoteSha = sha2;
    mockState.commitUnavailable = true;
    const checkGhDown = await checkForGitHubUpdates({ appRoot, updaterDir });
    assert.equal(checkGhDown.ok, false);
    assert.equal(checkGhDown.status_category, 'github_unavailable');

    // Verify existing archive database is untouched
    const dbCheck = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = dbCheck.prepare('SELECT title FROM conversations WHERE id = ?').get('c1');
      assert.equal(row.title, 'Keep Me Intact');
    } finally {
      dbCheck.close();
    }
  } finally {
    if (prevBase === undefined) delete process.env.GITHUB_API_BASE_URL;
    else process.env.GITHUB_API_BASE_URL = prevBase;
    if (prevTok === undefined) delete process.env.GITHUB_UPDATE_TOKEN;
    else process.env.GITHUB_UPDATE_TOKEN = prevTok;
    mock.server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Non-Git ZIP install classifies local_unverified without fabricating commit SHA and updates build_id when files change', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-zip-meta-'));
  const appRoot = path.join(root, 'app');
  const updaterDir = path.join(root, 'data', 'updater');
  fs.mkdirSync(path.join(appRoot, 'src'), { recursive: true });
  fs.mkdirSync(updaterDir, { recursive: true });

  fs.writeFileSync(
    path.join(appRoot, 'version.json'),
    JSON.stringify({ version: '1.1.0', schema_version: 5, channel: 'main' }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(appRoot, 'package.json'),
    JSON.stringify({ name: 'my-gpt-archive', version: '1.1.0' }),
    'utf8'
  );
  fs.writeFileSync(path.join(appRoot, 'src', 'index.ts'), 'export const a = 1;\n', 'utf8');

  const meta1 = resolveCurrentBuildMetadata({ appRoot, updaterDir });
  assert.equal(meta1.git_commit_sha, null);
  assert.equal(meta1.verification_status, 'unverified');
  assert.match(meta1.build_id, /^b-src-[0-9a-f]{8}$/);

  const mockState = {
    mode: 'ok',
    remoteVersion: '1.1.0',
    remoteSha: 'abababababababababababababababababababab',
  };
  const mock = await startMockGitHub(mockState);
  const prevBase = process.env.GITHUB_API_BASE_URL;
  const prevTok = process.env.GITHUB_UPDATE_TOKEN;

  try {
    process.env.GITHUB_API_BASE_URL = mock.baseUrl;
    process.env.GITHUB_UPDATE_TOKEN = 'github_pat_mock_zip_test_123456';

    const checkUnverified = await checkForGitHubUpdates({ appRoot, updaterDir });
    assert.equal(checkUnverified.ok, true);
    assert.equal(checkUnverified.baseline_unverified, true);
    assert.equal(checkUnverified.status_category, 'local_unverified');
    assert.equal(checkUnverified.update_available, false);
    assert.equal(checkUnverified.current_commit_sha, null);

    // Replacing source code in non-Git install immediately changes deterministic build_id
    fs.writeFileSync(path.join(appRoot, 'src', 'index.ts'), 'export const a = 2;\n', 'utf8');
    const meta2 = resolveCurrentBuildMetadata({ appRoot, updaterDir });
    assert.notEqual(meta2.build_id, meta1.build_id);
  } finally {
    if (prevBase === undefined) delete process.env.GITHUB_API_BASE_URL;
    else process.env.GITHUB_API_BASE_URL = prevBase;
    if (prevTok === undefined) delete process.env.GITHUB_UPDATE_TOKEN;
    else process.env.GITHUB_UPDATE_TOKEN = prevTok;
    mock.server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
