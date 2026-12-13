import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

const sandboxDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-title-embed-'));
process.env.MY_GPT_ARCHIVE_DATA_DIR = sandboxDataDir;

const { closeDb, getDb } = await import('../server/db.ts');
const { initializeProfilesAndMigrateIfNeeded, runWithProfileContext } = await import(
  '../server/profiles.ts'
);
const { createApiRouter } = await import('../server/routes.ts');
const {
  DEFAULT_OLLAMA_CHAT_MODEL,
  DEFAULT_OLLAMA_EMBEDDING_MODEL,
  generateOllamaEmbedding,
} = await import('../server/aiProvider.ts');
const { SORT_BATCH_SIZE } = await import('../server/sortChats.ts');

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

test('Title Match Sort works 100% offline with zero AI or message reads, handles conflicts, and preserves IDs/folders/tags/messages', async (t) => {
  // Static check: titleMatchSort.ts must never import aiProvider or read messages/fts_messages
  const titleSortSource = fs.readFileSync(
    path.resolve(process.cwd(), 'server', 'titleMatchSort.ts'),
    'utf8'
  );
  assert.equal(titleSortSource.includes('aiProvider'), false);
  assert.equal(/\bFROM\s+(?:messages|fts_messages)\b/i.test(titleSortSource), false);

  const { server, baseUrl } = await startTestApiServer();
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    closeDb();
  });

  const profRes = await (
    await fetch(`${baseUrl}/api/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Title Match Profile' }),
    })
  ).json();
  const profileId = profRes.profile.id;

  // Point Ollama to a closed port so any accidental AI call fails immediately
  await fetch(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({
      ai_ollama_url: 'http://127.0.0.1:19999',
      ai_ollama_chat_model: 'phi4-mini:latest',
    }),
  });

  const workProject = await (
    await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({ name: 'Work' }),
    })
  ).json();

  const customFolder = await (
    await fetch(`${baseUrl}/api/folders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({ name: 'Keep Folder' }),
    })
  ).json();

  const createConv = async (title, msgContent, extra = {}) => {
    const r = await (
      await fetch(`${baseUrl}/api/conversations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
        body: JSON.stringify({
          title,
          folder_id: customFolder.folder.id,
          ...extra,
          messages: [{ role: 'user', content: msgContent }],
        }),
      })
    ).json();
    // Attach a tag to verify preservation across apply
    await fetch(`${baseUrl}/api/conversations/${r.id}/tags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({ name: 'important-keep' }),
    });
    return r.id;
  };

  const cExact = await createConv('Quarterly Roadmap', 'Internal Q4 goals.');
  const cNormalized = await createConv('   kyoto   hotel   notes  ', 'Travel planning.');
  const cConflict = await createConv('Budget Review', 'Ambiguous across two projects.');
  const cUnmatched = await createConv('Completely Unlisted Topic', 'Not in any TXT list.');
  const cAlreadyAssigned = await createConv('Hiring Plan', 'Already inside Work.', {
    project_id: workProject.project.id,
  });

  // Upload two separate Project .txt files (each headingless -> filename becomes Project name)
  const form = new FormData();
  form.append(
    'files',
    new Blob(['Quarterly Roadmap\nHiring Plan\nBudget Review\n'], { type: 'text/plain' }),
    'Work.txt'
  );
  form.append(
    'files',
    new Blob(['Kyoto Hotel Notes\nBudget Review\n'], { type: 'text/plain' }),
    'Travel.txt'
  );

  const parseRes = await fetch(`${baseUrl}/api/title-sort/parse-files`, {
    method: 'POST',
    headers: { 'X-Profile-Id': profileId },
    body: form,
  });
  assert.equal(parseRes.status, 200);
  const parsed = await parseRes.json();

  assert.equal(parsed.total_projects, 2);
  assert.equal(parsed.conflicts.length, 1);
  assert.equal(parsed.conflicts[0].normalized_title, 'budget review');
  assert.deepEqual(parsed.conflicts[0].projects, ['Work', 'Travel']);

  // Preview Title Match Sort offline
  const previewRes = await fetch(`${baseUrl}/api/title-sort/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({
      conversation_ids: [cExact, cNormalized, cConflict, cUnmatched, cAlreadyAssigned],
      project_lists: parsed.projects,
    }),
  });
  assert.equal(previewRes.status, 200);
  const preview = await previewRes.json();

  assert.equal(preview.summary.total, 5);
  assert.equal(preview.summary.matched_count, 2);
  assert.equal(preview.summary.unchanged_count, 1);
  assert.equal(preview.summary.unmatched_count, 2);
  assert.equal(preview.summary.conflict_count, 1);

  const byId = new Map(preview.items.map((i) => [i.conversation_id, i]));
  assert.equal(byId.get(cExact).status, 'matched');
  assert.equal(byId.get(cExact).match_kind, 'exact_title');
  assert.equal(byId.get(cExact).suggested_project_name, 'Work');

  assert.equal(byId.get(cNormalized).status, 'matched');
  assert.equal(byId.get(cNormalized).match_kind, 'normalized_title');
  assert.equal(byId.get(cNormalized).suggested_project_name, 'Travel');

  // Ambiguous duplicate title MUST be placed in Unmatched with conflict details
  assert.equal(byId.get(cConflict).status, 'unmatched');
  assert.equal(byId.get(cConflict).is_conflict, true);
  assert.equal(byId.get(cConflict).suggested_project_name, null);
  assert.deepEqual(byId.get(cConflict).conflict_projects, ['Work', 'Travel']);

  assert.equal(byId.get(cUnmatched).status, 'unmatched');
  assert.equal(byId.get(cUnmatched).is_conflict, false);

  assert.equal(byId.get(cAlreadyAssigned).status, 'unchanged');
  assert.equal(byId.get(cAlreadyAssigned).suggested_project_name, 'Work');

  // Preview did NOT mutate conversations table
  runWithProfileContext(profileId, () => {
    const db = getDb();
    assert.equal(
      db.prepare('SELECT project_id FROM conversations WHERE id = ?').get(cExact).project_id,
      null
    );
    assert.equal(
      db.prepare('SELECT project_id FROM conversations WHERE id = ?').get(cNormalized).project_id,
      null
    );
  });

  // Apply matched decisions
  const applyRes = await fetch(`${baseUrl}/api/title-sort/apply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({
      decisions: [
        { conversation_id: cExact, target_project_name: 'Work' },
        { conversation_id: cNormalized, target_project_name: 'Travel' },
      ],
    }),
  });
  assert.equal(applyRes.status, 200);
  const applyBody = await applyRes.json();
  assert.equal(applyBody.applied_count, 2);
  assert.equal(applyBody.created_projects.length, 1);
  assert.equal(applyBody.created_projects[0].name, 'Travel');

  // Verify IDs, folder_id, tags, and messages are 100% preserved
  runWithProfileContext(profileId, () => {
    const db = getDb();
    const rowNorm = db
      .prepare('SELECT id, project_id, folder_id, message_count FROM conversations WHERE id = ?')
      .get(cNormalized);
    assert.equal(rowNorm.id, cNormalized);
    assert.equal(rowNorm.project_id, applyBody.created_projects[0].id);
    assert.equal(rowNorm.folder_id, customFolder.folder.id);
    assert.equal(rowNorm.message_count, 1);

    const tagRow = db
      .prepare(
        `SELECT t.name FROM conversation_tags ct
         JOIN tags t ON ct.tag_id = t.id
         WHERE ct.conversation_id = ?`
      )
      .get(cNormalized);
    assert.equal(tagRow.name, 'important-keep');
  });
});

