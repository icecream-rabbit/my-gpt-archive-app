import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const updaterManager = fs.readFileSync(new URL('../server/updaterManager.ts', import.meta.url), 'utf8');
const updaterRunner = fs.readFileSync(new URL('../scripts/updater.mjs', import.meta.url), 'utf8');

test('Windows self-updater child processes are configured to hide console windows', () => {
  // The manager launches the detached updater; the runner launches the replacement
  // server and may invoke npm, Vite, or migration subprocesses.
  assert.equal((updaterManager.match(/\bspawn\s*\(/g) || []).length, 1);
  assert.equal((updaterManager.match(/windowsHide:\s*true/g) || []).length, 1);

  assert.equal((updaterRunner.match(/\bspawn\s*\(/g) || []).length, 1);
  assert.equal((updaterRunner.match(/\bexecFileSync\s*\(/g) || []).length, 5);
  assert.equal((updaterRunner.match(/windowsHide:\s*true/g) || []).length, 6);
});
