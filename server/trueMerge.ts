import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { getDb, runTransaction, syncConversationFts } from './db.ts';
import type { TrueMergeRecord, TrueMergeSourceSummary } from '../src/types/archive.ts';

export interface TrueMergeParams {
  conversationIds: string[];
  title: string;
  projectId?: string | null;
  folderId?: string | null;
}

export interface TrueMergeResult {
  true_merge_id: string;
  merged_conversation_id: string;
  title: string;
  source_count: number;
  total_messages: number;
  duplicate_skipped_count: number;
}

interface RawConvRow {
  id: string;
  external_id: string | null;
  import_hash: string;
  title: string;
  source: string;
  is_external: number;
  cloned_from_id: string | null;
  model_slug: string | null;
  project_id: string | null;
  folder_id: string | null;
  is_favorite: number;
  is_archived: number;
  is_trashed: number;
  trashed_at: number | null;
  message_count: number;
  created_at: number;
  updated_at: number;
  imported_at: number;
  raw_json: string | null;
  current_node: string | null;
  merged_into_id: string | null;
  is_true_merged: number;
}

interface RawMessageRow {
  id: string;
  conversation_id: string;
  external_message_id: string | null;
  parent_external_id: string | null;
  branch_index: number;
  is_active_branch: number;
  role: string;
  author_name: string;
  content: string;
  content_type: string;
  attachments_json: string;
  metadata_json: string;
  sequence_order: number;
  created_at: number | null;
  updated_at: number | null;
  is_edited: number;
  original_conversation_id: string | null;
  original_conversation_title: string | null;
}

