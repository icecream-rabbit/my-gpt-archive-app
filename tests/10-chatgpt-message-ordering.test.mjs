import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import express from 'express';
import JSZip from 'jszip';

const sandboxDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-ordering-'));
process.env.MY_GPT_ARCHIVE_DATA_DIR = sandboxDataDir;

const { parseChatGptConversation, inspectUploadedFile, commitImportSession } = await import(
  '../server/importers.ts'
);
const { LATEST_SCHEMA_VERSION, runDatabaseMigrationsSafely } = await import(
  '../server/migrations.ts'
);
const { closeDb, getDb } = await import('../server/db.ts');
const { initializeProfilesAndMigrateIfNeeded, runWithProfileContext } = await import(
  '../server/profiles.ts'
);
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

function makeChatNode(id, parent, children, role, text, createTime, extraMeta = {}) {
  return {
    id,
    parent,
    children,
    message: {
      id,
      author: { role },
      create_time: createTime,
      update_time: createTime,
      content: { content_type: 'text', parts: [text] },
      metadata: extraMeta,
    },
  };
}

test('Newer ChatGPT export with assistant-first JSON keys and empty/omitted children arrays reconstructs exact chronological order', () => {
  const raw = {
    id: 'conv-newer-grouped',
    title: 'Newer ChatGPT Grouped Keys',
    create_time: 1735000000,
    update_time: 1735000600,
    current_node: 'a3',
    mapping: {
      a1: makeChatNode('a1', 'u1', [], 'assistant', 'ChatGPT reply 1', 1735000020),
      a2: makeChatNode('a2', 'u2', undefined, 'assistant', 'ChatGPT reply 2', 1735000040),
      a3: makeChatNode('a3', 'u3', [], 'assistant', 'ChatGPT reply 3', 1735000060),
      u1: makeChatNode('u1', 'root-null', [], 'user', 'User prompt 1', 1735000010),
      u2: makeChatNode('u2', 'a1', undefined, 'user', 'User prompt 2', 1735000030),
      u3: makeChatNode('u3', 'a2', [], 'user', 'User prompt 3', 1735000050),
      'root-null': { id: 'root-null', parent: null, children: [], message: null },
    },
  };

  const parsed = parseChatGptConversation(raw, 'conversations.json', 'chatgpt_json');
  assert.equal(parsed.messages.length, 6);
  assert.deepEqual(
    parsed.messages.map((m) => `${m.role}:${m.content}`),
    [
      'user:User prompt 1',
      'assistant:ChatGPT reply 1',
      'user:User prompt 2',
      'assistant:ChatGPT reply 2',
      'user:User prompt 3',
      'assistant:ChatGPT reply 3',
    ]
  );
  assert.deepEqual(
    parsed.messages.map((m) => m.sequence_order),
    [0, 1, 2, 3, 4, 5]
  );
  assert.ok(parsed.messages.every((m) => m.is_active_branch === 1));
});

test('Older ChatGPT export format with populated children and float seconds preserves exact order', () => {
  const raw = {
    id: 'conv-older',
    title: 'Older Export Format',
    create_time: 1700000000.5,
    update_time: 1700000100.8,
    current_node: 'node-4',
    mapping: {
      'client-created-root': {
        id: 'client-created-root',
        message: null,
        parent: null,
        children: ['node-1'],
      },
      'node-1': makeChatNode('node-1', 'client-created-root', ['node-2'], 'user', 'Hello', 1700000001.1),
      'node-2': makeChatNode('node-2', 'node-1', ['node-3'], 'assistant', 'Hi there!', 1700000001.4),
      'node-3': makeChatNode('node-3', 'node-2', ['node-4'], 'user', 'Follow-up', 1700000002.2),
      'node-4': makeChatNode('node-4', 'node-3', [], 'assistant', 'Answer', 1700000003.9),
    },
  };

  const parsed = parseChatGptConversation(raw);
  assert.deepEqual(
    parsed.messages.map((m) => `${m.role}:${m.content}`),
    ['user:Hello', 'assistant:Hi there!', 'user:Follow-up', 'assistant:Answer']
  );
});

