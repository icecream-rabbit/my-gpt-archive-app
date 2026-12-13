import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

const sandboxDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-sec-prof-'));
process.env.MY_GPT_ARCHIVE_DATA_DIR = sandboxDataDir;

const { closeDb, getDb } = await import('../server/db.ts');
const { getProfilePaths, initializeProfilesAndMigrateIfNeeded } = await import('../server/profiles.ts');
const { createApiRouter } = await import('../server/routes.ts');
const { generateProfileBackupZip, restoreProfileFromBackupZip } = await import('../server/exporters.ts');

async function startTestApiServer() {
  initializeProfilesAndMigrateIfNeeded();
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api', createApiRouter());
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return { server, baseUrl };
}

test('Missing/deleted profile returns 404 PROFILE_NOT_FOUND, invalid ID returns 400 INVALID_PROFILE_ID, and profile switching/pagination remain isolated', async (t) => {
  const { server, baseUrl } = await startTestApiServer();
  t.after(() => {
    closeDb();
    server.close();
  });

  const profsRes = await fetch(`${baseUrl}/api/profiles`);
  assert.equal(profsRes.status, 200);
  const profs = await profsRes.json();
  const defaultId = profs.default_profile_id;
  assert.ok(defaultId);

  // Create a second profile & seed conversations in each
  const createRes = await fetch(`${baseUrl}/api/profiles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Secondary Workspace' }),
  });
  assert.equal(createRes.status, 201);
  const { profile: secondProfile } = await createRes.json();

  for (const title of ['Default Chat A', 'Default Chat B', 'Default Chat C']) {
    const r = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': defaultId },
      body: JSON.stringify({ title, messages: [{ role: 'user', content: `Hello ${title}` }] }),
    });
    assert.equal(r.status, 201);
  }

  const secConv = await fetch(`${baseUrl}/api/conversations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': secondProfile.id },
    body: JSON.stringify({ title: 'Secondary Exclusive', messages: [{ role: 'user', content: 'Only secondary' }] }),
  });
  assert.equal(secConv.status, 201);

  // Stale/missing profile ID -> explicit structured 404
  const missingRes = await fetch(`${baseUrl}/api/conversations`, {
    headers: { 'X-Profile-Id': 'deleted-profile-uuid-1234' },
  });
  assert.equal(missingRes.status, 404);
  const missingBody = await missingRes.json();
  assert.equal(missingBody.code, 'PROFILE_NOT_FOUND');
  assert.equal(missingBody.error, 'Selected profile no longer exists.');

  // Invalid profile ID -> explicit structured 400
  const invalidRes = await fetch(`${baseUrl}/api/conversations`, {
    headers: { 'X-Profile-Id': '../etc/passwd' },
  });
  assert.equal(invalidRes.status, 400);
  const invalidBody = await invalidRes.json();
  assert.equal(invalidBody.code, 'INVALID_PROFILE_ID');

  // Delete secondProfile, then simulate stale tab requesting /api/conversations with deleted ID -> recover via /api/profiles
  const delRes = await fetch(`${baseUrl}/api/profiles/${encodeURIComponent(secondProfile.id)}?confirm=true`, {
    method: 'DELETE',
  });
  assert.equal(delRes.status, 200);

  const staleAfterDelete = await fetch(`${baseUrl}/api/conversations`, {
    headers: { 'X-Profile-Id': secondProfile.id },
  });
  assert.equal(staleAfterDelete.status, 404);
  assert.equal((await staleAfterDelete.json()).code, 'PROFILE_NOT_FOUND');

  // Recover profile list & verify pagination on active valid profile
  const recoveredProfiles = await (await fetch(`${baseUrl}/api/profiles`)).json();
  const recoveredId = recoveredProfiles.default_profile_id;
  const page1 = await (
    await fetch(`${baseUrl}/api/conversations?limit=2&offset=0`, {
      headers: { 'X-Profile-Id': recoveredId },
    })
  ).json();
  const page2 = await (
    await fetch(`${baseUrl}/api/conversations?limit=2&offset=2`, {
      headers: { 'X-Profile-Id': recoveredId },
    })
  ).json();
  assert.equal(page1.total, 3);
  assert.equal(page1.items.length, 2);
  assert.equal(page2.items.length, 1);
});

