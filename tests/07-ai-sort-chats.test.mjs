import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

const sandboxDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-sort-chats-'));
process.env.MY_GPT_ARCHIVE_DATA_DIR = sandboxDataDir;

const { closeDb, getDb } = await import('../server/db.ts');
const { initializeProfilesAndMigrateIfNeeded, runWithProfileContext } = await import('../server/profiles.ts');
const { createApiRouter } = await import('../server/routes.ts');
const { parseSidebarListContent } = await import('../server/sidebarListParser.ts');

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

test('parseSidebarListContent parses JSON, Markdown, Plain Text, and CSV formats cleanly', () => {
  // 1. Canonical JSON
  const jsonParsed = parseSidebarListContent(
    JSON.stringify({
      projects: [
        { name: 'Florence Research', chats: ['Medici Banking', { title: 'Dome Mechanics', external_id: 'c1' }] },
        { name: 'Coding', chats: ['TS Migration'] },
      ],
      ungrouped: ['Quick Scratchpad'],
    })
  );
  assert.equal(jsonParsed.detected_format, 'json');
  assert.equal(jsonParsed.projects.length, 2);
  assert.equal(jsonParsed.projects[0].name, 'Florence Research');
  assert.equal(jsonParsed.projects[0].chats.length, 2);
  assert.equal(jsonParsed.ungrouped_chats.length, 1);

  // 2. Markdown with H1 document wrapper, H2 projects, and link syntax
  const mdParsed = parseSidebarListContent(`# My ChatGPT Sidebar

## Alpha Project
- [Design Spec](https://chatgpt.com/c/123)
- API Rate Limiter

## Beta Project
- Release Notes
`);
  assert.equal(mdParsed.detected_format, 'markdown');
  assert.equal(mdParsed.projects.length, 2);
  assert.equal(mdParsed.projects[0].chats[0].title, 'Design Spec');

  // 3. Plain Text (indented + arrow forms)
  const txtParsed = parseSidebarListContent(`Work Archive:
  - Quarterly OKRs
  - Hiring Plan

Personal -> Grocery Checklist
Personal -> Weekend Trip`);
  assert.equal(txtParsed.detected_format, 'text');
  assert.equal(txtParsed.projects.length, 2);
  assert.equal(txtParsed.projects[0].name, 'Work Archive');
  assert.equal(txtParsed.projects[1].name, 'Personal');
  assert.equal(txtParsed.projects[1].chats.length, 2);

  // 4. CSV with quoted comma
  const csvParsed = parseSidebarListContent(
    `project,title\nFinance,"Budget, Q1 2025"\nFinance,Tax Checklist\nTravel,Kyoto Hotels`,
    'sidebar.csv'
  );
  assert.equal(csvParsed.detected_format, 'csv');
  assert.equal(csvParsed.projects.length, 2);
  assert.equal(csvParsed.projects[0].chats[0].title, 'Budget, Q1 2025');

  // 5. Invalid/empty input rejects cleanly
  assert.throws(() => parseSidebarListContent('   '), /empty/i);
});