test('Preserves consecutive Assistant messages and consecutive User messages without forced alternation', () => {
  const raw = {
    id: 'conv-consecutive',
    title: 'Consecutive Same-Role Turns',
    current_node: 'u3',
    mapping: {
      a3: makeChatNode('a3', 'a2', [], 'assistant', 'Assistant part 3', 1735000040),
      u3: makeChatNode('u3', 'a3', [], 'user', 'User follow-up 3', 1735000050),
      a1: makeChatNode('a1', 'u2', [], 'assistant', 'Assistant part 1', 1735000020),
      u1: makeChatNode('u1', null, [], 'user', 'User message 1', 1735000010),
      a2: makeChatNode('a2', 'a1', [], 'assistant', 'Assistant part 2', 1735000030),
      u2: makeChatNode('u2', 'u1', [], 'user', 'User message 2', 1735000015),
    },
  };

  const parsed = parseChatGptConversation(raw);
  assert.deepEqual(
    parsed.messages.map((m) => `${m.role}:${m.content}`),
    [
      'user:User message 1',
      'user:User message 2',
      'assistant:Assistant part 1',
      'assistant:Assistant part 2',
      'assistant:Assistant part 3',
      'user:User follow-up 3',
    ]
  );
  assert.ok(parsed.messages.every((m) => m.is_active_branch === 1));
});

test('Isolates regenerated responses and multi-branch subtrees without merging branches (both with and without current_node)', () => {
  const baseMapping = {
    a2_v1: makeChatNode('a2_v1', 'u2_v1', [], 'assistant', 'Old branch reply 2', 1735000040),
    u2_v1: makeChatNode('u2_v1', 'a1_v1', [], 'user', 'Old branch follow-up', 1735000030),
    a1_v1: makeChatNode('a1_v1', 'u1', [], 'assistant', 'Old regen response', 1735000020),
    a2_v2: makeChatNode('a2_v2', 'u2_v2', [], 'assistant', 'Active branch reply 2', 1735000070),
    u2_v2: makeChatNode('u2_v2', 'a1_v2', [], 'user', 'Active branch follow-up', 1735000060),
    a1_v2: makeChatNode('a1_v2', 'u1', [], 'assistant', 'Active regen response', 1735000050),
    u1: makeChatNode('u1', null, [], 'user', 'Initial question', 1735000010),
  };

  const withCurrent = parseChatGptConversation({
    id: 'conv-branch-1',
    title: 'Branching With Current Node',
    current_node: 'a2_v2',
    mapping: baseMapping,
  });

  const activeA = withCurrent.messages.filter((m) => m.is_active_branch === 1);
  const altA = withCurrent.messages.filter((m) => m.is_active_branch === 0);

  assert.equal(withCurrent.messages.length, 7);
  assert.deepEqual(
    activeA.map((m) => m.content),
    ['Initial question', 'Active regen response', 'Active branch follow-up', 'Active branch reply 2']
  );
  assert.deepEqual(
    altA.map((m) => m.content),
    ['Old regen response', 'Old branch follow-up', 'Old branch reply 2']
  );

  const withoutCurrent = parseChatGptConversation({
    id: 'conv-branch-2',
    title: 'Branching Without Current Node',
    current_node: null,
    mapping: baseMapping,
  });

  const activeB = withoutCurrent.messages.filter((m) => m.is_active_branch === 1);
  const altB = withoutCurrent.messages.filter((m) => m.is_active_branch === 0);
  assert.equal(withoutCurrent.messages.length, 7);
  assert.deepEqual(
    activeB.map((m) => m.content),
    ['Initial question', 'Active regen response', 'Active branch follow-up', 'Active branch reply 2']
  );
  assert.equal(altB.length, 3);
});

test('Preserves Tool, System, and Developer turns in exact chronological flow', () => {
  const raw = {
    id: 'conv-tools',
    title: 'Tool & System Workflow',
    current_node: 'a_final',
    mapping: {
      t2: makeChatNode('t2', 't1', [], 'tool', 'Browser result', 1735000050),
      a_final: makeChatNode('a_final', 't2', [], 'assistant', 'Final synthesized answer', 1735000060),
      dev: makeChatNode('dev', 'sys', [], 'developer', 'Developer policy', 1735000005),
      t1: makeChatNode('t1', 'a_call', [], 'tool', 'Search query result', 1735000040),
      u1: makeChatNode('u1', 'dev', [], 'user', 'Research this topic', 1735000010),
      a_call: makeChatNode('a_call', 'u1', [], 'assistant', 'Checking sources...', 1735000020),
      sys: makeChatNode('sys', null, [], 'system', 'System prompt', 1735000001),
    },
  };

  const parsed = parseChatGptConversation(raw);
  assert.deepEqual(
    parsed.messages.map((m) => `${m.role}:${m.content}`),
    [
      'system:System prompt',
      'developer:Developer policy',
      'user:Research this topic',
      'assistant:Checking sources...',
      'tool:Search query result',
      'tool:Browser result',
      'assistant:Final synthesized answer',
    ]
  );
});

