import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

const sandboxDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-assistant-'));
process.env.MY_GPT_ARCHIVE_DATA_DIR = sandboxDataDir;

const { closeDb, getDb } = await import('../server/db.ts');
const { initializeProfilesAndMigrateIfNeeded } = await import('../server/profiles.ts');
const { createApiRouter } = await import('../server/routes.ts');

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

test('AI Assistant enforces permissions, scoped context, preview/approval, destructive checks, undo recovery, cancellation, and secret masking', async (t) => {
  const { server, baseUrl } = await startTestApiServer();

  const receivedPrompts = [];
  let slowMode = false;
  const secretKey = 'sk-assistant-secret-token-987654321';
  let forceSecretLeakError = false;
  let nextMockReply = null;

  const mockAiServer = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk.toString();

    if (slowMode) {
      await new Promise((resolve) => setTimeout(resolve, 600));
      if (res.writableEnded || req.socket?.destroyed) return;
    }

    if (forceSecretLeakError) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Upstream error for key ${secretKey}` } }));
      return;
    }

    const body = JSON.parse(raw || '{}');
    const userPrompt = String(body?.messages?.[1]?.content || '');
    receivedPrompts.push(userPrompt);

    const payload = nextMockReply || {
      intent: 'read_analysis',
      interpretation: 'Inspect scoped conversations.',
      reply: 'Inspected scoped archive records.',
      action: { kind: 'none' },
    };

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(payload) } }],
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

  // 1. Setup profile & secondary profile
  const profList = await (await fetch(`${baseUrl}/api/profiles`)).json();
  const profileId = profList.default_profile_id;

  const secondProf = await (
    await fetch(`${baseUrl}/api/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Isolated Second Profile' }),
    })
  ).json();
  const otherProfileId = secondProf.profile.id;

  const saveCfg = await fetch(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({
      ai_openai_url: mockAiUrl,
      ai_openai_chat_model: 'mock-assistant-model',
      ai_openai_api_key: secretKey,
    }),
  });
  assert.equal(saveCfg.status, 200);

  // 2. Seed projects, folders, tags, and conversations
  const projAlpha = (
    await (
      await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
        body: JSON.stringify({ name: 'Alpha Research' }),
      })
    ).json()
  ).project;

  const projBeta = (
    await (
      await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
        body: JSON.stringify({ name: 'Beta Archive' }),
      })
    ).json()
  ).project;

  const createConv = async (title, content, projectId = null) => {
    const r = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({
        title,
        project_id: projectId,
        messages: [{ role: 'user', content }],
      }),
    });
    assert.equal(r.status, 201);
    return (await r.json()).id;
  };

  const c1 = await createConv('Scoped Chat One', 'Original immutable text one', projAlpha.id);
  const c2 = await createConv('Scoped Chat Two', 'Original immutable text two', null);
  const cSecretUnscoped = await createConv(
    'Unrelated Private Diary',
    'Never send unscoped archive diary content',
    null
  );

  // Add an existing tag to c1 so we verify Undo only removes newly added tags
  await fetch(`${baseUrl}/api/conversations/${c1}/tags`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({ name: 'keep-me' }),
  });

  // 3. Create Assistant Session scoped ONLY to c1 & c2
  const sessionRes = await fetch(`${baseUrl}/api/assistant/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({
      title: 'Audit Session',
      permission_level: 'read',
      provider: 'openai_compatible',
      scoped_project_ids: [projAlpha.id],
      scoped_conversation_ids: [c1, c2],
    }),
  });
  assert.equal(sessionRes.status, 201);
  const { session } = await sessionRes.json();

  // Verify profile isolation
  const otherSessions = await (
    await fetch(`${baseUrl}/api/assistant/sessions`, {
      headers: { 'X-Profile-Id': otherProfileId },
    })
  ).json();
  assert.equal(otherSessions.sessions.some((s) => s.id === session.id), false);

  // 4. Require external send confirmation for openai_compatible
  const unconfirmed = await fetch(`${baseUrl}/api/assistant/sessions/${session.id}/instruct`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({
      instruction: 'Summarize scoped chats.',
      user_confirmed_external_send: false,
    }),
  });
  assert.equal(unconfirmed.status, 400);

  // 5. Read mode: answers without approval queue & blocks mutation proposals
  nextMockReply = {
    intent: 'propose_action',
    interpretation: 'Move Scoped Chat Two to Beta Archive.',
    reply: 'Here is how it would be organized.',
    action: {
      kind: 'assign_project',
      target_conversation_ids: [c2],
      target_project_id: projBeta.id,
    },
  };

  const readAttempt = await fetch(`${baseUrl}/api/assistant/sessions/${session.id}/instruct`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({
      instruction: 'Explain what needs moving.',
      user_confirmed_external_send: true,
    }),
  });
  assert.equal(readAttempt.status, 200);
  const readData = await readAttempt.json();
  assert.equal(readData.activity.status, 'completed');
  assert.equal(readData.activity.proposal, null);

  // Verify scoped context did NOT leak unscoped conversation
  assert.equal(receivedPrompts[0].includes('Scoped Chat One'), true);
  assert.equal(receivedPrompts[0].includes('Unrelated Private Diary'), false);

  // 6. Switch to Suggest mode: creates pending_approval, DOES NOT mutate DB, Approve returns 403
  await fetch(`${baseUrl}/api/assistant/sessions/${session.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({ permission_level: 'suggest' }),
  });

  const suggestRes = await fetch(`${baseUrl}/api/assistant/sessions/${session.id}/instruct`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({
      instruction: 'Move Scoped Chat Two to Beta Archive.',
      user_confirmed_external_send: true,
    }),
  });
  assert.equal(suggestRes.status, 200);
  const suggestData = await suggestRes.json();
  assert.equal(suggestData.activity.status, 'pending_approval');
  assert.equal(suggestData.activity.proposal.action_kind, 'assign_project');

  // Verify DB unchanged while pending
  let c2Detail = await (
    await fetch(`${baseUrl}/api/conversations/${c2}`, {
      headers: { 'X-Profile-Id': profileId },
    })
  ).json();
  assert.equal(c2Detail.conversation.project_id, null);

  // Approve blocked in suggest mode (403)
  const blockedApprove = await fetch(
    `${baseUrl}/api/assistant/activities/${suggestData.activity.id}/approve`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({ confirm_destructive: false }),
    }
  );
  assert.equal(blockedApprove.status, 403);

  // 7. Switch to Edit mode: Approve assigns project, then Undo restores exact prior project_id (null)
  await fetch(`${baseUrl}/api/assistant/sessions/${session.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({ permission_level: 'edit' }),
  });

  const approvedAssign = await fetch(
    `${baseUrl}/api/assistant/activities/${suggestData.activity.id}/approve`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({ confirm_destructive: false }),
    }
  );
  assert.equal(approvedAssign.status, 200);
  const approvedAssignBody = await approvedAssign.json();
  assert.equal(approvedAssignBody.activity.status, 'executed');
  assert.equal(approvedAssignBody.activity.undoable, true);

  c2Detail = await (
    await fetch(`${baseUrl}/api/conversations/${c2}`, {
      headers: { 'X-Profile-Id': profileId },
    })
  ).json();
  assert.equal(c2Detail.conversation.project_id, projBeta.id);

  // Undo assign_project
  const undoAssignRes = await fetch(
    `${baseUrl}/api/assistant/activities/${suggestData.activity.id}/undo`,
    {
      method: 'POST',
      headers: { 'X-Profile-Id': profileId },
    }
  );
  assert.equal(undoAssignRes.status, 200);
  const undoAssignBody = await undoAssignRes.json();
  assert.equal(undoAssignBody.undone_activity.status, 'undone');
  assert.equal(undoAssignBody.undone_activity.undoable, false);

  c2Detail = await (
    await fetch(`${baseUrl}/api/conversations/${c2}`, {
      headers: { 'X-Profile-Id': profileId },
    })
  ).json();
  assert.equal(c2Detail.conversation.project_id, null);

  // Second undo fails cleanly
  const secondUndo = await fetch(
    `${baseUrl}/api/assistant/activities/${suggestData.activity.id}/undo`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    }
  );
  assert.equal(secondUndo.status, 400);

  // 8. Test rename + add_tags + reject + bulk destructive confirmation + true_merge undo
  // 8a. Reject proposal
  nextMockReply = {
    intent: 'propose_action',
    interpretation: 'Rename Scoped Chat One.',
    reply: 'Proposing title update.',
    action: {
      kind: 'rename_conversation',
      target_conversation_ids: [c1],
      new_title: 'Wrong Rename Title',
    },
  };
  const propReject = await (
    await fetch(`${baseUrl}/api/assistant/sessions/${session.id}/instruct`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({
        instruction: 'Rename Scoped Chat One.',
        user_confirmed_external_send: true,
      }),
    })
  ).json();

  const rejRes = await fetch(
    `${baseUrl}/api/assistant/activities/${propReject.activity.id}/reject`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({ reason: 'Wrong title' }),
    }
  );
  assert.equal(rejRes.status, 200);
  assert.equal((await rejRes.json()).activity.status, 'rejected');

  // 8b. Add tags & undo preserves pre-existing 'keep-me' tag
  nextMockReply = {
    intent: 'propose_action',
    interpretation: 'Add tag "ai-reviewed" to Scoped Chat One.',
    reply: 'Proposing adding tag ai-reviewed.',
    action: {
      kind: 'add_tags',
      target_conversation_ids: [c1],
      tag_names: ['ai-reviewed'],
    },
  };
  const tagProp = await (
    await fetch(`${baseUrl}/api/assistant/sessions/${session.id}/instruct`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({
        instruction: 'Tag Scoped Chat One as ai-reviewed.',
        user_confirmed_external_send: true,
      }),
    })
  ).json();

  await fetch(`${baseUrl}/api/assistant/activities/${tagProp.activity.id}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({ confirm_destructive: false }),
  });

  let c1Detail = await (
    await fetch(`${baseUrl}/api/conversations/${c1}`, {
      headers: { 'X-Profile-Id': profileId },
    })
  ).json();
  assert.deepEqual(
    c1Detail.conversation.tags.map((t) => t.name).sort(),
    ['ai-reviewed', 'keep-me']
  );

  await fetch(`${baseUrl}/api/assistant/activities/${tagProp.activity.id}/undo`, {
    method: 'POST',
    headers: { 'X-Profile-Id': profileId },
  });

  c1Detail = await (
    await fetch(`${baseUrl}/api/conversations/${c1}`, {
      headers: { 'X-Profile-Id': profileId },
    })
  ).json();
  assert.deepEqual(
    c1Detail.conversation.tags.map((t) => t.name),
    ['keep-me']
  );

  // 8c. True Merge requires destructive confirmation and supports lossless Undo
  nextMockReply = {
    intent: 'propose_action',
    interpretation: 'Merge Scoped Chat One and Scoped Chat Two.',
    reply: 'Proposing True Merge of the two scoped chats.',
    action: {
      kind: 'true_merge',
      target_conversation_ids: [c1, c2],
      new_title: 'Combined Scoped Chats',
    },
  };
  const mergeProp = await (
    await fetch(`${baseUrl}/api/assistant/sessions/${session.id}/instruct`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({
        instruction: 'Merge Scoped Chat One and Two.',
        user_confirmed_external_send: true,
      }),
    })
  ).json();
  assert.equal(mergeProp.activity.requires_destructive_confirm, true);

  // Rejects without confirm_destructive: true
  const mergeBlocked = await fetch(
    `${baseUrl}/api/assistant/activities/${mergeProp.activity.id}/approve`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({ confirm_destructive: false }),
    }
  );
  assert.equal(mergeBlocked.status, 400);

  // Executes with confirm_destructive: true
  const mergeApproved = await fetch(
    `${baseUrl}/api/assistant/activities/${mergeProp.activity.id}/approve`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({ confirm_destructive: true }),
    }
  );
  assert.equal(mergeApproved.status, 200);

  // Undo latest (which is the true merge!) restores both source conversations cleanly
  const undoLatestMerge = await fetch(`${baseUrl}/api/assistant/undo-latest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({ session_id: session.id }),
  });
  assert.equal(undoLatestMerge.status, 200);

  const c1AfterUndo = await (
    await fetch(`${baseUrl}/api/conversations/${c1}`, {
      headers: { 'X-Profile-Id': profileId },
    })
  ).json();
  assert.equal(c1AfterUndo.conversation.merged_into_id, null);
  assert.equal(c1AfterUndo.messages[0].content, 'Original immutable text one');

  // Verify unscoped conversation was never touched
  const cSecretDetail = await (
    await fetch(`${baseUrl}/api/conversations/${cSecretUnscoped}`, {
      headers: { 'X-Profile-Id': profileId },
    })
  ).json();
  assert.equal(cSecretDetail.conversation.title, 'Unrelated Private Diary');
  assert.equal(cSecretDetail.messages[0].content, 'Never send unscoped archive diary content');

  // 9. Mid-flight Cancellation
  slowMode = true;
  const reqId = 'cancel-test-req-001';
  const instructPromise = fetch(`${baseUrl}/api/assistant/sessions/${session.id}/instruct`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({
      instruction: 'Slow request to cancel',
      user_confirmed_external_send: true,
      request_id: reqId,
    }),
  });

  await new Promise((resolve) => setTimeout(resolve, 60));
  const cancelRes = await fetch(`${baseUrl}/api/assistant/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({ request_id: reqId }),
  });
  assert.equal(cancelRes.status, 200);
  assert.equal((await cancelRes.json()).cancelled, true);

  const cancelledInstructBody = await (await instructPromise).json();
  assert.equal(cancelledInstructBody.cancelled, true);
  assert.equal(cancelledInstructBody.activity.status, 'cancelled');
  slowMode = false;

  // 10. Error handling & Secret masking
  forceSecretLeakError = true;
  const leakRes = await fetch(`${baseUrl}/api/assistant/sessions/${session.id}/instruct`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({
      instruction: 'Trigger provider error.',
      user_confirmed_external_send: true,
    }),
  });
  assert.equal(leakRes.status, 400);
  const leakBody = await leakRes.json();
  assert.equal(leakBody.error.includes(secretKey), false);
  forceSecretLeakError = false;

  // 11. Activity Log returns complete audit trail
  const actList = await (
    await fetch(`${baseUrl}/api/assistant/activities`, {
      headers: { 'X-Profile-Id': profileId },
    })
  ).json();
  assert.ok(actList.activities.length >= 6);
  assert.ok(actList.activities.some((a) => a.action_kind === 'undo_activity'));
});