test('AI Sort Chats API parses files, enforces allowlist, supports mid-flight stop, isolates profiles, and applies updates transactionally', async (t) => {
  const { server, baseUrl } = await startTestApiServer();

  let aiRequestCount = 0;
  let slowMode = false;

  const mockAiServer = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk.toString();
    aiRequestCount++;

    if (slowMode) {
      await new Promise((resolve) => setTimeout(resolve, 350));
      if (res.writableEnded || req.socket?.destroyed) return;
    }

    const body = JSON.parse(raw || '{}');
    const userPrompt = String(body?.messages?.[1]?.content || '');

    let replyObj = {
      project: null,
      confidence: 'low',
      reason: 'No relevant project match.',
    };

    if (userPrompt.includes('Brunelleschi Cupola')) {
      replyObj = {
        project: 'Florence Research',
        confidence: 'high',
        reason: 'Discusses Renaissance Florentine cathedral dome engineering.',
      };
    } else if (userPrompt.includes('Hallucination Test')) {
      // Simulate LLM inventing a project NOT in the sidebar list
      replyObj = {
        project: 'Invented Phantom Project',
        confidence: 'high',
        reason: 'Invented outside allowlist.',
      };
    } else if (userPrompt.includes('Slow Batch Item 1')) {
      replyObj = {
        project: 'Engineering',
        confidence: 'medium',
        reason: 'Software debugging topic.',
      };
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(replyObj) } }],
      })
    );
  });

  await new Promise((resolve) => mockAiServer.listen(0, '127.0.0.1', resolve));
  const mockAiUrl = `http://127.0.0.1:${mockAiServer.address().port}/v1`;

  t.after(() => {
    closeDb();
    server.close();
    mockAiServer.close();
    try {
      fs.rmSync(sandboxDataDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  });

  // Setup profile & seed projects + folders + conversations
  const profRes = await (await fetch(`${baseUrl}/api/profiles`)).json();
  const profileId = profRes.default_profile_id;

  const secondProfRes = await (
    await fetch(`${baseUrl}/api/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Other Profile' }),
    })
  ).json();
  const otherProfileId = secondProfRes.profile.id;

  // Save OpenAI-compatible mock config
  const saveCfg = await fetch(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({
      ai_openai_url: mockAiUrl,
      ai_openai_chat_model: 'mock-gpt',
      ai_openai_api_key: 'sk-test-sort-key',
    }),
  });
  assert.equal(saveCfg.status, 200);

  // Create existing project "Engineering" and a folder to verify folder_id preservation
  const engProj = await (
    await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({ name: 'Engineering' }),
    })
  ).json();
  const customFolder = await (
    await fetch(`${baseUrl}/api/folders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({ name: 'Important Folder' }),
    })
  ).json();

  const createConv = async (title, content, folderId = null) => {
    const r = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({
        title,
        folder_id: folderId,
        messages: [{ role: 'user', content }],
      }),
    });
    assert.equal(r.status, 201);
    return (await r.json()).id;
  };

  const cExact = await createConv('TypeScript Strict Migration', 'How to enable strict mode in tsconfig.');
  const cAiMatch = await createConv('Brunelleschi Cupola', 'How was the herringbone brickwork engineered in Florence?', customFolder.folder.id);
  const cHallucinated = await createConv('Hallucination Test', 'Random notes without a match.');

  // 1. Multipart upload parse + archive annotation
  const mdSidebar = `## Engineering\n- TypeScript Strict Migration\n\n## Florence Research\n- Medici Trade Ledger`;
  const form = new FormData();
  form.append('file', new Blob([mdSidebar], { type: 'text/markdown' }), 'sidebar.md');

  const parseRes = await fetch(`${baseUrl}/api/sort-chats/parse`, {
    method: 'POST',
    headers: { 'X-Profile-Id': profileId },
    body: form,
  });
  assert.equal(parseRes.status, 200);
  const parsedBody = await parseRes.json();
  assert.equal(parsedBody.detected_format, 'markdown');
  assert.equal(parsedBody.projects[0].name, 'Engineering');
  assert.equal(parsedBody.projects[0].exists_in_archive, true);
  assert.equal(parsedBody.projects[1].name, 'Florence Research');
  assert.equal(parsedBody.projects[1].exists_in_archive, false);

  // 2. External confirmation enforcement for openai_compatible
  const unconfirmedRes = await fetch(`${baseUrl}/api/sort-chats/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({
      conversation_ids: [cExact, cAiMatch],
      sidebar_projects: parsedBody.projects,
      provider: 'openai_compatible',
      user_confirmed_external_send: false,
    }),
  });
  assert.equal(unconfirmedRes.status, 400);

  // 3. Start full sorting job (Exact match + AI + hallucination filtering)
  aiRequestCount = 0;
  const startRes = await fetch(`${baseUrl}/api/sort-chats/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({
      conversation_ids: [cExact, cAiMatch, cHallucinated],
      sidebar_projects: parsedBody.projects,
      provider: 'openai_compatible',
      use_exact_title_match: true,
      user_confirmed_external_send: true,
    }),
  });
  assert.equal(startRes.status, 201);
  const { job: initialJob } = await startRes.json();

  // Profile isolation: another profile cannot read or stop this job
  const crossRead = await fetch(`${baseUrl}/api/sort-chats/jobs/${initialJob.job_id}`, {
    headers: { 'X-Profile-Id': otherProfileId },
  });
  assert.equal(crossRead.status, 404);

  // Poll until completed
  let finalJob = initialJob;
  for (let i = 0; i < 40 && finalJob.status === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 40));
    const poll = await (
      await fetch(`${baseUrl}/api/sort-chats/jobs/${initialJob.job_id}`, {
        headers: { 'X-Profile-Id': profileId },
      })
    ).json();
    finalJob = poll.job;
  }

  assert.equal(finalJob.status, 'completed');
  assert.equal(finalJob.processed, 3);
  // Exact match didn't invoke mock AI -> only 2 AI calls!
  assert.equal(aiRequestCount, 2);

  const byId = new Map(finalJob.results.map((r) => [r.conversation_id, r]));
  assert.equal(byId.get(cExact).suggested_project_name, 'Engineering');
  assert.equal(byId.get(cExact).match_method, 'exact_sidebar_match');
  assert.equal(byId.get(cExact).status, 'suggested');

  assert.equal(byId.get(cAiMatch).suggested_project_name, 'Florence Research');
  assert.equal(byId.get(cAiMatch).match_method, 'ai_model');
  assert.equal(byId.get(cAiMatch).suggested_project_exists, false);
  assert.equal(byId.get(cAiMatch).status, 'suggested');

  // Hallucinated project rejected -> no_match / null
  assert.equal(byId.get(cHallucinated).suggested_project_name, null);
  assert.equal(byId.get(cHallucinated).status, 'no_match');

  // 4. Apply approved updates transactionally
  const applyRes = await fetch(`${baseUrl}/api/sort-chats/apply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({
      decisions: [
        { conversation_id: cExact, target_project_name: 'Engineering' },
        { conversation_id: cAiMatch, target_project_name: 'Florence Research' },
      ],
    }),
  });
  assert.equal(applyRes.status, 200);
  const applyBody = await applyRes.json();
  assert.equal(applyBody.applied_count, 2);
  assert.equal(applyBody.created_projects.length, 1);
  assert.equal(applyBody.created_projects[0].name, 'Florence Research');

  // Verify database state: project_id updated, folder_id & messages untouched
  runWithProfileContext(profileId, () => {
    const db = getDb();
    const rowExact = db.prepare('SELECT project_id FROM conversations WHERE id = ?').get(cExact);
    assert.equal(rowExact.project_id, engProj.project.id);

    const rowAi = db
      .prepare('SELECT project_id, folder_id, message_count FROM conversations WHERE id = ?')
      .get(cAiMatch);
    assert.equal(rowAi.project_id, applyBody.created_projects[0].id);
    assert.equal(rowAi.folder_id, customFolder.folder.id);
    assert.equal(rowAi.message_count, 1);
  });

  // 5. Mid-flight cancellation preserves completed partial results
  const cSlow1 = await createConv('Slow Batch Item 1', 'First slow item.');
  const cSlow2 = await createConv('Slow Batch Item 2', 'Second slow item.');
  const cSlow3 = await createConv('Slow Batch Item 3', 'Third slow item.');
  slowMode = true;

  const slowStart = await (
    await fetch(`${baseUrl}/api/sort-chats/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({
        conversation_ids: [cSlow1, cSlow2, cSlow3],
        sidebar_projects: parsedBody.projects,
        provider: 'openai_compatible',
        use_exact_title_match: false,
        user_confirmed_external_send: true,
      }),
    })
  ).json();

  // Wait for first item (~350ms) to finish, then stop before item 2/3 finish
  let partialJob = slowStart.job;
  for (let i = 0; i < 20 && partialJob.processed < 1; i++) {
    await new Promise((r) => setTimeout(r, 60));
    partialJob = (
      await (
        await fetch(`${baseUrl}/api/sort-chats/jobs/${slowStart.job.job_id}`, {
          headers: { 'X-Profile-Id': profileId },
        })
      ).json()
    ).job;
  }

  const stopRes = await fetch(`${baseUrl}/api/sort-chats/jobs/${slowStart.job.job_id}/stop`, {
    method: 'POST',
    headers: { 'X-Profile-Id': profileId },
  });
  assert.equal(stopRes.status, 200);
  const stoppedBody = await stopRes.json();
  assert.equal(stoppedBody.job.status, 'stopped');
  assert.ok(
    stoppedBody.job.results.length >= 1,
    `Expected >=1 partial result, got job=${JSON.stringify(stoppedBody.job)}`
  );
  assert.ok(stoppedBody.job.results.length < 3);
  assert.equal(stoppedBody.job.results[0].suggested_project_name, 'Engineering');
});