test('Handles missing timestamps, identical/conv-fallback timestamps, corrupted parent overrides, dangling refs, and cyclic links', () => {
  // 1. Missing timestamps completely (parent->child links only -> Priority 2 resolves cleanly, keeps null created_at!)
  const noTimestamps = parseChatGptConversation({
    id: 'conv-no-ts',
    create_time: 1735000000,
    current_node: 'n4',
    mapping: {
      n4: makeChatNode('n4', 'n3', [], 'assistant', 'A2', null),
      n2: makeChatNode('n2', 'n1', [], 'assistant', 'A1', null),
      n3: makeChatNode('n3', 'n2', [], 'user', 'U2', null),
      n1: makeChatNode('n1', null, [], 'user', 'U1', null),
    },
  });
  assert.deepEqual(
    noTimestamps.messages.map((m) => `${m.role}:${m.content}`),
    ['user:U1', 'assistant:A1', 'user:U2', 'assistant:A2']
  );
  assert.ok(noTimestamps.messages.every((m) => m.created_at === null));

  // 2. Invalid per-message timestamp string never falls back to conversation-level create_time
  const invalidMsgTs = parseChatGptConversation({
    id: 'conv-invalid-ts',
    create_time: 1735000000,
    current_node: 'x2',
    mapping: {
      x2: makeChatNode('x2', 'x1', [], 'assistant', 'Answer', 'not-a-date'),
      x1: makeChatNode('x1', null, [], 'user', 'Question', null),
    },
  });
  assert.equal(invalidMsgTs.messages[0].created_at, null);
  assert.equal(invalidMsgTs.messages[1].created_at, null);

  // 3. Identical timestamps across all messages equal to conversation create_time -> falls back to Priority 2 structure
  const identicalTs = parseChatGptConversation({
    id: 'conv-ident-ts',
    create_time: 1735000000,
    update_time: 1735000000,
    current_node: 'i4',
    mapping: {
      i4: makeChatNode('i4', 'i3', [], 'assistant', 'A2', 1735000000),
      i2: makeChatNode('i2', 'i1', [], 'assistant', 'A1', 1735000000),
      i3: makeChatNode('i3', 'i2', [], 'user', 'U2', 1735000000),
      i1: makeChatNode('i1', null, [], 'user', 'U1', 1735000000),
    },
  });
  assert.deepEqual(
    identicalTs.messages.map((m) => `${m.role}:${m.content}`),
    ['user:U1', 'assistant:A1', 'user:U2', 'assistant:A2']
  );

  // 4. Priority 1 reliable distinct timestamps override inverted parent links in unbranched export
  const invertedLinks = parseChatGptConversation({
    id: 'conv-priority1-override',
    current_node: 'p1',
    mapping: {
      p4: makeChatNode('p4', null, [], 'assistant', 'A2', 1735000040),
      p3: makeChatNode('p3', 'p4', [], 'user', 'U2', 1735000030),
      p2: makeChatNode('p2', 'p3', [], 'assistant', 'A1', 1735000020),
      p1: makeChatNode('p1', 'p2', [], 'user', 'U1', 1735000010),
    },
  });
  assert.deepEqual(
    invertedLinks.messages.map((m) => `${m.role}:${m.content}`),
    ['user:U1', 'assistant:A1', 'user:U2', 'assistant:A2']
  );

  // 5. Dangling / missing intermediate parent ref preserves full conversation chronologically
  const danglingParent = parseChatGptConversation({
    id: 'conv-dangling',
    current_node: 'm4',
    mapping: {
      m4: makeChatNode('m4', 'm3', [], 'assistant', 'A2', 1735000040),
      m3: makeChatNode('m3', 'deleted-node-999', [], 'user', 'U2', 1735000030),
      m2: makeChatNode('m2', 'm1', [], 'assistant', 'A1', 1735000020),
      m1: makeChatNode('m1', null, [], 'user', 'U1', 1735000010),
    },
  });
  assert.deepEqual(
    danglingParent.messages.map((m) => m.content),
    ['U1', 'A1', 'U2', 'A2']
  );

  // 6. Cyclic parent/children references never loop or duplicate
  const cyclic = parseChatGptConversation({
    id: 'conv-cyclic',
    current_node: 'c2',
    mapping: {
      c2: makeChatNode('c2', 'c1', ['c1'], 'assistant', 'Reply', 1735000020),
      c1: makeChatNode('c1', 'c2', ['c2'], 'user', 'Prompt', 1735000010),
    },
  });
  assert.deepEqual(
    cyclic.messages.map((m) => m.content),
    ['Prompt', 'Reply']
  );
});

