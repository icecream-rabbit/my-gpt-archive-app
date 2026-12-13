import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import { checkForGitHubUpdates, writeInstalledState } from '../server/githubUpdater.ts';
import { downloadAndVerifyUpdatePackage } from '../server/updaterManager.ts';

function startMockGitHubServer(state) {
  const seenAuthHeaders = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const auth = req.headers.authorization || null;
    seenAuthHeaders.push({ path: url.pathname, auth });

    if (state.mode === 'auth_failed') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Bad credentials' }));
      return;
    }
    if (state.mode === 'repo_unavailable') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Not Found' }));
      return;
    }

    if (url.pathname === '/repos/icecream-rabbit/my-gpt-archive') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ private: true, default_branch: 'main', permissions: { pull: true } }));
      return;
    }

    if (url.pathname === '/repos/icecream-rabbit/my-gpt-archive/contents/version.json') {
      const payload = JSON.stringify({
        version: state.remoteVersion,
        schema_version: 2,
        release_date: '2026-12-03',
        channel: 'main',
        notes: state.notes || 'Release notes',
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
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          sha: state.remoteSha,
          commit: {
            message: state.commitMessage || 'Latest main commit',
            author: { date: '2026-12-03T12:00:00Z' },
          },
        })
      );
      return;
    }

    if (url.pathname === '/repos/icecream-rabbit/my-gpt-archive/releases/latest') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'No release' }));
      return;
    }

    if (url.pathname.startsWith('/repos/icecream-rabbit/my-gpt-archive/zipball/')) {
      state.lastZipballPath = url.pathname;
      if (state.redirectToOrigin) {
        res.writeHead(302, { Location: `${state.redirectToOrigin}/signed-download/archive.zip` });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/zip' });
      res.end(state.zipBuffer || Buffer.from('not-a-zip'));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        seenAuthHeaders,
        baseUrl: `http://127.0.0.1:${addr.port}`,
      });
    });
  });
}

function makeSandboxApp(version = '1.0.0') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-gh-'));
  const appRoot = path.join(root, 'app');
  const updaterDir = path.join(root, 'data', 'updater');
  fs.mkdirSync(appRoot, { recursive: true });
  fs.mkdirSync(updaterDir, { recursive: true });
  fs.writeFileSync(
    path.join(appRoot, 'version.json'),
    JSON.stringify({ version, schema_version: 2, channel: 'main' }),
    'utf8'
  );
  fs.writeFileSync(path.join(appRoot, 'package.json'), JSON.stringify({ name: 'test', version }), 'utf8');
  return { root, appRoot, updaterDir };
}