test('Context AI Sorting defaults to phi4-mini:latest, runs small batches with incremental SQLite save & Retry, and Embedding tests hit /api/embed independently without pulling models', async (t) => {
  assert.equal(DEFAULT_OLLAMA_CHAT_MODEL, 'phi4-mini:latest');
  assert.equal(DEFAULT_OLLAMA_EMBEDDING_MODEL, 'bge-m3:latest');
  assert.equal(SORT_BATCH_SIZE, 5);

  const { server, baseUrl } = await startTestApiServer();

  const chatModelsRequested = [];
  const embedModelsRequested = [];
  let pullCalled = false;
  let failTitleOnce = true;

  const mockOllama = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk.toString();

    if (req.url === '/api/pull') {
      pullCalled = true;
      res.writeHead(500);
      res.end('pull must never be called');
      return;
    }

    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: [{ name: 'phi4-mini:latest' }, { name: 'bge-m3:latest' }],
        })
      );
      return;
    }

    const body = raw ? JSON.parse(raw) : {};

    if (req.url === '/api/chat') {
      chatModelsRequested.push(body.model);
      if (body.model === 'missing-chat:latest') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'model "missing-chat:latest" not found' }));
        return;
      }

      const userPrompt = String(body?.messages?.[1]?.content || '');
      if (failTitleOnce && userPrompt.includes('Flaky Item 2')) {
        failTitleOnce = false;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'simulated transient error' }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          message: {
            content: JSON.stringify({
              project: 'Engineering',
              confidence: 'high',
              reason: 'Matches engineering workflow.',
            }),
          },
        })
      );
      return;
    }

    if (req.url === '/api/embed') {
      embedModelsRequested.push(body.model);
      if (body.model === 'missing-embed:latest') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'model "missing-embed:latest" not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: body.model,
          embeddings: [[0.11, 0.22, 0.33, 0.44]],
        })
      );
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => mockOllama.listen(0, '127.0.0.1', resolve));
  const mockUrl = `http://127.0.0.1:${mockOllama.address().port}`;

  t.after(async () => {
    await new Promise((resolve) => mockOllama.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    closeDb();
  });

  const profRes = await (
    await fetch(`${baseUrl}/api/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Ollama AI & Embed Profile' }),
    })
  ).json();
  const profileId = profRes.profile.id;

  // Save only Ollama URL (leave chat/embed model unset first to verify defaults!)
  await fetch(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({ ai_ollama_url: mockUrl }),
  });

  // 1. Independent Chat & Embedding tests use phi4-mini:latest & bge-m3:latest defaults
  const chatTestRes = await fetch(`${baseUrl}/api/ai/ollama/test-chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({ url: mockUrl }),
  });
  assert.equal(chatTestRes.status, 200);
  const chatTestBody = await chatTestRes.json();
  assert.equal(chatTestBody.model, 'phi4-mini:latest');
  assert.equal(chatTestBody.endpoint, `${mockUrl}/api/chat`);

  const embedTestRes = await fetch(`${baseUrl}/api/ai/ollama/test-embedding`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({ url: mockUrl }),
  });
  assert.equal(embedTestRes.status, 200);
  const embedTestBody = await embedTestRes.json();
  assert.equal(embedTestBody.model, 'bge-m3:latest');
  assert.equal(embedTestBody.endpoint, `${mockUrl}/api/embed`);
  assert.equal(embedTestBody.dimensions, 4);

  // Missing model returns clear manual instruction and NEVER triggers /api/pull
  const missingEmbedRes = await fetch(`${baseUrl}/api/ai/ollama/test-embedding`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({ url: mockUrl, model: 'missing-embed:latest' }),
  });
  assert.equal(missingEmbedRes.status, 400);
  const missingEmbedBody = await missingEmbedRes.json();
  assert.match(missingEmbedBody.error, /ollama pull missing-embed:latest/i);

  // Embedding helper never substitutes chat model when custom chat model differs
  await fetch(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({
      ai_ollama_chat_model: 'phi4-mini:latest',
      ai_ollama_embedding_model: '',
    }),
  });
  await runWithProfileContext(profileId, async () => {
    const emb = await generateOllamaEmbedding({ db: getDb(), input: 'test embedding isolation' });
    assert.equal(emb.model, 'bge-m3:latest');
    assert.notEqual(emb.model, 'phi4-mini:latest');
  });

  assert.equal(pullCalled, false);
  assert.ok(chatModelsRequested.includes('phi4-mini:latest'));
  assert.ok(embedModelsRequested.includes('bge-m3:latest'));
  assert.equal(embedModelsRequested.includes('phi4-mini:latest'), false);

  // 2. Context AI Sort: 7 conversations across 2 batches (5 + 2), transient error + Retry
  const convIds = [];
  for (let i = 1; i <= 7; i++) {
    const title = i === 2 ? 'Flaky Item 2' : `Context Engineering Task ${i}`;
    const r = await (
      await fetch(`${baseUrl}/api/conversations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
        body: JSON.stringify({
          title,
          messages: [{ role: 'user', content: `Architecture discussion for item ${i}` }],
        }),
      })
    ).json();
    convIds.push(r.id);
  }

  const startRes = await fetch(`${baseUrl}/api/sort-chats/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({
      conversation_ids: convIds,
      sidebar_projects: [{ name: 'Engineering', chats: [] }],
      provider: 'ollama',
      use_exact_title_match: false,
    }),
  });
  assert.equal(startRes.status, 201);
  let job = (await startRes.json()).job;

  for (let i = 0; i < 60 && job.status === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 30));
    job = (
      await (
        await fetch(`${baseUrl}/api/sort-chats/jobs/${job.job_id}`, {
          headers: { 'X-Profile-Id': profileId },
        })
      ).json()
    ).job;
  }

  assert.equal(job.status, 'completed');
  assert.equal(job.processed, 7);
  assert.equal(job.error_count, 1);
  assert.equal(job.suggested_count, 6);

  // Verify incremental SQLite persistence recorded the job
  runWithProfileContext(profileId, () => {
    const db = getDb();
    const row = db
      .prepare('SELECT status, processed, error_count FROM sort_chat_jobs WHERE job_id = ?')
      .get(job.job_id);
    assert.equal(row.status, 'completed');
    assert.equal(row.processed, 7);
    assert.equal(row.error_count, 1);
  });

  // Retry failed item only -> re-runs only Flaky Item 2 (chat calls increase by 1)
  const callsBeforeRetry = chatModelsRequested.length;
  const retryRes = await fetch(`${baseUrl}/api/sort-chats/jobs/${job.job_id}/retry`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({ mode: 'failed_and_unprocessed' }),
  });
  assert.equal(retryRes.status, 200);
  let retriedJob = (await retryRes.json()).job;

  for (let i = 0; i < 60 && retriedJob.status === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 30));
    retriedJob = (
      await (
        await fetch(`${baseUrl}/api/sort-chats/jobs/${job.job_id}`, {
          headers: { 'X-Profile-Id': profileId },
        })
      ).json()
    ).job;
  }

  assert.equal(retriedJob.status, 'completed');
  assert.equal(retriedJob.processed, 7);
  assert.equal(retriedJob.error_count, 0);
  assert.equal(retriedJob.suggested_count, 7);
  assert.equal(chatModelsRequested.length - callsBeforeRetry, 1);
});