test('Handles large 1,500-message conversation iteratively without recursion overflow or misordering', () => {
  const total = 1500;
  const mapping = {};
  const entries = [];
  for (let i = 0; i < total; i++) {
    const id = `msg-${i}`;
    const parent = i === 0 ? null : `msg-${i - 1}`;
    const role = i % 3 === 0 ? 'user' : 'assistant';
    entries.push([id, makeChatNode(id, parent, [], role, `Turn ${i}`, 1735000000 + i * 5)]);
  }
  const assistantsFirst = [
    ...entries.filter(([, n]) => n.message.author.role === 'assistant').reverse(),
    ...entries.filter(([, n]) => n.message.author.role === 'user').reverse(),
  ];
  for (const [k, v] of assistantsFirst) {
    mapping[k] = v;
  }

  const parsed = parseChatGptConversation({
    id: 'conv-large',
    title: 'Large Conversation',
    current_node: `msg-${total - 1}`,
    mapping,
  });

  assert.equal(parsed.messages.length, total);
  for (let i = 0; i < total; i++) {
    assert.equal(parsed.messages[i].content, `Turn ${i}`);
    assert.equal(parsed.messages[i].sequence_order, i);
    assert.equal(parsed.messages[i].is_active_branch, 1);
  }
});

test('Migration v5 adds ordering_repair_snapshots table WITHOUT auto-mutating existing conversation data', () => {
  const legacySandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-legacy-v4-'));
  try {
    const legacyDbPath = path.join(legacySandbox, 'archive.sqlite');
    const backupDir = path.join(legacySandbox, 'backups');

    const initDb = new DatabaseSync(legacyDbPath);
    initDb.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '#2563EB', is_favorite INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE conversations (id TEXT PRIMARY KEY, external_id TEXT, import_hash TEXT NOT NULL, title TEXT NOT NULL, source TEXT NOT NULL, is_external INTEGER NOT NULL DEFAULT 1, cloned_from_id TEXT, model_slug TEXT, project_id TEXT, folder_id TEXT, is_favorite INTEGER NOT NULL DEFAULT 0, is_archived INTEGER NOT NULL DEFAULT 0, is_trashed INTEGER NOT NULL DEFAULT 0, trashed_at INTEGER, message_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, imported_at INTEGER NOT NULL, raw_json TEXT, current_node TEXT, merged_into_id TEXT, is_true_merged INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, external_message_id TEXT, parent_external_id TEXT, branch_index INTEGER NOT NULL DEFAULT 0, is_active_branch INTEGER NOT NULL DEFAULT 1, role TEXT NOT NULL, author_name TEXT NOT NULL DEFAULT '', content TEXT NOT NULL DEFAULT '', content_type TEXT NOT NULL DEFAULT 'text', attachments_json TEXT NOT NULL DEFAULT '[]', metadata_json TEXT NOT NULL DEFAULT '{}', sequence_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER, updated_at INTEGER, is_edited INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL, checksum TEXT NOT NULL DEFAULT '');
      INSERT INTO schema_migrations (version, name, applied_at, checksum) VALUES
        (1, 'baseline_archive_schema', 1000, 'a'),
        (2, 'true_merge_and_updater_schema_tracking', 1000, 'b'),
        (3, 'ai_assistant_sessions_and_activity_log', 1000, 'c'),
        (4, 'sort_chat_jobs_persistence', 1000, 'd');
      PRAGMA user_version = 4;
    `);

    const legacyRawJson = JSON.stringify({
      id: 'ext-hist-1',
      title: 'Historical Broken ChatGPT Import',
      mapping: {
        ha1: makeChatNode('ha1', 'hu1', [], 'assistant', 'Reply 1', 1735000020),
        hu1: makeChatNode('hu1', null, [], 'user', 'Question 1', 1735000010),
      },
    });
    initDb
      .prepare(
        `INSERT INTO conversations (id, external_id, import_hash, title, source, is_external, message_count, created_at, updated_at, imported_at, raw_json, is_true_merged)
         VALUES ('conv-hist', 'ext-hist-1', 'h1', 'Historical Broken ChatGPT Import', 'chatgpt', 1, 2, 1000, 2000, 3000, ?, 0)`
      )
      .run(legacyRawJson);
    const insMsg = initDb.prepare(
      `INSERT INTO messages (id, conversation_id, external_message_id, parent_external_id, branch_index, is_active_branch, role, author_name, content, sequence_order)
       VALUES (?, 'conv-hist', ?, ?, 0, 1, ?, ?, ?, ?)`
    );
    insMsg.run('m-old-a1', 'ha1', 'hu1', 'assistant', 'ChatGPT', 'Reply 1', 0);
    insMsg.run('m-old-u1', 'hu1', null, 'user', 'User', 'Question 1', 1);
    initDb.close();

    const migRes = runDatabaseMigrationsSafely({ dbPath: legacyDbPath, backupDir });
    assert.equal(migRes.previousVersion, 4);
    assert.equal(migRes.currentVersion, LATEST_SCHEMA_VERSION);
    assert.equal(migRes.verifiedQuickCheck, true);

    const verifyDb = new DatabaseSync(legacyDbPath, { readOnly: true });
    try {
      const snapTable = verifyDb
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ordering_repair_snapshots'")
        .get();
      assert.ok(snapTable, 'ordering_repair_snapshots table should exist after v5 migration');

      // Existing broken messages MUST remain completely untouched until user previews & confirms repair
      const rows = verifyDb
        .prepare('SELECT id, sequence_order FROM messages WHERE conversation_id = ? ORDER BY sequence_order ASC')
        .all('conv-hist');
      assert.deepEqual(
        rows.map((r) => r.id),
        ['m-old-a1', 'm-old-u1']
      );
    } finally {
      verifyDb.close();
    }
  } finally {
    fs.rmSync(legacySandbox, { recursive: true, force: true });
  }
});

test('End-to-end import, non-destructive Scan -> Preview -> Confirmed Apply -> Batch -> Undo, and Priority 3 Ollama last-resort AI reconstruction', async (t) => {
  // Spin up mock Ollama server for Priority 3 testing
  const ollamaRequests = [];
  let ollamaMode = 'success';
  const mockOllama = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      ollamaRequests.push(parsed);
      if (ollamaMode === 'bad_ids') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                ordered_ids: ['nonexistent-id-1', 'nonexistent-id-2'],
                confidence: 'low',
              }),
            },
          })
        );
        return;
      }
      // Inspect ambiguous messages and order chronologically (preserving non-alternation!)
      const userJson = JSON.parse(parsed.messages[1].content);
      const amb = userJson.ambiguous_messages_to_order || [];
      // Sort by semantic hint embedded in test content ("Step 1", "Step 2", "Step 3")
      const sorted = [...amb].sort((a, b) => a.excerpt.localeCompare(b.excerpt));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          message: {
            content: JSON.stringify({
              ordered_ids: sorted.map((x) => x.id),
              confidence: 'medium',
              notes: 'Reconstructed ambiguous flat messages sequentially from step context.',
            }),
          },
        })
      );
    });
  });
  await new Promise((resolve) => mockOllama.listen(0, '127.0.0.1', resolve));
  const ollamaPort = mockOllama.address().port;
  const mockOllamaUrl = `http://127.0.0.1:${ollamaPort}`;

  const { server, baseUrl } = await startTestApiServer();
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => mockOllama.close(resolve));
    closeDb();
  });

  const profRes = await (
    await fetch(`${baseUrl}/api/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Ordering Repair Flow Profile' }),
    })
  ).json();
  const profileId = profRes.profile.id;

  // Point Ollama URL in profile settings to mock server (model left default -> phi4-mini:latest)
  await fetch(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({ ai_ollama_url: mockOllamaUrl }),
  });

  // 1. Import ZIP with newer grouped-key conversations.json + PNG image attachment
  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
  const convWithBranchAndAtt = {
    id: 'zip-conv-1',
    title: 'ZIP Newer Export With Branches & Attachment',
    create_time: 1735100000,
    update_time: 1735100090,
    current_node: 'm4',
    mapping: {
      m_alt: makeChatNode('m_alt', 'm1', [], 'assistant', 'Rejected old reply', 1735100015),
      m2: makeChatNode('m2', 'm1', [], 'assistant', 'Good first reply', 1735100020),
      m4: makeChatNode('m4', 'm3', [], 'assistant', 'Final reply', 1735100040),
      m1: {
        id: 'm1',
        parent: null,
        children: [],
        message: {
          id: 'm1',
          author: { role: 'user' },
          create_time: 1735100010,
          content: {
            content_type: 'multimodal_text',
            parts: [
              'Please inspect this chart',
              { content_type: 'image_asset_pointer', asset_pointer: 'file-service://chart-1.png' },
            ],
          },
          metadata: {},
        },
      },
      m3: makeChatNode('m3', 'm2', [], 'user', 'Thanks, now summarize', 1735100030),
    },
  };

  const zip = new JSZip();
  zip.file('conversations.json', JSON.stringify([convWithBranchAndAtt]));
  zip.file('chart-1.png', pngBytes);
  const zipBuf = await zip.generateAsync({ type: 'nodebuffer' });

  const commitRes = await runWithProfileContext(profileId, async () => {
    const inspected = await inspectUploadedFile(zipBuf, 'chatgpt-export.zip');
    return commitImportSession({
      session_id: inspected.session_id,
      decisions: inspected.items.map((i) => ({ temp_id: i.temp_id, action: 'import' })),
    });
  });

  const importedConvId = commitRes.conversation_ids[0];
  const convResDefault = await (
    await fetch(`${baseUrl}/api/conversations/${importedConvId}`, {
      headers: { 'X-Profile-Id': profileId },
    })
  ).json();

  assert.deepEqual(
    convResDefault.messages.map((m) => m.role),
    ['user', 'assistant', 'user', 'assistant']
  );
  assert.equal(convResDefault.messages[0].attachments.length, 1);
  assert.equal(convResDefault.branch_message_count, 1);

  // 2. Seed a broken historical conversation + an ambiguous flat conversation directly into DB
  const brokenConvId = 'conv-broken-manual';
  const ambiguousConvId = 'conv-ambiguous-manual';
  runWithProfileContext(profileId, () => {
    const db = getDb();
    db.prepare(`INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`).run(
      'proj-keep',
      'Preserved Project',
      1000,
      1000
    );

    const brokenRaw = JSON.stringify({
      id: 'ext-broken-1',
      title: 'Misordered Existing Conversation',
      current_node: null,
      mapping: {
        ha1: makeChatNode('ha1', 'hu1', [], 'assistant', 'Reply 1', 1735000020),
        ha_alt: makeChatNode('ha_alt', 'hu1', [], 'assistant', 'Alt branch', 1735000015),
        ha2: makeChatNode('ha2', 'hu2', [], 'assistant', 'Reply 2', 1735000040),
        hu1: makeChatNode('hu1', null, [], 'user', 'Question 1', 1735000010),
        hu2: makeChatNode('hu2', 'ha1', [], 'user', 'Question 2', 1735000030),
      },
    });
    db.prepare(
      `INSERT INTO conversations (id, external_id, import_hash, title, source, is_external, project_id, message_count, created_at, updated_at, imported_at, raw_json, is_true_merged)
       VALUES (?, 'ext-broken-1', 'hb1', 'Misordered Existing Conversation', 'chatgpt', 1, 'proj-keep', 5, 1000, 2000, 3000, ?, 0)`
    ).run(brokenConvId, brokenRaw);

    const insMsg = db.prepare(
      `INSERT INTO messages (id, conversation_id, external_message_id, parent_external_id, branch_index, is_active_branch, role, author_name, content, attachments_json, sequence_order, is_edited)
       VALUES (?, ?, ?, ?, 0, 1, ?, ?, ?, ?, ?, ?)`
    );
    insMsg.run('b-a1', brokenConvId, 'ha1', 'hu1', 'assistant', 'ChatGPT', 'Reply 1 (edited)', '[]', 0, 1);
    insMsg.run('b-alt', brokenConvId, 'ha_alt', 'hu1', 'assistant', 'ChatGPT', 'Alt branch', '[]', 1, 0);
    insMsg.run('b-a2', brokenConvId, 'ha2', 'hu2', 'assistant', 'ChatGPT', 'Reply 2', '[{"id":"att1","name":"keep.png"}]', 2, 0);
    insMsg.run('b-u1', brokenConvId, 'hu1', null, 'user', 'User', 'Question 1', '[]', 3, 0);
    insMsg.run('b-u2', brokenConvId, 'hu2', 'ha1', 'user', 'User', 'Question 2', '[]', 4, 0);

    db.prepare(
      `INSERT INTO notes (id, title, content, conversation_id, message_id, created_at, updated_at)
       VALUES ('note-b1', 'Keep Note', 'Annotated', ?, 'b-a1', 1000, 1000)`
    ).run(brokenConvId);

    // Genuinely ambiguous conversation: identical conv-level timestamps & zero parent/children links
    db.prepare(
      `INSERT INTO conversations (id, external_id, import_hash, title, source, is_external, message_count, created_at, updated_at, imported_at, raw_json, is_true_merged)
       VALUES (?, 'ext-amb-1', 'hamb1', 'Ambiguous Unlinked Turns', 'chatgpt', 1, 3, 1735000000000, 1735000000000, 3000, NULL, 0)`
    ).run(ambiguousConvId);
    insMsg.run('amb-3', ambiguousConvId, null, null, 'assistant', 'ChatGPT', 'Step 3: final answer', '[]', 0, 0);
    insMsg.run('amb-2', ambiguousConvId, null, null, 'assistant', 'ChatGPT', 'Step 2: interim explanation', '[]', 1, 0);
    insMsg.run('amb-1', ambiguousConvId, null, null, 'user', 'User', 'Step 1: initial request', '[]', 2, 0);
  });

  // 3. Scan shows brokenConvId needs repair; ambiguousConvId flagged ambiguous; importedConvId needs no repair
  const scanRes = await (
    await fetch(`${baseUrl}/api/ordering-repair/scan`, {
      headers: { 'X-Profile-Id': profileId },
    })
  ).json();
  const brokenScan = scanRes.items.find((i) => i.conversation_id === brokenConvId);
  const ambScan = scanRes.items.find((i) => i.conversation_id === ambiguousConvId);
  const zipScan = scanRes.items.find((i) => i.conversation_id === importedConvId);
  assert.equal(brokenScan.needs_repair, true);
  assert.equal(zipScan.needs_repair, false);
  assert.equal(ambScan.ambiguous_count, 3);
  assert.equal(ambScan.overall_confidence, 'uncertain');

  // 4. Priority 1/2 resolved conversation NEVER invokes Ollama even when allow_ai_fallback=true!
  const requestsBefore = ollamaRequests.length;
  const brokenPreview = await (
    await fetch(`${baseUrl}/api/ordering-repair/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({ conversation_id: brokenConvId, allow_ai_fallback: true }),
    })
  ).json();
  assert.equal(ollamaRequests.length, requestsBefore, 'AI must NOT be called when timestamps/structure suffice');
  assert.equal(brokenPreview.ai_used, false);
  assert.equal(brokenPreview.ambiguous_count, 0);
  assert.equal(brokenPreview.needs_repair, true);
  assert.deepEqual(
    brokenPreview.items.filter((i) => i.proposed_is_active_branch === 1).map((i) => i.message_id),
    ['b-u1', 'b-a1', 'b-u2', 'b-a2']
  );

  // Apply requires explicit confirm=true
  const unconfirmedResp = await fetch(`${baseUrl}/api/ordering-repair/apply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
    body: JSON.stringify({ conversation_id: brokenConvId, confirm: false }),
  });
  assert.equal(unconfirmedResp.status, 400);

  // Confirm apply -> verify order, preserved IDs, edited flag, attachment, project, and note
  const applyRes = await (
    await fetch(`${baseUrl}/api/ordering-repair/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({
        conversation_id: brokenConvId,
        confirm: true,
        proposed_order: brokenPreview.items.map((i) => ({
          message_id: i.message_id,
          branch_index: i.proposed_branch_index,
          is_active_branch: i.proposed_is_active_branch,
        })),
      }),
    })
  ).json();
  assert.equal(applyRes.ok, true);
  assert.equal(applyRes.changed, true);
  assert.ok(applyRes.snapshot_id);

  const repairedConv = await (
    await fetch(`${baseUrl}/api/conversations/${brokenConvId}`, {
      headers: { 'X-Profile-Id': profileId },
    })
  ).json();
  assert.equal(repairedConv.conversation.project_id, 'proj-keep');
  assert.deepEqual(
    repairedConv.messages.map((m) => m.id),
    ['b-u1', 'b-a1', 'b-u2', 'b-a2']
  );
  assert.equal(repairedConv.messages[1].is_edited, 1);
  assert.equal(repairedConv.messages[3].attachments[0].name, 'keep.png');
  assert.equal(repairedConv.notes[0].message_id, 'b-a1');
  assert.equal(repairedConv.branch_message_count, 1);

  // Undo restores exact pre-repair sequence & branch flags
  const undoRes = await (
    await fetch(`${baseUrl}/api/ordering-repair/undo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({ snapshot_id: applyRes.snapshot_id, confirm: true }),
    })
  ).json();
  assert.equal(undoRes.ok, true);
  assert.equal(undoRes.reverted_snapshots, 1);

  const undoneConv = await (
    await fetch(`${baseUrl}/api/conversations/${brokenConvId}`, {
      headers: { 'X-Profile-Id': profileId },
    })
  ).json();
  assert.deepEqual(
    undoneConv.messages.map((m) => m.id),
    ['b-a1', 'b-alt', 'b-a2', 'b-u1', 'b-u2']
  );

  // 5. Batch repair + Batch Undo
  const batchRes = await (
    await fetch(`${baseUrl}/api/ordering-repair/apply-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({ conversation_ids: [brokenConvId, importedConvId], confirm: true }),
    })
  ).json();
  assert.equal(batchRes.repaired_count, 1);
  assert.equal(batchRes.skipped_count, 1);

  const batchUndoRes = await (
    await fetch(`${baseUrl}/api/ordering-repair/undo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({ batch_id: batchRes.batch_id, confirm: true }),
    })
  ).json();
  assert.equal(batchUndoRes.reverted_snapshots, 1);

  // 6. Priority 3 AI Last-Resort on genuinely ambiguous conversation ONLY
  // First verify bad_ids fails gracefully -> preserved_uncertain, never loses or corrupts messages
  ollamaMode = 'bad_ids';
  const ambBadPreview = await (
    await fetch(`${baseUrl}/api/ordering-repair/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({ conversation_id: ambiguousConvId, allow_ai_fallback: true }),
    })
  ).json();
  assert.equal(ambBadPreview.ai_used, false);
  assert.equal(ambBadPreview.ambiguous_count, 3);
  assert.ok(ambBadPreview.ai_error);
  assert.deepEqual(
    ambBadPreview.items.map((i) => i.message_id),
    ['amb-3', 'amb-2', 'amb-1']
  );

  // Now valid phi4-mini:latest ordering (Step 1 user -> Step 2 assistant -> Step 3 assistant)
  ollamaMode = 'success';
  const ambAiPreview = await (
    await fetch(`${baseUrl}/api/ordering-repair/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Profile-Id': profileId },
      body: JSON.stringify({ conversation_id: ambiguousConvId, allow_ai_fallback: true }),
    })
  ).json();
  assert.equal(ambAiPreview.ai_used, true);
  assert.ok(ambAiPreview.ai_model_used.includes('phi4-mini:latest'));
  assert.equal(ollamaRequests[ollamaRequests.length - 1].model, 'phi4-mini:latest');
  assert.equal(ambAiPreview.ambiguous_count, 0);
  assert.deepEqual(
    ambAiPreview.items.map((i) => `${i.message_id}|${i.role}|${i.resolution_source}`),
    [
      'amb-1|user|ai_reconstructed',
      'amb-2|assistant|ai_reconstructed',
      'amb-3|assistant|ai_reconstructed',
    ]
  );
});

test.after(() => {
  closeDb();
  fs.rmSync(sandboxDataDir, { recursive: true, force: true });
});