test('[Mock GitHub] Covers all 6 update check scenarios (same, new ver, same ver + new SHA, invalid ver, repo unavailable, auth failed, offline)', async () => {
  const sandbox = makeSandboxApp('1.0.0');
  const mockState = {
    mode: 'ok',
    remoteVersion: '1.0.0',
    remoteSha: '1111111111111111111111111111111111111111',
  };
  const mock = await startMockGitHubServer(mockState);
  const prevApiUrl = process.env.GITHUB_API_BASE_URL;
  const prevToken = process.env.GITHUB_UPDATE_TOKEN;

  try {
    process.env.GITHUB_API_BASE_URL = mock.baseUrl;
    process.env.GITHUB_UPDATE_TOKEN = 'github_pat_mock_test_token_1234567890';

    writeInstalledState(
      {
        version: '1.0.0',
        commit_sha: '1111111111111111111111111111111111111111',
        branch: 'main',
        repo: 'icecream-rabbit/my-gpt-archive',
        updated_at: Date.now(),
        source: 'initial_baseline',
      },
      sandbox.updaterDir
    );

    // Scenario 1: Same version + same commit SHA -> Up to date
    const s1 = await checkForGitHubUpdates({ appRoot: sandbox.appRoot, updaterDir: sandbox.updaterDir });
    assert.equal(s1.ok, true);
    assert.equal(s1.update_available, false);
    assert.equal(s1.update_reason, 'up_to_date');

    // Scenario 2: New version + new commit SHA -> Update available (new_version)
    mockState.remoteVersion = '1.0.1';
    mockState.remoteSha = '2222222222222222222222222222222222222222';
    const s2 = await checkForGitHubUpdates({ appRoot: sandbox.appRoot, updaterDir: sandbox.updaterDir });
    assert.equal(s2.ok, true);
    assert.equal(s2.update_available, true);
    assert.equal(s2.update_reason, 'new_version');

    // Scenario 3: Same version (1.0.0) + different commit SHA -> Update available (new_commit)
    mockState.remoteVersion = '1.0.0';
    mockState.remoteSha = '3333333333333333333333333333333333333333';
    const s3 = await checkForGitHubUpdates({ appRoot: sandbox.appRoot, updaterDir: sandbox.updaterDir });
    assert.equal(s3.ok, true);
    assert.equal(s3.update_available, true);
    assert.equal(s3.update_reason, 'new_commit');
    assert.equal(s3.current_commit_sha, '1111111111111111111111111111111111111111');
    assert.equal(s3.latest_commit_sha, '3333333333333333333333333333333333333333');

    // Scenario 4: Invalid version metadata -> explicit invalid_version error
    mockState.remoteVersion = 'not-a-semver';
    const s4 = await checkForGitHubUpdates({ appRoot: sandbox.appRoot, updaterDir: sandbox.updaterDir });
    assert.equal(s4.ok, false);
    assert.equal(s4.error_code, 'invalid_version');

    // Scenario 5: Repository unavailable -> explicit access_denied error
    mockState.mode = 'repo_unavailable';
    const s5 = await checkForGitHubUpdates({ appRoot: sandbox.appRoot, updaterDir: sandbox.updaterDir });
    assert.equal(s5.ok, false);
    assert.equal(s5.error_code, 'access_denied');

    // Scenario 6: Authentication failed (401) -> explicit auth_failed error (and token redacted)
    mockState.mode = 'auth_failed';
    const s6 = await checkForGitHubUpdates({ appRoot: sandbox.appRoot, updaterDir: sandbox.updaterDir });
    assert.equal(s6.ok, false);
    assert.equal(s6.error_code, 'auth_failed');
    assert.equal(String(s6.error).includes('github_pat_mock'), false);

    // Offline / unreachable endpoint -> explicit offline classification
    process.env.GITHUB_API_BASE_URL = 'http://127.0.0.1:9';
    const s7 = await checkForGitHubUpdates({ appRoot: sandbox.appRoot, updaterDir: sandbox.updaterDir });
    assert.equal(s7.ok, false);
    assert.equal(s7.error_code, 'offline');
  } finally {
    if (prevApiUrl === undefined) delete process.env.GITHUB_API_BASE_URL;
    else process.env.GITHUB_API_BASE_URL = prevApiUrl;
    if (prevToken === undefined) delete process.env.GITHUB_UPDATE_TOKEN;
    else process.env.GITHUB_UPDATE_TOKEN = prevToken;
    mock.server.close();
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
});

test('[Mock GitHub] Cross-origin zipball redirect strips Authorization header and rejects invalid/downgrade ZIPs', async () => {
  const sandbox = makeSandboxApp('1.0.5');
  const cdnAuthSeen = [];
  const zip = new JSZip();
  zip.file('icecream-rabbit-my-gpt-archive-abc/server.ts', 'console.log("ok");\n');
  zip.file(
    'icecream-rabbit-my-gpt-archive-abc/package.json',
    JSON.stringify({ name: 'my-gpt-archive', version: '1.0.6' })
  );
  zip.file(
    'icecream-rabbit-my-gpt-archive-abc/version.json',
    JSON.stringify({ version: '1.0.6', schema_version: 2 })
  );
  // Ensure protected paths inside archive are ignored safely
  zip.file('icecream-rabbit-my-gpt-archive-abc/data/archive.sqlite', 'evil-overwrite');
  zip.file('icecream-rabbit-my-gpt-archive-abc/.env', 'SECRET=bad');
  const validZip = await zip.generateAsync({ type: 'nodebuffer' });

  const cdnServer = http.createServer((req, res) => {
    cdnAuthSeen.push(req.headers.authorization || null);
    res.writeHead(200, { 'Content-Type': 'application/zip' });
    res.end(validZip);
  });

  await new Promise((resolve) => cdnServer.listen(0, '127.0.0.1', resolve));
  const cdnPort = cdnServer.address().port;

  const mockState = {
    mode: 'ok',
    remoteVersion: '1.0.6',
    remoteSha: '4444444444444444444444444444444444444444',
    redirectToOrigin: `http://127.0.0.1:${cdnPort}`,
  };
  const mock = await startMockGitHubServer(mockState);
  const prevApiUrl = process.env.GITHUB_API_BASE_URL;
  const prevToken = process.env.GITHUB_UPDATE_TOKEN;

  try {
    process.env.GITHUB_API_BASE_URL = mock.baseUrl;
    process.env.GITHUB_UPDATE_TOKEN = 'github_pat_secret_1234567890';

    const pinnedCommit = '4444444444444444444444444444444444444444';
    const prepared = await downloadAndVerifyUpdatePackage({
      appRoot: sandbox.appRoot,
      updaterDir: sandbox.updaterDir,
      targetCommitSha: pinnedCommit,
    });
    assert.equal(prepared.targetVersion, '1.0.6');
    assert.equal(
      mockState.lastZipballPath,
      `/repos/icecream-rabbit/my-gpt-archive/zipball/${pinnedCommit}`,
      'The downloaded ZIP must be pinned to the exact commit verified by the update check.'
    );
    assert.deepEqual(cdnAuthSeen, [null], 'Cross-origin redirect must NOT leak GitHub Bearer token');
    assert.equal(fs.existsSync(path.join(prepared.extractedDir, 'data', 'archive.sqlite')), false);
    assert.equal(fs.existsSync(path.join(prepared.extractedDir, '.env')), false);

    // Corrupted/invalid ZIP rejection
    mockState.redirectToOrigin = null;
    mockState.zipBuffer = Buffer.from('corrupted-not-a-zip-archive-bytes-'.repeat(10));
    await assert.rejects(
      downloadAndVerifyUpdatePackage({ appRoot: sandbox.appRoot, updaterDir: sandbox.updaterDir }),
      /not a valid ZIP archive/
    );
  } finally {
    if (prevApiUrl === undefined) delete process.env.GITHUB_API_BASE_URL;
    else process.env.GITHUB_API_BASE_URL = prevApiUrl;
    if (prevToken === undefined) delete process.env.GITHUB_UPDATE_TOKEN;
    else process.env.GITHUB_UPDATE_TOKEN = prevToken;
    cdnServer.close();
    mock.server.close();
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
});

test('[Mock GitHub] Non-Git first install leaves current_commit_sha null while tracking future main commits via observed baseline', async () => {
  const sandbox = makeSandboxApp('1.0.0');
  const mockState = {
    mode: 'ok',
    remoteVersion: '1.0.0',
    remoteSha: 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111',
  };
  const mock = await startMockGitHubServer(mockState);
  const prevApiUrl = process.env.GITHUB_API_BASE_URL;
  const prevToken = process.env.GITHUB_UPDATE_TOKEN;

  try {
    process.env.GITHUB_API_BASE_URL = mock.baseUrl;
    process.env.GITHUB_UPDATE_TOKEN = 'github_pat_mock_baseline_1234567890';

    // 1. First check with NO installed-state.json must NOT fabricate commit_sha
    const first = await checkForGitHubUpdates({ appRoot: sandbox.appRoot, updaterDir: sandbox.updaterDir });
    assert.equal(first.ok, true);
    assert.equal(first.current_commit_sha, null);
    assert.equal(first.latest_commit_sha, 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111');
    assert.equal(first.baseline_unverified, true);
    assert.equal(first.update_available, false);
    assert.equal(fs.existsSync(path.join(sandbox.updaterDir, 'installed-state.json')), false);
    assert.equal(fs.existsSync(path.join(sandbox.updaterDir, 'observed-remote-baseline.json')), true);

    // 2. Second check against the same SHA remains up_to_date with current_commit_sha still null
    const second = await checkForGitHubUpdates({ appRoot: sandbox.appRoot, updaterDir: sandbox.updaterDir });
    assert.equal(second.ok, true);
    assert.equal(second.current_commit_sha, null);
    assert.equal(second.observed_remote_commit_sha, 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111');
    assert.equal(second.update_available, false);

    // 3. New commit pushed to main (same version) triggers update_available: true ('new_commit')
    mockState.remoteSha = 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222';
    const third = await checkForGitHubUpdates({ appRoot: sandbox.appRoot, updaterDir: sandbox.updaterDir });
    assert.equal(third.ok, true);
    assert.equal(third.current_commit_sha, null);
    assert.equal(third.latest_commit_sha, 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222');
    assert.equal(third.update_available, true);
    assert.equal(third.update_reason, 'new_commit');
  } finally {
    if (prevApiUrl === undefined) delete process.env.GITHUB_API_BASE_URL;
    else process.env.GITHUB_API_BASE_URL = prevApiUrl;
    if (prevToken === undefined) delete process.env.GITHUB_UPDATE_TOKEN;
    else process.env.GITHUB_UPDATE_TOKEN = prevToken;
    mock.server.close();
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
});