function normalizeUniqueIds(ids: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = String(raw || '').trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function performTrueMerge(params: TrueMergeParams): TrueMergeResult {
  const db = getDb();
  const title = String(params.title || '').trim();
  if (!title) {
    throw new Error('A final conversation title is required for True Merge.');
  }

  const orderedIds = normalizeUniqueIds(params.conversationIds || []);
  if (orderedIds.length < 2) {
    throw new Error('Select at least 2 distinct conversations to perform a True Merge.');
  }

  const now = Date.now();
  const trueMergeId = crypto.randomUUID();
  const mergedConvId = crypto.randomUUID();

  return runTransaction(db, () => {
    const convRows: RawConvRow[] = [];
    const convById = new Map<string, RawConvRow>();
    const positionById = new Map<string, number>();

    orderedIds.forEach((cid, idx) => {
      const row = db
        .prepare('SELECT * FROM conversations WHERE id = ?')
        .get(cid) as unknown as RawConvRow | undefined;
      if (!row) {
        throw new Error(`Conversation "${cid}" was not found.`);
      }
      if (row.is_trashed === 1) {
        throw new Error(`Conversation "${row.title}" is in Trash and cannot be merged.`);
      }
      if (row.merged_into_id) {
        throw new Error(
          `Conversation "${row.title}" was already merged into another conversation.`
        );
      }
      convRows.push(row);
      convById.set(row.id, row);
      positionById.set(row.id, idx);
    });

    // Collect snapshots and candidate active-branch messages
    interface CandidateMessage {
      msg: RawMessageRow;
      sourceConv: RawConvRow;
      sourcePos: number;
      effectiveTimestamp: number;
    }

    const candidates: CandidateMessage[] = [];
    const sourceSnapshots: Array<{
      sourceConv: RawConvRow;
      position: number;
      allMessages: RawMessageRow[];
      tagIds: string[];
      mergeItems: Array<Record<string, unknown>>;
      messageVersions: Array<Record<string, unknown>>;
      notes: Array<Record<string, unknown>>;
      knowledgeLinks: Array<Record<string, unknown>>;
    }> = [];

    const allTagIds = new Set<string>();

    for (let idx = 0; idx < convRows.length; idx++) {
      const src = convRows[idx];
      const allMsgs = db
        .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY sequence_order ASC')
        .all(src.id) as unknown as RawMessageRow[];

      const tagRows = db
        .prepare('SELECT tag_id FROM conversation_tags WHERE conversation_id = ?')
        .all(src.id) as Array<{ tag_id: string }>;
      const tagIds = tagRows.map((t) => String(t.tag_id));
      for (const tid of tagIds) allTagIds.add(tid);

      const mergeItems = db
        .prepare('SELECT * FROM merge_items WHERE conversation_id = ?')
        .all(src.id) as Array<Record<string, unknown>>;

      const messageVersions = db
        .prepare('SELECT * FROM message_versions WHERE conversation_id = ?')
        .all(src.id) as Array<Record<string, unknown>>;

      const notes = db
        .prepare('SELECT * FROM notes WHERE conversation_id = ?')
        .all(src.id) as Array<Record<string, unknown>>;

      const knowledgeLinks = db
        .prepare('SELECT * FROM knowledge_links WHERE conversation_id = ?')
        .all(src.id) as Array<Record<string, unknown>>;

      sourceSnapshots.push({
        sourceConv: src,
        position: idx,
        allMessages: allMsgs,
        tagIds,
        mergeItems,
        messageVersions,
        notes,
        knowledgeLinks,
      });

      for (const m of allMsgs) {
        if (Number(m.is_active_branch ?? 1) !== 1) continue;
        const hasMsgTs = m.created_at != null && Number.isFinite(Number(m.created_at)) && Number(m.created_at) > 0;
        const effectiveTs = hasMsgTs
          ? Number(m.created_at)
          : Number(src.created_at || 0) + Number(m.sequence_order || 0);
        candidates.push({
          msg: m,
          sourceConv: src,
          sourcePos: idx,
          effectiveTimestamp: effectiveTs,
        });
      }
    }

    // Sort chronologically across all selected conversations with deterministic tie-breakers
    candidates.sort((a, b) => {
      if (a.effectiveTimestamp !== b.effectiveTimestamp) {
        return a.effectiveTimestamp - b.effectiveTimestamp;
      }
      if (a.sourceConv.created_at !== b.sourceConv.created_at) {
        return a.sourceConv.created_at - b.sourceConv.created_at;
      }
      if (a.sourcePos !== b.sourcePos) {
        return a.sourcePos - b.sourcePos;
      }
      if (a.msg.sequence_order !== b.msg.sequence_order) {
        return a.msg.sequence_order - b.msg.sequence_order;
      }
      return a.msg.id.localeCompare(b.msg.id);
    });

    // Duplicate prevention: deduplicate identical external_message_id or identical timestamp+role+content
    const seenIds = new Set<string>();
    const seenExternalMsgIds = new Set<string>();
    const seenTimestampContentKeys = new Set<string>();
    const kept: CandidateMessage[] = [];
    const duplicateIdsToDelete: string[] = [];

    for (const item of candidates) {
      const m = item.msg;
      if (seenIds.has(m.id)) {
        duplicateIdsToDelete.push(m.id);
        continue;
      }
      if (m.external_message_id && m.external_message_id.trim()) {
        const extKey = m.external_message_id.trim();
        if (seenExternalMsgIds.has(extKey)) {
          duplicateIdsToDelete.push(m.id);
          continue;
        }
        seenExternalMsgIds.add(extKey);
      }
      const hasValidTs = m.created_at != null && Number.isFinite(Number(m.created_at)) && Number(m.created_at) > 0;
      if (hasValidTs && m.content.trim().length > 0) {
        const tcKey = `${Number(m.created_at)}::${m.role}::${m.content}`;
        if (seenTimestampContentKeys.has(tcKey)) {
          duplicateIdsToDelete.push(m.id);
          continue;
        }
        seenTimestampContentKeys.add(tcKey);
      }

      seenIds.add(m.id);
      kept.push(item);
    }

    // Compute unified conversation attributes
    const minCreatedAt = Math.min(...convRows.map((c) => Number(c.created_at || now)));
    const maxUpdatedAt = Math.max(...convRows.map((c) => Number(c.updated_at || now)));
    const minImportedAt = Math.min(...convRows.map((c) => Number(c.imported_at || now)));
    const isFavorite = convRows.some((c) => c.is_favorite === 1) ? 1 : 0;
    const isExternal = convRows.some((c) => c.is_external === 1) ? 1 : 0;
    const uniqueSources = Array.from(new Set(convRows.map((c) => c.source).filter(Boolean)));
    const unifiedSource = uniqueSources.length === 1 ? uniqueSources[0] : 'merged';
    const uniqueModels = Array.from(
      new Set(convRows.map((c) => c.model_slug).filter((v): v is string => Boolean(v)))
    );
    const unifiedModel = uniqueModels[0] || null;

    let finalProjectId: string | null = null;
    if (params.projectId !== undefined) {
      finalProjectId = params.projectId || null;
    } else {
      const nonEmptyProjects = Array.from(
        new Set(convRows.map((c) => c.project_id).filter((v): v is string => Boolean(v)))
      );
      if (nonEmptyProjects.length === 1) finalProjectId = nonEmptyProjects[0];
    }

    let finalFolderId: string | null = null;
    if (params.folderId !== undefined) {
      finalFolderId = params.folderId || null;
    } else {
      const nonEmptyFolders = Array.from(
        new Set(convRows.map((c) => c.folder_id).filter((v): v is string => Boolean(v)))
      );
      if (nonEmptyFolders.length === 1) finalFolderId = nonEmptyFolders[0];
    }

    const importHash = crypto
      .createHash('sha256')
      .update(`true-merge:${mergedConvId}:${convRows.map((c) => c.id).join(',')}`)
      .digest('hex');

    // 1. Insert the unified conversation record
    db.prepare(
      `INSERT INTO conversations (
         id, external_id, import_hash, title, source, is_external, cloned_from_id,
         model_slug, project_id, folder_id, is_favorite, is_archived, is_trashed,
         trashed_at, message_count, created_at, updated_at, imported_at,
         raw_json, current_node, merged_into_id, is_true_merged
       ) VALUES (?, NULL, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 0, 0, NULL, ?, ?, ?, ?, NULL, NULL, NULL, 1)`
    ).run(
      mergedConvId,
      importHash,
      title,
      unifiedSource,
      isExternal,
      unifiedModel,
      finalProjectId,
      finalFolderId,
      isFavorite,
      kept.length,
      minCreatedAt,
      maxUpdatedAt,
      minImportedAt
    );

    // 2. Insert True Merge audit record & full source snapshots
    db.prepare(
      `INSERT INTO true_merges (
         id, merged_conversation_id, title, status, source_count, total_messages,
         duplicate_skipped_count, created_at, unmerged_at
       ) VALUES (?, ?, ?, 'active', ?, ?, ?, ?, NULL)`
    ).run(
      trueMergeId,
      mergedConvId,
      title,
      convRows.length,
      kept.length,
      duplicateIdsToDelete.length,
      now
    );

    const insertSourceStmt = db.prepare(
      `INSERT INTO true_merge_sources (
         id, true_merge_id, source_conversation_id, source_title, source_external_id,
         source_platform, position, original_message_count,
         original_conversation_json, original_messages_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const snap of sourceSnapshots) {
      insertSourceStmt.run(
        crypto.randomUUID(),
        trueMergeId,
        snap.sourceConv.id,
        snap.sourceConv.title,
        snap.sourceConv.external_id,
        snap.sourceConv.source,
        snap.position,
        snap.allMessages.length,
        JSON.stringify({
          conversation: snap.sourceConv,
          tag_ids: snap.tagIds,
          merge_items: snap.mergeItems,
        }),
        JSON.stringify({
          messages: snap.allMessages,
          message_versions: snap.messageVersions,
          notes: snap.notes,
          knowledge_links: snap.knowledgeLinks,
        })
      );
    }

    // 3. Move kept messages physically into the unified conversation while preserving IDs & exact content
    const updateMsgStmt = db.prepare(
      `UPDATE messages
       SET conversation_id = ?,
           sequence_order = ?,
           original_conversation_id = ?,
           original_conversation_title = ?,
           metadata_json = ?
       WHERE id = ?`
    );
    const moveMsgVersionStmt = db.prepare(
      'UPDATE message_versions SET conversation_id = ? WHERE message_id = ?'
    );
    const moveMsgNoteStmt = db.prepare(
      'UPDATE notes SET conversation_id = ? WHERE message_id = ?'
    );
    const moveMsgKnowledgeStmt = db.prepare(
      'UPDATE knowledge_links SET conversation_id = ? WHERE message_id = ?'
    );

    kept.forEach((item, seqIdx) => {
      const m = item.msg;
      const origConvId = m.original_conversation_id || item.sourceConv.id;
      const origConvTitle = m.original_conversation_title || item.sourceConv.title;
      const existingMeta = parseJsonSafe<Record<string, unknown>>(m.metadata_json, {});
      const nextMeta: Record<string, unknown> = {
        ...existingMeta,
        true_merge_origin: {
          true_merge_id: trueMergeId,
          original_conversation_id: origConvId,
          original_conversation_title: origConvTitle,
          immediate_source_conversation_id: item.sourceConv.id,
          original_sequence_order: m.sequence_order,
        },
      };

      updateMsgStmt.run(
        mergedConvId,
        seqIdx,
        origConvId,
        origConvTitle,
        JSON.stringify(nextMeta),
        m.id
      );
      moveMsgVersionStmt.run(mergedConvId, m.id);
      moveMsgNoteStmt.run(mergedConvId, m.id);
      moveMsgKnowledgeStmt.run(mergedConvId, m.id);
    });

    // Move conversation-level notes & knowledge links to unified conversation
    const moveConvNotesStmt = db.prepare(
      'UPDATE notes SET conversation_id = ? WHERE conversation_id = ?'
    );
    const moveConvKnowledgeStmt = db.prepare(
      'UPDATE knowledge_links SET conversation_id = ? WHERE conversation_id = ?'
    );
    for (const src of convRows) {
      moveConvNotesStmt.run(mergedConvId, src.id);
      moveConvKnowledgeStmt.run(mergedConvId, src.id);
    }

    // 4. Delete deduplicated active duplicate message rows (safely backed up inside true_merge_sources)
    if (duplicateIdsToDelete.length > 0) {
      const delMsgStmt = db.prepare('DELETE FROM messages WHERE id = ?');
      for (const dupId of duplicateIdsToDelete) {
        delMsgStmt.run(dupId);
      }
    }

    // 5. Copy combined tags onto unified conversation
    const insTagStmt = db.prepare(
      'INSERT OR IGNORE INTO conversation_tags (conversation_id, tag_id) VALUES (?, ?)'
    );
    for (const tid of allTagIds) {
      insTagStmt.run(mergedConvId, tid);
    }

    // 6. Hide original conversations from active views (do NOT delete rows or attachment files)
    const hideConvStmt = db.prepare('UPDATE conversations SET merged_into_id = ? WHERE id = ?');
    const clearFtsStmt = db.prepare('DELETE FROM fts_messages WHERE conversation_id = ?');
    for (const src of convRows) {
      hideConvStmt.run(mergedConvId, src.id);
      clearFtsStmt.run(src.id);
    }

    // 7. Index the unified conversation in FTS5
    syncConversationFts(db, mergedConvId);

    return {
      true_merge_id: trueMergeId,
      merged_conversation_id: mergedConvId,
      title,
      source_count: convRows.length,
      total_messages: kept.length,
      duplicate_skipped_count: duplicateIdsToDelete.length,
    };
  });
}

export function listTrueMerges(): TrueMergeRecord[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT tm.*,
              EXISTS(SELECT 1 FROM conversations c WHERE c.id = tm.merged_conversation_id AND c.is_trashed = 0 AND c.merged_into_id IS NULL) as merged_exists
       FROM true_merges tm
       ORDER BY tm.created_at DESC`
    )
    .all() as Array<Record<string, unknown>>;

  return rows.map((r) => {
    const sources = db
      .prepare(
        `SELECT id, true_merge_id, source_conversation_id, source_title,
                source_external_id, source_platform, position, original_message_count
         FROM true_merge_sources
         WHERE true_merge_id = ?
         ORDER BY position ASC`
      )
      .all(String(r.id)) as unknown as TrueMergeSourceSummary[];

    return {
      id: String(r.id),
      merged_conversation_id: String(r.merged_conversation_id),
      title: String(r.title),
      status: (String(r.status) === 'unmerged' ? 'unmerged' : 'active') as 'active' | 'unmerged',
      source_count: Number(r.source_count || sources.length),
      total_messages: Number(r.total_messages || 0),
      duplicate_skipped_count: Number(r.duplicate_skipped_count || 0),
      created_at: Number(r.created_at),
      unmerged_at: r.unmerged_at != null ? Number(r.unmerged_at) : null,
      merged_conversation_exists: Boolean(r.merged_exists),
      sources,
    };
  });
}

export function getTrueMergeInfoForConversation(
  conversationId: string
): { true_merge: Omit<TrueMergeRecord, 'sources'>; sources: TrueMergeSourceSummary[] } | null {
  const db = getDb();
  const tm = db
    .prepare(
      `SELECT * FROM true_merges
       WHERE merged_conversation_id = ? AND status = 'active'
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(conversationId) as Record<string, unknown> | undefined;
  if (!tm) return null;

  const sources = db
    .prepare(
      `SELECT id, true_merge_id, source_conversation_id, source_title,
              source_external_id, source_platform, position, original_message_count
       FROM true_merge_sources
       WHERE true_merge_id = ?
       ORDER BY position ASC`
    )
    .all(String(tm.id)) as unknown as TrueMergeSourceSummary[];

  return {
    true_merge: {
      id: String(tm.id),
      merged_conversation_id: String(tm.merged_conversation_id),
      title: String(tm.title),
      status: 'active',
      source_count: Number(tm.source_count || sources.length),
      total_messages: Number(tm.total_messages || 0),
      duplicate_skipped_count: Number(tm.duplicate_skipped_count || 0),
      created_at: Number(tm.created_at),
      unmerged_at: null,
    },
    sources,
  };
}

export function unmergeTrueMerge(trueMergeId: string): {
  ok: boolean;
  restored_conversation_ids: string[];
} {
  const db = getDb();
  const now = Date.now();

  return runTransaction(db, () => {
    const tm = db
      .prepare('SELECT * FROM true_merges WHERE id = ?')
      .get(trueMergeId) as Record<string, unknown> | undefined;
    if (!tm) {
      throw new Error('True Merge record not found.');
    }
    if (String(tm.status) !== 'active') {
      throw new Error('This True Merge has already been unmerged.');
    }

    const mergedConvId = String(tm.merged_conversation_id);
    const mergedRow = db
      .prepare('SELECT merged_into_id FROM conversations WHERE id = ?')
      .get(mergedConvId) as { merged_into_id: string | null } | undefined;
    if (mergedRow?.merged_into_id) {
      throw new Error(
        'This merged conversation was itself merged into a newer True Merge. Unmerge the newer True Merge first.'
      );
    }

    const sourceRows = db
      .prepare('SELECT * FROM true_merge_sources WHERE true_merge_id = ? ORDER BY position ASC')
      .all(trueMergeId) as Array<Record<string, unknown>>;

    if (sourceRows.length === 0) {
      throw new Error('Recovery snapshot data is missing for this True Merge.');
    }

    const restoredIds: string[] = [];

    const checkConvStmt = db.prepare('SELECT id FROM conversations WHERE id = ?');
    const restoreConvHiddenStmt = db.prepare(
      'UPDATE conversations SET merged_into_id = NULL, message_count = ?, updated_at = ? WHERE id = ?'
    );
    const insertConvStmt = db.prepare(
      `INSERT INTO conversations (
         id, external_id, import_hash, title, source, is_external, cloned_from_id,
         model_slug, project_id, folder_id, is_favorite, is_archived, is_trashed,
         trashed_at, message_count, created_at, updated_at, imported_at,
         raw_json, current_node, merged_into_id, is_true_merged
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
    );

    const checkMsgStmt = db.prepare('SELECT id FROM messages WHERE id = ?');
    const restoreExistingMsgStmt = db.prepare(
      `UPDATE messages
       SET conversation_id = ?,
           sequence_order = ?,
           metadata_json = ?,
           original_conversation_id = ?,
           original_conversation_title = ?
       WHERE id = ?`
    );
    const insertMsgStmt = db.prepare(
      `INSERT INTO messages (
         id, conversation_id, external_message_id, parent_external_id, branch_index,
         is_active_branch, role, author_name, content, content_type, attachments_json,
         metadata_json, sequence_order, created_at, updated_at, is_edited,
         original_conversation_id, original_conversation_title
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const sRow of sourceRows) {
      const convSnap = parseJsonSafe<{
        conversation: RawConvRow;
        tag_ids?: string[];
      }>(String(sRow.original_conversation_json), {
        conversation: {} as RawConvRow,
      });
      const msgSnap = parseJsonSafe<{
        messages: RawMessageRow[];
        message_versions?: Array<{ id: string; message_id: string; conversation_id: string }>;
        notes?: Array<{ id: string; conversation_id: string }>;
        knowledge_links?: Array<{ id: string; conversation_id: string }>;
      }>(String(sRow.original_messages_json), { messages: [] });

      const c = convSnap.conversation;
      const existingConv = checkConvStmt.get(c.id);
      if (existingConv) {
        restoreConvHiddenStmt.run(c.message_count, c.updated_at, c.id);
      } else {
        insertConvStmt.run(
          c.id,
          c.external_id,
          c.import_hash,
          c.title,
          c.source,
          c.is_external,
          c.cloned_from_id,
          c.model_slug,
          c.project_id,
          c.folder_id,
          c.is_favorite,
          c.is_archived,
          c.is_trashed,
          c.trashed_at,
          c.message_count,
          c.created_at,
          c.updated_at,
          c.imported_at,
          c.raw_json,
          c.current_node,
          c.is_true_merged || 0
        );
      }

      if (Array.isArray(convSnap.tag_ids)) {
        const insTag = db.prepare(
          'INSERT OR IGNORE INTO conversation_tags (conversation_id, tag_id) VALUES (?, ?)'
        );
        for (const tid of convSnap.tag_ids) {
          // Only re-link if tag still exists
          if (db.prepare('SELECT id FROM tags WHERE id = ?').get(tid)) {
            insTag.run(c.id, tid);
          }
        }
      }

      for (const m of msgSnap.messages || []) {
        const exists = checkMsgStmt.get(m.id);
        if (exists) {
          restoreExistingMsgStmt.run(
            c.id,
            m.sequence_order,
            m.metadata_json,
            m.original_conversation_id ?? null,
            m.original_conversation_title ?? null,
            m.id
          );
        } else {
          insertMsgStmt.run(
            m.id,
            c.id,
            m.external_message_id,
            m.parent_external_id,
            m.branch_index,
            m.is_active_branch,
            m.role,
            m.author_name,
            m.content,
            m.content_type,
            m.attachments_json,
            m.metadata_json,
            m.sequence_order,
            m.created_at,
            m.updated_at,
            m.is_edited,
            m.original_conversation_id ?? null,
            m.original_conversation_title ?? null
          );
        }
      }

      for (const mv of msgSnap.message_versions || []) {
        db.prepare('UPDATE message_versions SET conversation_id = ? WHERE id = ?').run(c.id, mv.id);
      }
      for (const note of msgSnap.notes || []) {
        db.prepare('UPDATE notes SET conversation_id = ? WHERE id = ?').run(c.id, note.id);
      }
      for (const kl of msgSnap.knowledge_links || []) {
        db.prepare('UPDATE knowledge_links SET conversation_id = ? WHERE id = ?').run(c.id, kl.id);
      }

      restoredIds.push(c.id);
    }

    // Reassign any notes added directly to the merged conversation onto the first restored source
    if (restoredIds.length > 0) {
      db.prepare('UPDATE notes SET conversation_id = ? WHERE conversation_id = ?').run(
        restoredIds[0],
        mergedConvId
      );
      db.prepare('UPDATE knowledge_links SET conversation_id = ? WHERE conversation_id = ?').run(
        restoredIds[0],
        mergedConvId
      );
    }

    // Clear merged conversation FTS & remove the dissolved unified conversation row
    db.prepare('DELETE FROM fts_messages WHERE conversation_id = ?').run(mergedConvId);
    db.prepare('DELETE FROM conversations WHERE id = ?').run(mergedConvId);

    // Re-index every restored original conversation in FTS5
    for (const rid of restoredIds) {
      syncConversationFts(db, rid);
    }

    db.prepare('UPDATE true_merges SET status = ?, unmerged_at = ? WHERE id = ?').run(
      'unmerged',
      now,
      trueMergeId
    );

    return { ok: true, restored_conversation_ids: restoredIds };
  });
}

export function deleteTrueMergeHiddenSources(db: DatabaseSync, mergedConvId: string): string[] {
  const hidden = db
    .prepare('SELECT id FROM conversations WHERE merged_into_id = ?')
    .all(mergedConvId) as Array<{ id: string }>;
  const removedIds: string[] = [];
  for (const row of hidden) {
    removedIds.push(...deleteTrueMergeHiddenSources(db, row.id));
    db.prepare('DELETE FROM fts_messages WHERE conversation_id = ?').run(row.id);
    db.prepare('DELETE FROM conversations WHERE id = ?').run(row.id);
    removedIds.push(row.id);
  }
  db.prepare('DELETE FROM true_merges WHERE merged_conversation_id = ?').run(mergedConvId);
  return removedIds;
}
