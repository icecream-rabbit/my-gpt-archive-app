import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import { applyMigrationsOnOpen } from './migrations.ts';
import {
  ensureProfileDirectories,
  getActiveProfileId,
  initializeProfilesAndMigrateIfNeeded,
  isLegacyFallbackActive,
  resolveActiveStoragePaths,
} from './profiles.ts';

const dbPool = new Map<string, DatabaseSync>();

export function getCurrentProfileId(): string {
  return getActiveProfileId();
}

export function getCurrentDbPath(profileId?: string): string {
  return resolveActiveStoragePaths(profileId).dbPath;
}

export function getCurrentAttachmentsDir(profileId?: string): string {
  return resolveActiveStoragePaths(profileId).attachmentsDir;
}

export function getCurrentProfileDir(profileId?: string): string {
  return resolveActiveStoragePaths(profileId).profileDir;
}

export function ensureDataDirectories(profileId?: string): void {
  initializeProfilesAndMigrateIfNeeded();
  if (isLegacyFallbackActive()) {
    const paths = resolveActiveStoragePaths();
    if (!fs.existsSync(paths.profileDir)) fs.mkdirSync(paths.profileDir, { recursive: true });
    if (!fs.existsSync(paths.attachmentsDir)) fs.mkdirSync(paths.attachmentsDir, { recursive: true });
    return;
  }
  const targetId = profileId || getActiveProfileId();
  ensureProfileDirectories(targetId);
}

export function getDb(profileId?: string): DatabaseSync {
  initializeProfilesAndMigrateIfNeeded();
  const targetId = isLegacyFallbackActive()
    ? 'legacy-default'
    : profileId || getActiveProfileId();

  const existing = dbPool.get(targetId);
  if (existing) {
    return existing;
  }

  ensureDataDirectories(targetId);
  const dbPath = getCurrentDbPath(targetId);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  initSchema(db);
  dbPool.set(targetId, db);
  return db;
}

export function closeDb(profileId?: string): void {
  if (profileId) {
    const db = dbPool.get(profileId);
    if (db) {
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        // ignore checkpoint error if busy/read-only
      }
      try {
        db.close();
      } catch {
        // ignore close error
      }
      dbPool.delete(profileId);
    }
    return;
  }

  for (const [id, db] of dbPool.entries()) {
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // ignore
    }
    try {
      db.close();
    } catch {
      // ignore
    }
    dbPool.delete(id);
  }
}

export function reinitializeDb(profileId?: string): DatabaseSync {
  const targetId = isLegacyFallbackActive()
    ? 'legacy-default'
    : profileId || getActiveProfileId();
  closeDb(targetId);
  return getDb(targetId);
}

export function isDbOpen(profileId: string): boolean {
  return dbPool.has(profileId);
}

function initSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      color TEXT NOT NULL DEFAULT '#2563EB',
      icon TEXT NOT NULL DEFAULT 'Layers',
      is_favorite INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS folders (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
      parent_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
      color TEXT NOT NULL DEFAULT '#64748B',
      icon TEXT NOT NULL DEFAULT 'Folder',
      is_favorite INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tags (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      color TEXT NOT NULL DEFAULT '#A855F7',
      icon TEXT NOT NULL DEFAULT 'Tag',
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      external_id TEXT,
      import_hash TEXT NOT NULL,
      title TEXT NOT NULL,
      source TEXT NOT NULL,
      is_external INTEGER NOT NULL DEFAULT 1,
      cloned_from_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
      model_slug TEXT,
      project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
      folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
      is_favorite INTEGER NOT NULL DEFAULT 0,
      is_archived INTEGER NOT NULL DEFAULT 0,
      is_trashed INTEGER NOT NULL DEFAULT 0,
      trashed_at INTEGER,
      message_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      imported_at INTEGER NOT NULL,
      raw_json TEXT,
      current_node TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_conversations_external_id ON conversations(external_id);
    CREATE INDEX IF NOT EXISTS idx_conversations_import_hash ON conversations(import_hash);
    CREATE INDEX IF NOT EXISTS idx_conversations_project ON conversations(project_id);
    CREATE INDEX IF NOT EXISTS idx_conversations_folder ON conversations(folder_id);
    CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_conversations_created ON conversations(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_conversations_imported ON conversations(imported_at DESC);
    CREATE INDEX IF NOT EXISTS idx_conversations_source ON conversations(source);
    CREATE INDEX IF NOT EXISTS idx_conversations_status ON conversations(is_trashed, is_archived, is_favorite);

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      external_message_id TEXT,
      parent_external_id TEXT,
      branch_index INTEGER NOT NULL DEFAULT 0,
      is_active_branch INTEGER NOT NULL DEFAULT 1,
      role TEXT NOT NULL,
      author_name TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      content_type TEXT NOT NULL DEFAULT 'text',
      attachments_json TEXT NOT NULL DEFAULT '[]',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      sequence_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER,
      updated_at INTEGER,
      is_edited INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, sequence_order);
    CREATE INDEX IF NOT EXISTS idx_messages_external ON messages(external_message_id);

    CREATE TABLE IF NOT EXISTS message_versions (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      version_number INTEGER NOT NULL,
      content TEXT NOT NULL,
      editor_note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversation_tags (
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
      PRIMARY KEY (conversation_id, tag_id)
    );

    CREATE TABLE IF NOT EXISTS merges (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
      folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
      is_favorite INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS merge_items (
      id TEXT PRIMARY KEY,
      merge_id TEXT NOT NULL REFERENCES merges(id) ON DELETE CASCADE,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      added_at INTEGER NOT NULL,
      UNIQUE (merge_id, conversation_id)
    );

    CREATE TABLE IF NOT EXISTS true_merges (
      id TEXT PRIMARY KEY,
      merged_conversation_id TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      source_count INTEGER NOT NULL DEFAULT 0,
      total_messages INTEGER NOT NULL DEFAULT 0,
      duplicate_skipped_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      unmerged_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_true_merges_conv ON true_merges(merged_conversation_id);

    CREATE TABLE IF NOT EXISTS true_merge_sources (
      id TEXT PRIMARY KEY,
      true_merge_id TEXT NOT NULL REFERENCES true_merges(id) ON DELETE CASCADE,
      source_conversation_id TEXT NOT NULL,
      source_title TEXT NOT NULL,
      source_external_id TEXT,
      source_platform TEXT NOT NULL,
      position INTEGER NOT NULL,
      original_message_count INTEGER NOT NULL DEFAULT 0,
      original_conversation_json TEXT NOT NULL,
      original_messages_json TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_true_merge_sources_merge ON true_merge_sources(true_merge_id, position);

    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
      message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
      project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
      folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
      note_type TEXT NOT NULL DEFAULT 'user_note',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS note_tags (
      note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
      PRIMARY KEY (note_id, tag_id)
    );

    CREATE TABLE IF NOT EXISTS note_versions (
      id TEXT PRIMARY KEY,
      note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      version_number INTEGER NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS knowledge_pages (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'research',
      content TEXT NOT NULL DEFAULT '',
      provenance TEXT NOT NULL DEFAULT 'user_written',
      model_used TEXT,
      project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS knowledge_links (
      id TEXT PRIMARY KEY,
      knowledge_page_id TEXT NOT NULL REFERENCES knowledge_pages(id) ON DELETE CASCADE,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
      excerpt TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS import_logs (
      id TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      format TEXT NOT NULL,
      total_found INTEGER NOT NULL,
      imported_count INTEGER NOT NULL,
      skipped_count INTEGER NOT NULL,
      overwritten_count INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS assistant_sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      permission_level TEXT NOT NULL DEFAULT 'suggest',
      provider TEXT NOT NULL DEFAULT 'ollama',
      scoped_project_ids_json TEXT NOT NULL DEFAULT '[]',
      scoped_conversation_ids_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS assistant_messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES assistant_sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      activity_id TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_assistant_messages_session ON assistant_messages(session_id, created_at ASC);

    CREATE TABLE IF NOT EXISTS assistant_activities (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES assistant_sessions(id) ON DELETE CASCADE,
      user_instruction TEXT NOT NULL,
      ai_interpretation TEXT NOT NULL DEFAULT '',
      explanation TEXT NOT NULL DEFAULT '',
      permission_level TEXT NOT NULL,
      action_kind TEXT NOT NULL DEFAULT 'read_analysis',
      proposal_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'completed',
      requires_destructive_confirm INTEGER NOT NULL DEFAULT 0,
      actual_changes_json TEXT NOT NULL DEFAULT '[]',
      undo_snapshot_json TEXT NOT NULL DEFAULT 'null',
      undoable INTEGER NOT NULL DEFAULT 0,
      execution_result TEXT NOT NULL DEFAULT '',
      model_used TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_assistant_activities_session ON assistant_activities(session_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_assistant_activities_created ON assistant_activities(created_at DESC);

    CREATE TABLE IF NOT EXISTS sort_chat_jobs (
      job_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      provider TEXT NOT NULL,
      model_label TEXT,
      total INTEGER NOT NULL,
      processed INTEGER NOT NULL,
      suggested_count INTEGER NOT NULL,
      unchanged_count INTEGER NOT NULL,
      no_match_count INTEGER NOT NULL,
      error_count INTEGER NOT NULL,
      current_conversation_id TEXT,
      current_conversation_title TEXT,
      config_json TEXT NOT NULL,
      results_json TEXT NOT NULL,
      error TEXT,
      started_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      finished_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS ordering_repair_snapshots (
      id TEXT PRIMARY KEY,
      batch_id TEXT,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      conversation_title TEXT NOT NULL DEFAULT '',
      previous_order_json TEXT NOT NULL,
      new_order_json TEXT NOT NULL,
      previous_message_count INTEGER NOT NULL DEFAULT 0,
      new_message_count INTEGER NOT NULL DEFAULT 0,
      source_note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      reverted_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_ordering_snapshots_conv ON ordering_repair_snapshots(conversation_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_ordering_snapshots_batch ON ordering_repair_snapshots(batch_id, created_at DESC);

    -- Full-text search virtual tables
    CREATE VIRTUAL TABLE IF NOT EXISTS fts_messages USING fts5(
      conversation_id UNINDEXED,
      message_id UNINDEXED,
      title,
      content,
      role UNINDEXED
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS fts_notes USING fts5(
      note_id UNINDEXED,
      title,
      content
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS fts_knowledge USING fts5(
      page_id UNINDEXED,
      title,
      content
    );
  `);

  // Apply tracked, non-destructive additive schema migrations
  applyMigrationsOnOpen(db);

  // Ensure any pre-existing active conversations have FTS entries indexed
  const missingFts = db
    .prepare(
      `SELECT id FROM conversations c
       WHERE c.merged_into_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM fts_messages fm WHERE fm.conversation_id = c.id)`
    )
    .all() as Array<{ id: string }>;
  for (const row of missingFts) {
    syncConversationFts(db, row.id);
  }
}

export function runTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = fn();
    db.exec('COMMIT;');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore rollback error
    }
    throw err;
  }
}

export function syncConversationFts(db: DatabaseSync, conversationId: string): void {
  db.prepare('DELETE FROM fts_messages WHERE conversation_id = ?').run(conversationId);
  const conv = db.prepare('SELECT id, title FROM conversations WHERE id = ?').get(conversationId) as
    | { id: string; title: string }
    | undefined;
  if (!conv) return;
  const msgs = db
    .prepare('SELECT id, content, role FROM messages WHERE conversation_id = ?')
    .all(conversationId) as Array<{ id: string; content: string; role: string }>;
  const insertStmt = db.prepare(
    'INSERT INTO fts_messages (conversation_id, message_id, title, content, role) VALUES (?, ?, ?, ?, ?)'
  );
  if (msgs.length === 0) {
    insertStmt.run(conv.id, '', conv.title, '', 'system');
  } else {
    for (const m of msgs) {
      insertStmt.run(conv.id, m.id, conv.title, m.content, m.role);
    }
  }
}

export function syncNoteFts(db: DatabaseSync, noteId: string): void {
  db.prepare('DELETE FROM fts_notes WHERE note_id = ?').run(noteId);
  const note = db.prepare('SELECT id, title, content FROM notes WHERE id = ?').get(noteId) as
    | { id: string; title: string; content: string }
    | undefined;
  if (!note) return;
  db.prepare('INSERT INTO fts_notes (note_id, title, content) VALUES (?, ?, ?)').run(
    note.id,
    note.title,
    note.content
  );
}

export function syncKnowledgeFts(db: DatabaseSync, pageId: string): void {
  db.prepare('DELETE FROM fts_knowledge WHERE page_id = ?').run(pageId);
  const page = db.prepare('SELECT id, title, content FROM knowledge_pages WHERE id = ?').get(pageId) as
    | { id: string; title: string; content: string }
    | undefined;
  if (!page) return;
  db.prepare('INSERT INTO fts_knowledge (page_id, title, content) VALUES (?, ?, ?)').run(
    page.id,
    page.title,
    page.content
  );
}

export function sanitizeFtsQuery(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  // Split into clean tokens and quote each token so punctuation never breaks FTS5 syntax
  const tokens = trimmed
    .split(/\s+/)
    .map((t) => t.replace(/["'`*():^]/g, '').trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t}"*`).join(' AND ');
}