test('OpenAI API key is masked in GET /api/settings, excluded from profile-settings.json, preserved when blank, cleared explicitly, and redacted on error', async (t) => {
  const { server, baseUrl } = await startTestApiServer();
  const seenAuthHeaders = [];
  const mockAi = http.createServer((req, res) => {
    seenAuthHeaders.push(req.headers.authorization || null);
    if (req.url?.includes('/models') || req.url?.includes('/chat/completions')) {
      const sentSecret = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(`upstream rejected token ${sentSecret}`);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockAi.listen(0, '127.0.0.1', resolve));
  const mockAiUrl = `http://127.0.0.1:${mockAi.address().port}/v1`;

  t.after(() => {
    closeDb();
    mockAi.close();
    server.close();
  });

  const profs = await (await fetch(`${baseUrl}/api/profiles`)).json();
  const pid = profs.default_profile_id;
  const testSecret = 'sk-proj-TestSecretKey9988776655';

  // 1. Save OpenAI endpoint + API key
  const saveRes = await fetch(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': pid },
    body: JSON.stringify({
      ai_openai_url: mockAiUrl,
      ai_openai_chat_model: 'gpt-test',
      ai_openai_api_key: testSecret,
    }),
  });
  assert.equal(saveRes.status, 200);

  // 2. GET /api/settings masks key and returns configured flag
  const got1 = await (
    await fetch(`${baseUrl}/api/settings`, { headers: { 'X-Profile-Id': pid } })
  ).json();
  assert.equal(got1.ai_openai_api_key, undefined);
  assert.equal(got1.ai_openai_api_key_configured, '1');

  // 3. profile-settings.json on disk must NOT contain plaintext secret
  const settingsJsonRaw = fs.readFileSync(getProfilePaths(pid).settingsJsonPath, 'utf8');
  assert.equal(settingsJsonRaw.includes(testSecret), false);
  assert.equal(settingsJsonRaw.includes('ai_openai_api_key'), false);

  // 4. Saving other settings with blank/omitted key preserves the saved key
  const saveOther = await fetch(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': pid },
    body: JSON.stringify({
      ai_ollama_chat_model: 'llama3.2',
      ai_openai_api_key: '',
    }),
  });
  assert.equal(saveOther.status, 200);
  const got2 = await (
    await fetch(`${baseUrl}/api/settings`, { headers: { 'X-Profile-Id': pid } })
  ).json();
  assert.equal(got2.ai_openai_api_key_configured, '1');

  // 5a. POST /api/ai/test uses stored key and never leaks secret in error response
  const testRes = await fetch(`${baseUrl}/api/ai/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': pid },
    body: JSON.stringify({
      provider: 'openai_compatible',
      url: mockAiUrl,
      model: 'gpt-test',
    }),
  });
  assert.equal(testRes.status, 400);
  const testErr = await testRes.json();
  assert.equal(seenAuthHeaders[0], `Bearer ${testSecret}`);
  assert.equal(String(testErr.error).includes(testSecret), false, 'API key must not leak in /api/ai/test errors');

  // 5b. POST /api/knowledge/extract-ai reads upstream response text and actively redacts secret into [REDACTED]
  const createdConv = await (
    await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': pid },
      body: JSON.stringify({
        title: 'Secret Redaction Check Chat',
        messages: [{ role: 'user', content: 'Test redaction handling.' }],
      }),
    })
  ).json();
  const extractRes = await fetch(`${baseUrl}/api/knowledge/extract-ai`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': pid },
    body: JSON.stringify({
      conversation_ids: [createdConv.id],
      category: 'summary',
      provider: 'openai_compatible',
      user_confirmed_external_send: true,
    }),
  });
  assert.equal(extractRes.status, 400);
  const extractErr = await extractRes.json();
  assert.equal(seenAuthHeaders[1], `Bearer ${testSecret}`);
  assert.equal(
    String(extractErr.error).includes(testSecret),
    false,
    'API key must be scrubbed from upstream completion errors'
  );
  assert.match(String(extractErr.error), /\[redacted-api-key\]|\[redacted-secret\]/);

  // 6. Explicit clear removes saved key cleanly
  const clearRes = await fetch(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': pid },
    body: JSON.stringify({ clear_ai_openai_api_key: '1' }),
  });
  assert.equal(clearRes.status, 200);
  const got3 = await (
    await fetch(`${baseUrl}/api/settings`, { headers: { 'X-Profile-Id': pid } })
  ).json();
  assert.equal(got3.ai_openai_api_key, undefined);
  assert.equal(got3.ai_openai_api_key_configured, '0');
});

test('restoreProfileFromBackupZip Mode A (new profile) and Mode B (existing profile atomic swap + pre-restore safety ZIP) succeed cleanly', async () => {
  const { server, baseUrl } = await startTestApiServer();
  try {
    const profs = await (await fetch(`${baseUrl}/api/profiles`)).json();
    const pid = profs.default_profile_id;

    // Seed attachment + conversation
    const attPath = path.join(getProfilePaths(pid).attachmentsDir, 'doc.txt');
    fs.writeFileSync(attPath, 'original-attachment-content', 'utf8');
    await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': pid },
      body: JSON.stringify({
        title: 'Backup Checkpoint Chat',
        messages: [{ role: 'user', content: 'Checkpoint message' }],
      }),
    });

    const backupZip = await generateProfileBackupZip(pid);

    // Mutate existing profile after backup
    await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': pid },
      body: JSON.stringify({
        title: 'Post Backup Mutation',
        messages: [{ role: 'user', content: 'After backup' }],
      }),
    });

    // Mode A: Restore as new profile
    const modeARes = await restoreProfileFromBackupZip(backupZip.buffer, {
      mode: 'new_profile',
      newProfileName: 'Restored Copy Profile',
    });
    assert.ok(modeARes.profile_id);
    assert.notEqual(modeARes.profile_id, pid);
    assert.equal(modeARes.restored_attachments, 1);

    // Mode B: Atomic restore into existing profile
    const modeBRes = await restoreProfileFromBackupZip(backupZip.buffer, {
      mode: 'existing_profile',
      targetProfileId: pid,
      confirm: true,
    });
    assert.equal(modeBRes.profile_id, pid);
    assert.ok(modeBRes.pre_restore_backup_path && fs.existsSync(modeBRes.pre_restore_backup_path));

    const convsAfter = await (
      await fetch(`${baseUrl}/api/conversations`, { headers: { 'X-Profile-Id': pid } })
    ).json();
    assert.equal(convsAfter.items.some((c) => c.title === 'Post Backup Mutation'), false);
    assert.equal(convsAfter.items.some((c) => c.title === 'Backup Checkpoint Chat'), true);
    assert.equal(fs.readFileSync(attPath, 'utf8'), 'original-attachment-content');
  } finally {
    closeDb();
    server.close();
  }
});

test.after(() => {
  try {
    closeDb();
  } catch {
    // ignore
  }
  fs.rmSync(sandboxDataDir, { recursive: true, force: true });
});
