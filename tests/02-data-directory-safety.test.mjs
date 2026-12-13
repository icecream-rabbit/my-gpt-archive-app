import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  APP_ROOT_DIR,
  compareSemver,
  parseSemver,
  resolveDataDirectoryStrategy,
} from '../server/appPaths.ts';
import { LATEST_SCHEMA_VERSION, runDatabaseMigrationsSafely } from '../server/migrations.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function createDummyArchiveDb(dataDir) {
  const profileDir = path.join(dataDir, 'profiles', 'prof-1');
  fs.mkdirSync(profileDir, { recursive: true });
  const dbPath = path.join(profileDir, 'archive.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, title TEXT);');
    db.exec('CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, conversation_id TEXT, content TEXT);');
    db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);');
    db.prepare('INSERT INTO conversations (id, title) VALUES (?, ?)').run('c1', 'Saved Chat');
    db.prepare('INSERT INTO messages (id, conversation_id, content) VALUES (?, ?, ?)').run(
      'm1',
      'c1',
      'Important personal archive message'
    );
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(
      'ai_ollama_url',
      'http://localhost:11434'
    );
  } finally {
    db.close();
  }
  fs.writeFileSync(
    path.join(dataDir, 'application-settings.json'),
    JSON.stringify({ version: 1, default_profile_id: 'prof-1', profiles: [{ id: 'prof-1', name: 'Personal' }] }),
    'utf8'
  );
  return dbPath;
}

