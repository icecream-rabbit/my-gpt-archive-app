import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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
      // retry until timeout
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Server on port ${port} did not respond to /api/health within ${timeoutMs}ms.`);
}

test('[Linux/Local] All core server TypeScript modules import cleanly', async () => {
  const modules = [
    '../server/appPaths.ts',
    '../server/fsRetry.ts',
    '../server/credentials.ts',
    '../server/githubUpdater.ts',
    '../server/updaterManager.ts',
    '../server/updateRecovery.ts',
    '../server/aiProvider.ts',
    '../server/knowledge.ts',
    '../server/profiles.ts',
    '../server/db.ts',
    '../server/migrations.ts',
    '../server/routes.ts',
  ];

  for (const modPath of modules) {
    const imported = await import(modPath);
    assert.ok(imported, `Expected ${modPath} to export module symbols`);
  }
});

test('[Linux/Local] Launching server.ts from an unrelated CWD uses APP_ROOT_DIR and does not create ./data in CWD', async () => {
  const unrelatedCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-cwd-'));
  const sandboxDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-data-'));
  const port = await getFreePort();
  const tsxCli = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const serverEntry = path.join(REPO_ROOT, 'server.ts');

  const child = spawn(process.execPath, [tsxCli, serverEntry], {
    cwd: unrelatedCwd,
    env: {
      ...process.env,
      PORT: String(port),
      MY_GPT_ARCHIVE_DATA_DIR: sandboxDataDir,
      NODE_ENV: 'production',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d.toString();
  });

  try {
    const health = await waitForHealth(port);
    assert.equal(health.ok, true);
    assert.equal(health.app, 'My GPT Archive');

    const storageRes = await fetch(`http://127.0.0.1:${port}/api/storage-info`);
    assert.equal(storageRes.status, 200);
    const storage = await storageRes.json();
    assert.equal(storage.data_root_dir, path.resolve(sandboxDataDir));
    assert.equal(storage.data_root_source, 'env_override');

    const updRes = await fetch(`http://127.0.0.1:${port}/api/updates/status`);
    assert.equal(updRes.status, 200);
    const upd = await updRes.json();
    assert.equal(upd.data_root_dir, path.resolve(sandboxDataDir));

    // Unrelated CWD must remain completely untouched (no accidental CWD/data DB)
    assert.equal(
      fs.existsSync(path.join(unrelatedCwd, 'data')),
      false,
      'Must NOT create a data/ directory in an unrelated working directory'
    );
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      child.once('exit', resolve);
      setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 3000);
    });
    fs.rmSync(unrelatedCwd, { recursive: true, force: true });
    fs.rmSync(sandboxDataDir, { recursive: true, force: true });
  }
  assert.equal(stderr.includes('Cannot find module'), false, `Unexpected module error: ${stderr}`);
});