test('[Linux/Local] APP_ROOT_DIR stays anchored to repository root even when CWD changes', () => {
  const prevCwd = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-chdir-'));
  try {
    process.chdir(tmpDir);
    assert.equal(APP_ROOT_DIR, REPO_ROOT);
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[Linux/Local] .env MY_GPT_ARCHIVE_DATA_DIR loads before USER_DATA_ROOT_DIR evaluates (ESM order)', () => {
  const sandboxApp = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-env-app-'));
  const targetData = path.join(sandboxApp, 'custom-external-data');
  try {
    fs.mkdirSync(path.join(sandboxApp, 'server'), { recursive: true });
    fs.copyFileSync(
      path.join(REPO_ROOT, 'server', 'appPaths.ts'),
      path.join(sandboxApp, 'server', 'appPaths.ts')
    );
    fs.writeFileSync(
      path.join(sandboxApp, '.env'),
      `MY_GPT_ARCHIVE_DATA_DIR=${targetData}\n`,
      'utf8'
    );
    fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(sandboxApp, 'node_modules'));

    const cleanEnv = { ...process.env };
    delete cleanEnv.MY_GPT_ARCHIVE_DATA_DIR;
    const modUrl = pathToFileURL(path.join(sandboxApp, 'server', 'appPaths.ts')).href;
    const output = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { USER_DATA_ROOT_DIR, DATA_DIR_RESOLUTION } from ${JSON.stringify(modUrl)}; console.log(JSON.stringify({ USER_DATA_ROOT_DIR, DATA_DIR_RESOLUTION }));`,
      ],
      {
        cwd: os.tmpdir(),
        env: cleanEnv,
        encoding: 'utf8',
      }
    ).trim();

    const parsed = JSON.parse(output);
    assert.equal(parsed.USER_DATA_ROOT_DIR, path.resolve(targetData));
    assert.equal(parsed.DATA_DIR_RESOLUTION.source, 'env_override');
  } finally {
    fs.rmSync(sandboxApp, { recursive: true, force: true });
  }
});

test('[Windows-Simulated] Fresh Windows install defaults to %LOCALAPPDATA%\\MyGPTArchive and detects existing app/data', () => {
  const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-win-sim-'));
  const appRoot = path.join(sandboxRoot, 'app');
  const localAppData = path.join(sandboxRoot, 'LocalAppData');
  fs.mkdirSync(appRoot, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });

  try {
    // 1. Fresh install on Windows with no existing DB anywhere -> %LOCALAPPDATA%\MyGPTArchive
    const fresh = resolveDataDirectoryStrategy({
      appRootDir: appRoot,
      platform: 'win32',
      env: { LOCALAPPDATA: localAppData },
      homedir: sandboxRoot,
    });
    assert.equal(fresh.dataRootDir, path.join(localAppData, 'MyGPTArchive'));
    assert.equal(fresh.source, 'windows_local_default');
    assert.equal(fresh.environment, 'windows_local');

    // 2. Existing database only inside <appRoot>/data -> preserves existing <appRoot>/data
    createDummyArchiveDb(path.join(appRoot, 'data'));
    const existingLegacy = resolveDataDirectoryStrategy({
      appRootDir: appRoot,
      platform: 'win32',
      env: { LOCALAPPDATA: localAppData },
      homedir: sandboxRoot,
    });
    assert.equal(existingLegacy.dataRootDir, path.join(appRoot, 'data'));
    assert.equal(existingLegacy.source, 'existing_detected');

    // 3. Multiple databases (both <appRoot>/data AND %LOCALAPPDATA%\MyGPTArchive) -> MUST throw explicit conflict error
    createDummyArchiveDb(path.join(localAppData, 'MyGPTArchive'));
    assert.throws(
      () =>
        resolveDataDirectoryStrategy({
          appRootDir: appRoot,
          platform: 'win32',
          env: { LOCALAPPDATA: localAppData },
          homedir: sandboxRoot,
        }),
      (err) => {
        assert.match(err.message, /Multiple existing My GPT Archive data directories/);
        assert.ok(err.message.includes(path.join(appRoot, 'data')));
        assert.ok(err.message.includes(path.join(localAppData, 'MyGPTArchive')));
        return true;
      }
    );

    // 4. Explicit MY_GPT_ARCHIVE_DATA_DIR override resolves ambiguity intentionally
    const explicit = resolveDataDirectoryStrategy({
      appRootDir: appRoot,
      platform: 'win32',
      env: {
        LOCALAPPDATA: localAppData,
        MY_GPT_ARCHIVE_DATA_DIR: path.join(localAppData, 'MyGPTArchive'),
      },
      homedir: sandboxRoot,
    });
    assert.equal(explicit.dataRootDir, path.join(localAppData, 'MyGPTArchive'));
    assert.equal(explicit.source, 'env_override');
  } finally {
    fs.rmSync(sandboxRoot, { recursive: true, force: true });
  }
});

test('[Linux/Local] Strict SemVer rejects invalid strings instead of using alphabetical comparison', () => {
  assert.equal(parseSemver('invalid-version'), null);
  assert.throws(() => compareSemver('invalid-version', '1.0.0'), /Invalid semantic version/);
  assert.ok(compareSemver('1.0.10', '1.0.2') > 0);
  assert.ok(compareSemver('1.0.0-alpha.10', '1.0.0-alpha.2') > 0);
  assert.ok(compareSemver('1.0.0', '1.0.0-rc.1') > 0);
});

test('[Linux/Local] Safe database migration preserves conversations, messages, and Ollama settings', () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-mig-'));
  try {
    const dbPath = createDummyArchiveDb(sandbox);
    const backupDir = path.join(sandbox, 'backups');
    const res = runDatabaseMigrationsSafely({ dbPath, backupDir });
    assert.equal(res.verifiedQuickCheck, true);
    assert.equal(res.currentVersion, LATEST_SCHEMA_VERSION);
    assert.ok(fs.existsSync(res.backupPath));

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const msg = db.prepare('SELECT content FROM messages WHERE id = ?').get('m1');
      assert.equal(msg.content, 'Important personal archive message');
      const ollama = db.prepare('SELECT value FROM settings WHERE key = ?').get('ai_ollama_url');
      assert.equal(ollama.value, 'http://localhost:11434');
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});
