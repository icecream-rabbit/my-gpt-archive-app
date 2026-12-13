import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  getCurrentAttachmentsDir,
  getCurrentProfileId,
  getDb,
  runTransaction,
  sanitizeFtsQuery,
  syncConversationFts,
} from './db.ts';
import { generateChatCompletion, type AiProviderType } from './aiProvider.ts';
import { sanitizeSecretFromText } from './credentials.ts';
import { runWithProfileContext } from './profiles.ts';
import {
  deleteTrueMergeHiddenSources,
  performTrueMerge,
  unmergeTrueMerge,
} from './trueMerge.ts';

export type AssistantPermissionLevel = 'read' | 'suggest' | 'edit';

export type AssistantActionKind =
  | 'none'
  | 'read_analysis'
  | 'assign_project'
  | 'assign_folder'
  | 'rename_conversation'
  | 'add_tags'
  | 'remove_tags'
  | 'set_favorite'
  | 'set_archived'
  | 'move_to_trash'
  | 'restore_from_trash'
  | 'create_project'
  | 'rename_project'
  | 'true_merge'
  | 'permanent_delete'
  | 'undo_activity';

export type AssistantActivityStatus =
  | 'completed'
  | 'pending_approval'
  | 'executed'
  | 'rejected'
  | 'undone'
  | 'cancelled'
  | 'failed';

export interface AssistantProposalItem {
  kind: 'conversation' | 'project' | 'activity';
  id: string;
  title: string;
  before_value: string;
  after_value: string;
}

export interface AssistantProposal {
  action_kind: AssistantActionKind;
  summary: string;
  affected_items: AssistantProposalItem[];
  requires_destructive_confirm: boolean;
  destructive_warning?: string;
  undoable_preview: boolean;
  payload: Record<string, unknown>;
}

export interface AssistantActualChange {
  kind: 'conversation' | 'project' | 'activity';
  id: string;
  title: string;
  detail: string;
}

export interface AssistantSession {
  id: string;
  title: string;
  permission_level: AssistantPermissionLevel;
  provider: AiProviderType;
  scoped_project_ids: string[];
  scoped_conversation_ids: string[];
  created_at: number;
  updated_at: number;
}

export interface AssistantMessage {
  id: string;
  session_id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  activity_id: string | null;
  created_at: number;
}

export interface AssistantActivity {
  id: string;
  session_id: string;
  user_instruction: string;
  ai_interpretation: string;
  explanation: string;
  permission_level: AssistantPermissionLevel;
  action_kind: AssistantActionKind;
  proposal: AssistantProposal | null;
  status: AssistantActivityStatus;
  requires_destructive_confirm: boolean;
  actual_changes: AssistantActualChange[];
  undoable: boolean;
  execution_result: string;
  model_used: string | null;
  created_at: number;
  updated_at: number;
}

export interface AssistantSessionDetail {
  session: AssistantSession;
  messages: AssistantMessage[];
  activities: AssistantActivity[];
}

const VALID_PERMISSIONS = new Set<AssistantPermissionLevel>(['read', 'suggest', 'edit']);
const VALID_ACTION_KINDS = new Set<AssistantActionKind>([
  'none',
  'read_analysis',
  'assign_project',
  'assign_folder',
  'rename_conversation',
  'add_tags',
  'remove_tags',
  'set_favorite',
  'set_archived',
  'move_to_trash',
  'restore_from_trash',
  'create_project',
  'rename_project',
  'true_merge',
  'permanent_delete',
  'undo_activity',
]);

const PROJECT_PALETTE = [
  '#2563EB',
  '#0D9488',
  '#D97706',
  '#7C3AED',
  '#DC2626',
  '#059669',
  '#0284C7',
  '#4F46E5',
];

const activeRequests = new Map<string, AbortController>();

function makeRequestKey(profileId: string, requestId: string): string {
  return `${profileId}:${requestId}`;
}

function normalizePermission(raw: unknown, fallback: AssistantPermissionLevel = 'suggest'): AssistantPermissionLevel {
  const s = String(raw || '').trim().toLowerCase() as AssistantPermissionLevel;
  return VALID_PERMISSIONS.has(s) ? s : fallback;
}

function normalizeProvider(raw: unknown, fallback: AiProviderType = 'ollama'): AiProviderType {
  if (raw === 'ollama') return 'ollama';
  if (raw === 'openai_compatible' || raw === 'custom_openai') return 'openai_compatible';
  if (raw === 'gemini') return 'gemini';
  return fallback;
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function sanitizeStringArray(raw: unknown, maxItems = 200): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const s = String(item || '').trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
      if (out.length >= maxItems) break;
    }
  }
  return out;
}

function mapSessionRow(row: Record<string, unknown>): AssistantSession {
  return {
    id: String(row.id),
    title: String(row.title || 'Assistant Session'),
    permission_level: normalizePermission(row.permission_level, 'suggest'),
    provider: normalizeProvider(row.provider, 'ollama'),
    scoped_project_ids: sanitizeStringArray(parseJsonSafe(row.scoped_project_ids_json, [])),
    scoped_conversation_ids: sanitizeStringArray(parseJsonSafe(row.scoped_conversation_ids_json, [])),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

function mapMessageRow(row: Record<string, unknown>): AssistantMessage {
  const roleRaw = String(row.role || 'assistant');
  const role: AssistantMessage['role'] =
    roleRaw === 'user' || roleRaw === 'system' ? roleRaw : 'assistant';
  return {
    id: String(row.id),
    session_id: String(row.session_id),
    role,
    content: String(row.content || ''),
    activity_id: row.activity_id ? String(row.activity_id) : null,
    created_at: Number(row.created_at),
  };
}

function mapActivityRow(row: Record<string, unknown>): AssistantActivity {
  const kindRaw = String(row.action_kind || 'read_analysis') as AssistantActionKind;
  const actionKind: AssistantActionKind = VALID_ACTION_KINDS.has(kindRaw)
    ? kindRaw
    : 'read_analysis';
  const parsedProposal = parseJsonSafe<AssistantProposal | null>(row.proposal_json, null);
  const proposal =
    parsedProposal && typeof parsedProposal === 'object' && parsedProposal.summary
      ? parsedProposal
      : null;

  return {
    id: String(row.id),
    session_id: String(row.session_id),
    user_instruction: String(row.user_instruction || ''),
    ai_interpretation: String(row.ai_interpretation || ''),
    explanation: String(row.explanation || ''),
    permission_level: normalizePermission(row.permission_level, 'suggest'),
    action_kind: actionKind,
    proposal,
    status: String(row.status || 'completed') as AssistantActivityStatus,
    requires_destructive_confirm: Number(row.requires_destructive_confirm || 0) === 1,
    actual_changes: parseJsonSafe<AssistantActualChange[]>(row.actual_changes_json, []),
    undoable: Number(row.undoable || 0) === 1,
    execution_result: String(row.execution_result || ''),
    model_used: row.model_used ? String(row.model_used) : null,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

export function listAssistantSessions(): AssistantSession[] {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM assistant_sessions ORDER BY updated_at DESC LIMIT 50')
    .all() as Array<Record<string, unknown>>;
  return rows.map(mapSessionRow);
}

export function createAssistantSession(params?: {
  title?: string;
  permission_level?: AssistantPermissionLevel;
  provider?: AiProviderType | 'custom_openai';
  scoped_project_ids?: string[];
  scoped_conversation_ids?: string[];
}): AssistantSession {
  const db = getDb();
  const now = Date.now();
  const id = crypto.randomUUID();
  const title = String(params?.title || '').trim() || 'New Instruction Session';
  const permissionLevel = normalizePermission(params?.permission_level, 'suggest');
  const settingsRows = db.prepare('SELECT key, value FROM settings').all() as Array<{
    key: string;
    value: string;
  }>;
  const settingsMap: Record<string, string> = {};
  for (const r of settingsRows) settingsMap[r.key] = r.value;

  const fallbackProvider: AiProviderType =
    settingsMap.ai_provider === 'openai_compatible'
      ? 'openai_compatible'
      : settingsMap.ai_provider === 'gemini'
      ? 'gemini'
      : settingsMap.ai_ollama_chat_model
      ? 'ollama'
      : settingsMap.ai_openai_url || settingsMap.custom_llm_endpoint
      ? 'openai_compatible'
      : 'ollama';

  const provider = normalizeProvider(params?.provider, fallbackProvider);
  const projectIds = sanitizeStringArray(params?.scoped_project_ids);
  const conversationIds = sanitizeStringArray(params?.scoped_conversation_ids);

  db.prepare(
    `INSERT INTO assistant_sessions (
       id, title, permission_level, provider,
       scoped_project_ids_json, scoped_conversation_ids_json,
       created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    title,
    permissionLevel,
    provider,
    JSON.stringify(projectIds),
    JSON.stringify(conversationIds),
    now,
    now
  );

  const row = db.prepare('SELECT * FROM assistant_sessions WHERE id = ?').get(id) as Record<
    string,
    unknown
  >;
  return mapSessionRow(row);
}

export function getAssistantSessionDetail(sessionId: string): AssistantSessionDetail | null {
  const db = getDb();
  const sRow = db
    .prepare('SELECT * FROM assistant_sessions WHERE id = ?')
    .get(sessionId) as Record<string, unknown> | undefined;
  if (!sRow) return null;

  const msgRows = db
    .prepare('SELECT * FROM assistant_messages WHERE session_id = ? ORDER BY created_at ASC')
    .all(sessionId) as Array<Record<string, unknown>>;
  const actRows = db
    .prepare('SELECT * FROM assistant_activities WHERE session_id = ? ORDER BY created_at DESC LIMIT 100')
    .all(sessionId) as Array<Record<string, unknown>>;

  return {
    session: mapSessionRow(sRow),
    messages: msgRows.map(mapMessageRow),
    activities: actRows.map(mapActivityRow),
  };
}

export function updateAssistantSession(
  sessionId: string,
  patch: {
    title?: string;
    permission_level?: AssistantPermissionLevel;
    provider?: AiProviderType | 'custom_openai';
    scoped_project_ids?: string[];
    scoped_conversation_ids?: string[];
  }
): AssistantSession | null {
  const db = getDb();
  const existing = db
    .prepare('SELECT * FROM assistant_sessions WHERE id = ?')
    .get(sessionId) as Record<string, unknown> | undefined;
  if (!existing) return null;

  const current = mapSessionRow(existing);
  const now = Date.now();

  const nextTitle =
    patch.title !== undefined ? String(patch.title).trim() || current.title : current.title;
  const nextPerm =
    patch.permission_level !== undefined
      ? normalizePermission(patch.permission_level, current.permission_level)
      : current.permission_level;
  const nextProvider =
    patch.provider !== undefined
      ? normalizeProvider(patch.provider, current.provider)
      : current.provider;
  const nextProjIds =
    patch.scoped_project_ids !== undefined
      ? sanitizeStringArray(patch.scoped_project_ids)
      : current.scoped_project_ids;
  const nextConvIds =
    patch.scoped_conversation_ids !== undefined
      ? sanitizeStringArray(patch.scoped_conversation_ids)
      : current.scoped_conversation_ids;

  db.prepare(
    `UPDATE assistant_sessions
     SET title = ?, permission_level = ?, provider = ?,
         scoped_project_ids_json = ?, scoped_conversation_ids_json = ?,
         updated_at = ?
     WHERE id = ?`
  ).run(
    nextTitle,
    nextPerm,
    nextProvider,
    JSON.stringify(nextProjIds),
    JSON.stringify(nextConvIds),
    now,
    sessionId
  );

  const updated = db
    .prepare('SELECT * FROM assistant_sessions WHERE id = ?')
    .get(sessionId) as Record<string, unknown>;
  return mapSessionRow(updated);
}

export function deleteAssistantSession(sessionId: string): boolean {
  const db = getDb();
  const info = db.prepare('DELETE FROM assistant_sessions WHERE id = ?').run(sessionId);
  return Number(info.changes || 0) > 0;
}

export function listAssistantActivities(sessionId?: string, limit = 100): AssistantActivity[] {
  const db = getDb();
  const boundedLimit = Math.max(1, Math.min(250, Number(limit) || 100));
  const rows = sessionId
    ? (db
        .prepare(
          'SELECT * FROM assistant_activities WHERE session_id = ? ORDER BY created_at DESC LIMIT ?'
        )
        .all(sessionId, boundedLimit) as Array<Record<string, unknown>>)
    : (db
        .prepare('SELECT * FROM assistant_activities ORDER BY created_at DESC LIMIT ?')
        .all(boundedLimit) as Array<Record<string, unknown>>);
  return rows.map(mapActivityRow);
}

export function cancelAssistantRequest(requestId: string, profileId?: string): boolean {
  const cleanId = String(requestId || '').trim();
  if (!cleanId) return false;
  const pid = profileId || getCurrentProfileId();
  const key = makeRequestKey(pid, cleanId);
  const controller = activeRequests.get(key);
  if (!controller) return false;
  try {
    controller.abort();
  } catch {
    // ignore
  }
  activeRequests.delete(key);
  return true;
}

interface ScopedConvSummary {
  id: string;
  title: string;
  source: string;
  project_id: string | null;
  project_name: string | null;
  folder_id: string | null;
  folder_name: string | null;
  is_favorite: number;
  is_archived: number;
  is_trashed: number;
  message_count: number;
  updated_at: number;
  tags: string[];
  excerpt?: string;
}

function loadConversationSummariesByIds(
  db: DatabaseSync,
  ids: string[],
  includeExcerpts: boolean
): ScopedConvSummary[] {
  if (ids.length === 0) return [];
  const clean = sanitizeStringArray(ids, 40);
  if (clean.length === 0) return [];
  const placeholders = clean.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT c.id, c.title, c.source, c.project_id, p.name as project_name,
              c.folder_id, f.name as folder_name, c.is_favorite, c.is_archived,
              c.is_trashed, c.message_count, c.updated_at
       FROM conversations c
       LEFT JOIN projects p ON c.project_id = p.id
       LEFT JOIN folders f ON c.folder_id = f.id
       WHERE c.id IN (${placeholders}) AND c.merged_into_id IS NULL
       ORDER BY c.updated_at DESC`
    )
    .all(...clean) as Array<Record<string, unknown>>;

  const tagStmt = db.prepare(
    `SELECT t.name FROM tags t
     JOIN conversation_tags ct ON t.id = ct.tag_id
     WHERE ct.conversation_id = ?
     ORDER BY t.name COLLATE NOCASE ASC`
  );
  const msgStmt = db.prepare(
    `SELECT role, content FROM messages
     WHERE conversation_id = ? AND is_active_branch = 1
     ORDER BY sequence_order ASC LIMIT 4`
  );

  return rows.map((r) => {
    const id = String(r.id);
    const tagRows = tagStmt.all(id) as Array<{ name: string }>;
    let excerpt: string | undefined;
    if (includeExcerpts) {
      const msgs = msgStmt.all(id) as Array<{ role: string; content: string }>;
      excerpt = msgs
        .map((m) => `[${m.role}]: ${String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 240)}`)
        .join(' | ')
        .slice(0, 850);
    }
    return {
      id,
      title: String(r.title),
      source: String(r.source),
      project_id: r.project_id ? String(r.project_id) : null,
      project_name: r.project_name ? String(r.project_name) : null,
      folder_id: r.folder_id ? String(r.folder_id) : null,
      folder_name: r.folder_name ? String(r.folder_name) : null,
      is_favorite: Number(r.is_favorite || 0),
      is_archived: Number(r.is_archived || 0),
      is_trashed: Number(r.is_trashed || 0),
      message_count: Number(r.message_count || 0),
      updated_at: Number(r.updated_at),
      tags: tagRows.map((t) => t.name),
      excerpt,
    };
  });
}

function searchMetadataCandidatesForInstruction(
  db: DatabaseSync,
  instruction: string,
  scopedProjectIds: string[]
): ScopedConvSummary[] {
  const lower = instruction.toLowerCase();
  const wantsSearch =
    /\b(find|search|affect|affected|mistake|which conversations|all conversations|list conversations|look up|lookup|locate|about|matching)\b/.test(
      lower
    );
  if (!wantsSearch) return [];

  // Extract quoted phrase or meaningful non-stopword search tokens
  const quoted = Array.from(instruction.matchAll(/"([^"]{2,60})"/g)).map((m) => m[1].trim());
  const stopWords = new Set([
    'find',
    'search',
    'all',
    'conversations',
    'conversation',
    'chats',
    'chat',
    'affected',
    'mistake',
    'error',
    'this',
    'that',
    'the',
    'with',
    'about',
    'from',
    'into',
    'project',
    'projects',
    'folder',
    'please',
    'show',
    'explain',
    'move',
    'undo',
    'previous',
    'changes',
    'change',
    'which',
    'where',
    'what',
    'were',
    'have',
    'been',
    'made',
    'your',
  ]);
  const tokens = instruction
    .replace(/[^\p{L}\p{N}\s_-]/gu, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !stopWords.has(t.toLowerCase()));

  const terms = [...quoted, ...tokens].slice(0, 4);
  if (terms.length === 0) return [];

  const matchedIds = new Set<string>();
  const projectFilterSql =
    scopedProjectIds.length > 0
      ? ` AND c.project_id IN (${scopedProjectIds.map(() => '?').join(',')})`
      : '';

  for (const term of terms) {
    const likeTerm = `%${term}%`;
    const titleRows = db
      .prepare(
        `SELECT c.id FROM conversations c
         LEFT JOIN projects p ON c.project_id = p.id
         WHERE c.merged_into_id IS NULL
           AND (LOWER(c.title) LIKE LOWER(?) OR LOWER(COALESCE(p.name, '')) LIKE LOWER(?))
           ${projectFilterSql}
         ORDER BY c.updated_at DESC
         LIMIT 15`
      )
      .all(likeTerm, likeTerm, ...scopedProjectIds) as Array<{ id: string }>;
    for (const r of titleRows) matchedIds.add(r.id);

    const fts = sanitizeFtsQuery(term);
    if (fts) {
      try {
        const ftsRows = db
          .prepare(
            `SELECT DISTINCT c.id FROM fts_messages fm
             JOIN conversations c ON fm.conversation_id = c.id
             WHERE fts_messages MATCH ? AND c.merged_into_id IS NULL
               ${projectFilterSql}
             LIMIT 15`
          )
          .all(fts, ...scopedProjectIds) as Array<{ id: string }>;
        for (const r of ftsRows) matchedIds.add(r.id);
      } catch {
        // ignore FTS syntax edge cases
      }
    }
  }

  return loadConversationSummariesByIds(db, Array.from(matchedIds).slice(0, 20), false);
}

function extractJsonObjectFromText(raw: string): Record<string, unknown> | null {
  const text = String(raw || '').trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // continue
  }
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    try {
      const parsed = JSON.parse(fence[1].trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // continue
    }
  }
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last > first) {
    try {
      const parsed = JSON.parse(text.slice(first, last + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function findMatchingProject(
  db: DatabaseSync,
  rawId?: unknown,
  rawName?: unknown
): { id: string; name: string } | null {
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  if (id) {
    const byId = db.prepare('SELECT id, name FROM projects WHERE id = ?').get(id) as
      | { id: string; name: string }
      | undefined;
    if (byId) return byId;
  }
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (name) {
    const byName = db
      .prepare('SELECT id, name FROM projects WHERE LOWER(name) = LOWER(?)')
      .get(name) as { id: string; name: string } | undefined;
    if (byName) return byName;
  }
  return null;
}

function findMatchingFolder(
  db: DatabaseSync,
  rawId?: unknown,
  rawName?: unknown
): { id: string; name: string } | null {
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  if (id) {
    const byId = db.prepare('SELECT id, name FROM folders WHERE id = ?').get(id) as
      | { id: string; name: string }
      | undefined;
    if (byId) return byId;
  }
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (name) {
    const byName = db
      .prepare('SELECT id, name FROM folders WHERE LOWER(name) = LOWER(?)')
      .get(name) as { id: string; name: string } | undefined;
    if (byName) return byName;
  }
  return null;
}

function buildValidatedProposal(params: {
  db: DatabaseSync;
  rawAction: Record<string, unknown>;
  permittedConvIds: Set<string>;
  scopedProjectIds: Set<string>;
  recentActivities: AssistantActivity[];
}): { proposal: AssistantProposal | null; warningNote: string | null } {
  const { db, rawAction, permittedConvIds, scopedProjectIds, recentActivities } = params;
  const rawKind = String(rawAction.kind || 'none').trim() as AssistantActionKind;
  if (!VALID_ACTION_KINDS.has(rawKind) || rawKind === 'none' || rawKind === 'read_analysis') {
    return { proposal: null, warningNote: null };
  }

  // Undo activity proposal
  if (rawKind === 'undo_activity') {
    const requestedId =
      typeof rawAction.undo_activity_id === 'string' ? rawAction.undo_activity_id.trim() : '';
    const target =
      (requestedId
        ? recentActivities.find((a) => a.id === requestedId && a.undoable && a.status === 'executed')
        : null) ||
      recentActivities.find((a) => a.undoable && a.status === 'executed') ||
      (() => {
        const row = db
          .prepare(
            "SELECT * FROM assistant_activities WHERE undoable = 1 AND status = 'executed' ORDER BY created_at DESC LIMIT 1"
          )
          .get() as Record<string, unknown> | undefined;
        return row ? mapActivityRow(row) : null;
      })();

    if (!target) {
      return {
        proposal: null,
        warningNote: 'There is no reversible AI action currently available to undo.',
      };
    }

    const items: AssistantProposalItem[] =
      target.actual_changes.length > 0
        ? target.actual_changes.map((c) => ({
            kind: c.kind,
            id: c.id,
            title: c.title,
            before_value: c.detail,
            after_value: 'Restore prior saved state',
          }))
        : [
            {
              kind: 'activity',
              id: target.id,
              title: target.ai_interpretation || target.user_instruction,
              before_value: target.execution_result || 'Applied',
              after_value: 'Restore prior saved state',
            },
          ];

    return {
      proposal: {
        action_kind: 'undo_activity',
        summary: `Undo previous AI action: "${target.proposal?.summary || target.ai_interpretation || target.user_instruction}"`,
        affected_items: items,
        requires_destructive_confirm: items.length > 1,
        destructive_warning:
          items.length > 1
            ? `This will restore prior values across ${items.length} items.`
            : undefined,
        undoable_preview: false,
        payload: { target_activity_id: target.id },
      },
      warningNote: null,
    };
  }

  // Project-only actions
  if (rawKind === 'create_project') {
    const projectName = String(rawAction.target_project_name || '').trim();
    if (!projectName) {
      return { proposal: null, warningNote: 'No valid Project name was provided to create.' };
    }
    const existing = findMatchingProject(db, undefined, projectName);
    if (existing) {
      return {
        proposal: null,
        warningNote: `Project "${existing.name}" already exists in this profile.`,
      };
    }
    return {
      proposal: {
        action_kind: 'create_project',
        summary: `Create new Project "${projectName}"`,
        affected_items: [
          {
            kind: 'project',
            id: 'new',
            title: projectName,
            before_value: 'Does not exist',
            after_value: `Create Project "${projectName}"`,
          },
        ],
        requires_destructive_confirm: false,
        undoable_preview: true,
        payload: { project_name: projectName },
      },
      warningNote: null,
    };
  }

  if (rawKind === 'rename_project') {
    const targetProj = findMatchingProject(
      db,
      rawAction.target_project_id,
      rawAction.target_project_name
    );
    const newTitle = String(rawAction.new_title || '').trim();
    if (!targetProj || !newTitle) {
      return {
        proposal: null,
        warningNote: 'Could not identify an existing Project and a valid new name.',
      };
    }
    if (scopedProjectIds.size > 0 && !scopedProjectIds.has(targetProj.id)) {
      return {
        proposal: null,
        warningNote: `Project "${targetProj.name}" is outside your currently selected context scope.`,
      };
    }
    return {
      proposal: {
        action_kind: 'rename_project',
        summary: `Rename Project "${targetProj.name}" to "${newTitle}"`,
        affected_items: [
          {
            kind: 'project',
            id: targetProj.id,
            title: targetProj.name,
            before_value: targetProj.name,
            after_value: newTitle,
          },
        ],
        requires_destructive_confirm: false,
        undoable_preview: true,
        payload: { project_id: targetProj.id, new_name: newTitle },
      },
      warningNote: null,
    };
  }

  // Conversation-targeting actions
  const rawConvIds = sanitizeStringArray(rawAction.target_conversation_ids, 50);
  const validConvIds = rawConvIds.filter((id) => {
    if (permittedConvIds.size > 0) return permittedConvIds.has(id);
    return false;
  });

  if (validConvIds.length === 0) {
    return {
      proposal: null,
      warningNote:
        permittedConvIds.size === 0
          ? 'No conversations are currently in your selected Context Scope. Select one or more conversations or Projects in the Context Scope panel before requesting edits.'
          : 'No valid in-scope conversations matched the requested target IDs.',
    };
  }

  const placeholders = validConvIds.map(() => '?').join(',');
  const convRows = db
    .prepare(
      `SELECT c.id, c.title, c.project_id, p.name as project_name,
              c.folder_id, f.name as folder_name, c.is_favorite, c.is_archived,
              c.is_trashed, c.merged_into_id
       FROM conversations c
       LEFT JOIN projects p ON c.project_id = p.id
       LEFT JOIN folders f ON c.folder_id = f.id
       WHERE c.id IN (${placeholders}) AND c.merged_into_id IS NULL`
    )
    .all(...validConvIds) as Array<Record<string, unknown>>;

  const eligibleRows = convRows.filter((r) => {
    if (rawKind === 'restore_from_trash' || rawKind === 'permanent_delete') return true;
    return Number(r.is_trashed || 0) === 0;
  });

  if (eligibleRows.length === 0) {
    return {
      proposal: null,
      warningNote: 'Selected conversations are not eligible for this action (for example, already in Trash or merged).',
    };
  }

  if (rawKind === 'assign_project') {
    const rawName =
      typeof rawAction.target_project_name === 'string' ? rawAction.target_project_name.trim() : '';
    const rawId =
      typeof rawAction.target_project_id === 'string' ? rawAction.target_project_id.trim() : '';
    const isUnassign =
      (!rawName && !rawId) ||
      ['none', 'null', 'unclassified', 'uncategorized', '__unclassified__'].includes(
        rawName.toLowerCase()
      );
    const matchedProj = isUnassign ? null : findMatchingProject(db, rawId, rawName);
    const targetLabel = isUnassign
      ? 'Unclassified (No Project)'
      : matchedProj
      ? matchedProj.name
      : rawName;

    if (!isUnassign && !targetLabel) {
      return { proposal: null, warningNote: 'Specify a target Project name or Unclassified.' };
    }

    const items: AssistantProposalItem[] = eligibleRows.map((r) => ({
      kind: 'conversation',
      id: String(r.id),
      title: String(r.title),
      before_value: r.project_name ? String(r.project_name) : 'Unclassified',
      after_value: matchedProj
        ? matchedProj.name
        : isUnassign
        ? 'Unclassified'
        : `${targetLabel} (Create new project)`,
    }));

    const isBulk = items.length > 1;
    return {
      proposal: {
        action_kind: 'assign_project',
        summary: isUnassign
          ? `Remove Project assignment on ${items.length} conversation${items.length === 1 ? '' : 's'}`
          : `Assign ${items.length} conversation${items.length === 1 ? '' : 's'} to Project "${targetLabel}"`,
        affected_items: items,
        requires_destructive_confirm: isBulk,
        destructive_warning: isBulk
          ? `Bulk modification affecting ${items.length} conversations. Original messages and folders will not be altered.`
          : undefined,
        undoable_preview: true,
        payload: {
          conversation_ids: eligibleRows.map((r) => String(r.id)),
          target_project_id: matchedProj ? matchedProj.id : null,
          target_project_name: isUnassign ? null : matchedProj ? matchedProj.name : targetLabel,
        },
      },
      warningNote: null,
    };
  }

  if (rawKind === 'assign_folder') {
    const rawName =
      typeof rawAction.target_folder_name === 'string' ? rawAction.target_folder_name.trim() : '';
    const rawId =
      typeof rawAction.target_folder_id === 'string' ? rawAction.target_folder_id.trim() : '';
    const isClear = !rawName && !rawId;
    const matchedFolder = isClear ? null : findMatchingFolder(db, rawId, rawName);
    if (!isClear && !matchedFolder) {
      return {
        proposal: null,
        warningNote: `Folder "${rawName || rawId}" was not found. Create the folder first or choose an existing folder.`,
      };
    }

    const items: AssistantProposalItem[] = eligibleRows.map((r) => ({
      kind: 'conversation',
      id: String(r.id),
      title: String(r.title),
      before_value: r.folder_name ? String(r.folder_name) : 'No Folder',
      after_value: matchedFolder ? matchedFolder.name : 'No Folder',
    }));

    return {
      proposal: {
        action_kind: 'assign_folder',
        summary: matchedFolder
          ? `Move ${items.length} conversation${items.length === 1 ? '' : 's'} to Folder "${matchedFolder.name}"`
          : `Clear Folder assignment on ${items.length} conversation${items.length === 1 ? '' : 's'}`,
        affected_items: items,
        requires_destructive_confirm: items.length > 1,
        destructive_warning:
          items.length > 1 ? `Bulk folder update affecting ${items.length} conversations.` : undefined,
        undoable_preview: true,
        payload: {
          conversation_ids: eligibleRows.map((r) => String(r.id)),
          target_folder_id: matchedFolder ? matchedFolder.id : null,
        },
      },
      warningNote: null,
    };
  }

  if (rawKind === 'rename_conversation') {
    const newTitle = String(rawAction.new_title || '').trim();
    if (!newTitle) {
      return { proposal: null, warningNote: 'New conversation title cannot be empty.' };
    }
    if (eligibleRows.length > 1) {
      return {
        proposal: null,
        warningNote: 'Renaming applies to one conversation at a time so distinct titles are preserved.',
      };
    }
    const r = eligibleRows[0];
    return {
      proposal: {
        action_kind: 'rename_conversation',
        summary: `Rename conversation "${String(r.title)}" to "${newTitle}" (messages remain untouched)`,
        affected_items: [
          {
            kind: 'conversation',
            id: String(r.id),
            title: String(r.title),
            before_value: String(r.title),
            after_value: newTitle,
          },
        ],
        requires_destructive_confirm: false,
        undoable_preview: true,
        payload: {
          conversation_id: String(r.id),
          new_title: newTitle,
        },
      },
      warningNote: null,
    };
  }

  if (rawKind === 'add_tags' || rawKind === 'remove_tags') {
    const tagNames = sanitizeStringArray(rawAction.tag_names, 20)
      .map((t) => t.replace(/^#+/, '').trim())
      .filter(Boolean);
    if (tagNames.length === 0) {
      return { proposal: null, warningNote: 'Provide at least one valid tag name.' };
    }
    const items: AssistantProposalItem[] = eligibleRows.map((r) => ({
      kind: 'conversation',
      id: String(r.id),
      title: String(r.title),
      before_value: rawKind === 'add_tags' ? 'Current tags' : `Remove #${tagNames.join(', #')}`,
      after_value: rawKind === 'add_tags' ? `Add #${tagNames.join(', #')}` : 'Tags removed',
    }));
    return {
      proposal: {
        action_kind: rawKind,
        summary: `${rawKind === 'add_tags' ? 'Add' : 'Remove'} tag(s) ${tagNames.map((t) => `#${t}`).join(', ')} on ${items.length} conversation${items.length === 1 ? '' : 's'}`,
        affected_items: items,
        requires_destructive_confirm: items.length > 1,
        destructive_warning:
          items.length > 1 ? `Bulk tag update affecting ${items.length} conversations.` : undefined,
        undoable_preview: true,
        payload: {
          conversation_ids: eligibleRows.map((r) => String(r.id)),
          tag_names: tagNames,
        },
      },
      warningNote: null,
    };
  }

  if (rawKind === 'set_favorite' || rawKind === 'set_archived') {
    const val = Boolean(rawAction.value);
    const items: AssistantProposalItem[] = eligibleRows.map((r) => ({
      kind: 'conversation',
      id: String(r.id),
      title: String(r.title),
      before_value:
        rawKind === 'set_favorite'
          ? Number(r.is_favorite || 0) === 1
            ? 'Favorited'
            : 'Not Favorited'
          : Number(r.is_archived || 0) === 1
          ? 'Archived'
          : 'Active',
      after_value:
        rawKind === 'set_favorite'
          ? val
            ? 'Favorited'
            : 'Not Favorited'
          : val
          ? 'Archived'
          : 'Active',
    }));

    return {
      proposal: {
        action_kind: rawKind,
        summary:
          rawKind === 'set_favorite'
            ? `${val ? 'Mark' : 'Unmark'} ${items.length} conversation${items.length === 1 ? '' : 's'} as Favorite`
            : `${val ? 'Archive' : 'Unarchive'} ${items.length} conversation${items.length === 1 ? '' : 's'}`,
        affected_items: items,
        requires_destructive_confirm: items.length > 1,
        destructive_warning:
          items.length > 1 ? `Bulk status change affecting ${items.length} conversations.` : undefined,
        undoable_preview: true,
        payload: {
          conversation_ids: eligibleRows.map((r) => String(r.id)),
          value: val,
        },
      },
      warningNote: null,
    };
  }

  if (rawKind === 'move_to_trash' || rawKind === 'restore_from_trash') {
    const isTrash = rawKind === 'move_to_trash';
    const items: AssistantProposalItem[] = eligibleRows.map((r) => ({
      kind: 'conversation',
      id: String(r.id),
      title: String(r.title),
      before_value: Number(r.is_trashed || 0) === 1 ? 'In Trash' : 'Active Archive',
      after_value: isTrash ? 'Move to Trash' : 'Restore to Archive',
    }));

    return {
      proposal: {
        action_kind: rawKind,
        summary: isTrash
          ? `Move ${items.length} conversation${items.length === 1 ? '' : 's'} to Trash`
          : `Restore ${items.length} conversation${items.length === 1 ? '' : 's'} from Trash`,
        affected_items: items,
        requires_destructive_confirm: isTrash || items.length > 1,
        destructive_warning: isTrash
          ? `Moves ${items.length} conversation(s) into Trash. You can restore them or undo this action later.`
          : `Bulk restore affecting ${items.length} conversations.`,
        undoable_preview: true,
        payload: {
          conversation_ids: eligibleRows.map((r) => String(r.id)),
        },
      },
      warningNote: null,
    };
  }

  if (rawKind === 'true_merge') {
    if (eligibleRows.length < 2) {
      return {
        proposal: null,
        warningNote: 'True Merge requires at least 2 distinct active conversations.',
      };
    }
    const mergeTitle =
      String(rawAction.new_title || '').trim() ||
      `${String(eligibleRows[0].title)} (Merged)`;
    const items: AssistantProposalItem[] = eligibleRows.map((r) => ({
      kind: 'conversation',
      id: String(r.id),
      title: String(r.title),
      before_value: 'Separate conversation',
      after_value: `Merged into "${mergeTitle}" (reversible via Unmerge)`,
    }));

    return {
      proposal: {
        action_kind: 'true_merge',
        summary: `True Merge ${items.length} conversations into "${mergeTitle}"`,
        affected_items: items,
        requires_destructive_confirm: true,
        destructive_warning:
          'True Merge physically combines the selected conversations into a single archive record (hidden originals are backed up for lossless Undo / Unmerge).',
        undoable_preview: true,
        payload: {
          conversation_ids: eligibleRows.map((r) => String(r.id)),
          title: mergeTitle,
        },
      },
      warningNote: null,
    };
  }

  if (rawKind === 'permanent_delete') {
    const items: AssistantProposalItem[] = eligibleRows.map((r) => ({
      kind: 'conversation',
      id: String(r.id),
      title: String(r.title),
      before_value: Number(r.is_trashed || 0) === 1 ? 'In Trash' : 'Active Archive',
      after_value: 'PERMANENTLY DELETED (Cannot be undone)',
    }));
    return {
      proposal: {
        action_kind: 'permanent_delete',
        summary: `Permanently delete ${items.length} conversation${items.length === 1 ? '' : 's'}`,
        affected_items: items,
        requires_destructive_confirm: true,
        destructive_warning:
          'IRREVERSIBLE ACTION: Permanently deletes conversations, messages, raw JSON, and attachment files from disk. This action CANNOT be undone.',
        undoable_preview: false,
        payload: {
          conversation_ids: eligibleRows.map((r) => String(r.id)),
        },
      },
      warningNote: null,
    };
  }

  return { proposal: null, warningNote: null };
}

function executeUndoSnapshot(
  db: DatabaseSync,
  activityRow: AssistantActivity,
  rawSnapshot: Record<string, unknown>
): { changes: AssistantActualChange[]; summary: string } {
  const snapType = String(rawSnapshot.type || '');
  const now = Date.now();
  const changes: AssistantActualChange[] = [];

  if (snapType === 'true_merge') {
    const trueMergeId = String(rawSnapshot.true_merge_id || '');
    if (!trueMergeId) throw new Error('Missing True Merge identifier in undo snapshot.');
    const res = unmergeTrueMerge(trueMergeId);
    for (const cid of res.restored_conversation_ids) {
      const c = db.prepare('SELECT title FROM conversations WHERE id = ?').get(cid) as
        | { title?: string }
        | undefined;
      changes.push({
        kind: 'conversation',
        id: cid,
        title: c?.title || cid,
        detail: 'Restored original conversation via Unmerge',
      });
    }
    return {
      changes,
      summary: `Restored ${res.restored_conversation_ids.length} original conversation(s) from True Merge.`,
    };
  }

  runTransaction(db, () => {
    if (snapType === 'assign_project') {
      const prevItems = (rawSnapshot.prev_items as Array<{ id: string; prev_project_id: string | null }>) || [];
      const stmt = db.prepare('UPDATE conversations SET project_id = ? WHERE id = ?');
      for (const item of prevItems) {
        stmt.run(item.prev_project_id || null, item.id);
        const c = db.prepare('SELECT title FROM conversations WHERE id = ?').get(item.id) as
          | { title?: string }
          | undefined;
        changes.push({
          kind: 'conversation',
          id: item.id,
          title: c?.title || item.id,
          detail: 'Restored previous Project assignment',
        });
      }
      const createdProjId = rawSnapshot.created_project_id
        ? String(rawSnapshot.created_project_id)
        : null;
      if (createdProjId) {
        const remaining = db
          .prepare('SELECT COUNT(*) as c FROM conversations WHERE project_id = ?')
          .get(createdProjId) as { c: number };
        if (Number(remaining.c) === 0) {
          db.prepare('DELETE FROM projects WHERE id = ?').run(createdProjId);
        }
      }
    } else if (snapType === 'assign_folder') {
      const prevItems = (rawSnapshot.prev_items as Array<{ id: string; prev_folder_id: string | null }>) || [];
      const stmt = db.prepare('UPDATE conversations SET folder_id = ? WHERE id = ?');
      for (const item of prevItems) {
        stmt.run(item.prev_folder_id || null, item.id);
        const c = db.prepare('SELECT title FROM conversations WHERE id = ?').get(item.id) as
          | { title?: string }
          | undefined;
        changes.push({
          kind: 'conversation',
          id: item.id,
          title: c?.title || item.id,
          detail: 'Restored previous Folder assignment',
        });
      }
    } else if (snapType === 'rename_conversation') {
      const prevItems =
        (rawSnapshot.prev_items as Array<{ id: string; prev_title: string; prev_updated_at: number }>) ||
        [];
      const stmt = db.prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?');
      for (const item of prevItems) {
        stmt.run(item.prev_title, item.prev_updated_at || now, item.id);
        syncConversationFts(db, item.id);
        changes.push({
          kind: 'conversation',
          id: item.id,
          title: item.prev_title,
          detail: `Restored title to "${item.prev_title}"`,
        });
      }
    } else if (snapType === 'add_tags') {
      const addedLinks =
        (rawSnapshot.added_links as Array<{ conversation_id: string; tag_id: string }>) || [];
      const delLink = db.prepare(
        'DELETE FROM conversation_tags WHERE conversation_id = ? AND tag_id = ?'
      );
      for (const link of addedLinks) {
        delLink.run(link.conversation_id, link.tag_id);
        changes.push({
          kind: 'conversation',
          id: link.conversation_id,
          title: link.conversation_id,
          detail: 'Removed tag added by AI Assistant',
        });
      }
      const createdTagIds = (rawSnapshot.created_tag_ids as string[]) || [];
      for (const tid of createdTagIds) {
        const cnt = db
          .prepare('SELECT COUNT(*) as c FROM conversation_tags WHERE tag_id = ?')
          .get(tid) as { c: number };
        if (Number(cnt.c) === 0) {
          db.prepare('DELETE FROM tags WHERE id = ?').run(tid);
        }
      }
    } else if (snapType === 'remove_tags') {
      const removedLinks =
        (rawSnapshot.removed_links as Array<{ conversation_id: string; tag_id: string }>) || [];
      const insLink = db.prepare(
        'INSERT OR IGNORE INTO conversation_tags (conversation_id, tag_id) VALUES (?, ?)'
      );
      for (const link of removedLinks) {
        insLink.run(link.conversation_id, link.tag_id);
        changes.push({
          kind: 'conversation',
          id: link.conversation_id,
          title: link.conversation_id,
          detail: 'Restored removed tag',
        });
      }
    } else if (snapType === 'set_favorite') {
      const prevItems =
        (rawSnapshot.prev_items as Array<{ id: string; prev_is_favorite: number }>) || [];
      const stmt = db.prepare('UPDATE conversations SET is_favorite = ? WHERE id = ?');
      for (const item of prevItems) {
        stmt.run(item.prev_is_favorite ? 1 : 0, item.id);
        changes.push({
          kind: 'conversation',
          id: item.id,
          title: item.id,
          detail: 'Restored favorite state',
        });
      }
    } else if (snapType === 'set_archived') {
      const prevItems =
        (rawSnapshot.prev_items as Array<{ id: string; prev_is_archived: number }>) || [];
      const stmt = db.prepare('UPDATE conversations SET is_archived = ? WHERE id = ?');
      for (const item of prevItems) {
        stmt.run(item.prev_is_archived ? 1 : 0, item.id);
        changes.push({
          kind: 'conversation',
          id: item.id,
          title: item.id,
          detail: 'Restored archive state',
        });
      }
    } else if (snapType === 'trash_state') {
      const prevItems =
        (rawSnapshot.prev_items as Array<{
          id: string;
          prev_is_trashed: number;
          prev_trashed_at: number | null;
        }>) || [];
      const stmt = db.prepare(
        'UPDATE conversations SET is_trashed = ?, trashed_at = ? WHERE id = ?'
      );
      for (const item of prevItems) {
        stmt.run(item.prev_is_trashed ? 1 : 0, item.prev_trashed_at ?? null, item.id);
        changes.push({
          kind: 'conversation',
          id: item.id,
          title: item.id,
          detail: item.prev_is_trashed ? 'Returned to Trash' : 'Restored out of Trash',
        });
      }
    } else if (snapType === 'create_project') {
      const projectId = String(rawSnapshot.project_id || '');
      if (projectId) {
        db.prepare('UPDATE conversations SET project_id = NULL WHERE project_id = ?').run(
          projectId
        );
        db.prepare('UPDATE folders SET project_id = NULL WHERE project_id = ?').run(projectId);
        db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
        changes.push({
          kind: 'project',
          id: projectId,
          title: projectId,
          detail: 'Removed created project',
        });
      }
    } else if (snapType === 'rename_project') {
      const projectId = String(rawSnapshot.project_id || '');
      const prevName = String(rawSnapshot.prev_name || '');
      const prevUpdatedAt = Number(rawSnapshot.prev_updated_at || now);
      if (projectId && prevName) {
        db.prepare('UPDATE projects SET name = ?, updated_at = ? WHERE id = ?').run(
          prevName,
          prevUpdatedAt,
          projectId
        );
        changes.push({
          kind: 'project',
          id: projectId,
          title: prevName,
          detail: `Restored project name to "${prevName}"`,
        });
      }
    } else {
      throw new Error(`Unsupported undo snapshot type for activity ${activityRow.id}.`);
    }
  });

  return {
    changes,
    summary: `Undid "${activityRow.proposal?.summary || activityRow.ai_interpretation}" and restored ${changes.length} record(s).`,
  };
}

function executeProposalAgainstDb(
  db: DatabaseSync,
  proposal: AssistantProposal
): {
  changes: AssistantActualChange[];
  undoSnapshot: Record<string, unknown> | null;
  undoable: boolean;
  resultText: string;
} {
  const now = Date.now();
  const payload = proposal.payload || {};
  const kind = proposal.action_kind;

  if (kind === 'undo_activity') {
    const targetActivityId = String(payload.target_activity_id || '');
    const row = db
      .prepare('SELECT * FROM assistant_activities WHERE id = ?')
      .get(targetActivityId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new Error('Target activity could not be found to undo.');
    }
    const targetAct = mapActivityRow(row);
    if (targetAct.status !== 'executed' || !targetAct.undoable) {
      throw new Error('This activity has already been undone or is not reversible.');
    }
    const rawSnap = parseJsonSafe<Record<string, unknown> | null>(row.undo_snapshot_json, null);
    if (!rawSnap) {
      throw new Error('Undo snapshot is missing for this activity.');
    }
    const undoOutcome = executeUndoSnapshot(db, targetAct, rawSnap);
    db.prepare(
      `UPDATE assistant_activities
       SET status = 'undone', undoable = 0, execution_result = ?, updated_at = ?
       WHERE id = ?`
    ).run(undoOutcome.summary, now, targetAct.id);
    return {
      changes: undoOutcome.changes,
      undoSnapshot: null,
      undoable: false,
      resultText: undoOutcome.summary,
    };
  }

  if (kind === 'true_merge') {
    const convIds = sanitizeStringArray(payload.conversation_ids, 50);
    const title = String(payload.title || '').trim();
    const merged = performTrueMerge({ conversationIds: convIds, title });
    return {
      changes: [
        {
          kind: 'conversation',
          id: merged.merged_conversation_id,
          title: merged.title,
          detail: `Created unified True Merge from ${merged.source_count} conversations (${merged.total_messages} messages)`,
        },
      ],
      undoSnapshot: { type: 'true_merge', true_merge_id: merged.true_merge_id },
      undoable: true,
      resultText: `True Merge completed into "${merged.title}" (${merged.total_messages} messages).`,
    };
  }

  if (kind === 'permanent_delete') {
    const convIds = sanitizeStringArray(payload.conversation_ids, 50);
    const attachmentsDir = path.resolve(getCurrentAttachmentsDir());
    const changes: AssistantActualChange[] = [];

    runTransaction(db, () => {
      const ph = convIds.map(() => '?').join(',');
      const rows = db
        .prepare(`SELECT id, title FROM conversations WHERE id IN (${ph})`)
        .all(...convIds) as Array<{ id: string; title: string }>;
      for (const r of rows) {
        const removedHidden = deleteTrueMergeHiddenSources(db, r.id);
        for (const hid of removedHidden) {
          const hAtt = path.resolve(attachmentsDir, hid);
          if (hAtt.startsWith(attachmentsDir + path.sep) && fs.existsSync(hAtt)) {
            fs.rmSync(hAtt, { recursive: true, force: true });
          }
        }
        db.prepare('DELETE FROM fts_messages WHERE conversation_id = ?').run(r.id);
        const att = path.resolve(attachmentsDir, r.id);
        if (att.startsWith(attachmentsDir + path.sep) && fs.existsSync(att)) {
          fs.rmSync(att, { recursive: true, force: true });
        }
        changes.push({
          kind: 'conversation',
          id: r.id,
          title: r.title,
          detail: 'Permanently deleted conversation and attachments',
        });
      }
      db.prepare(`DELETE FROM conversations WHERE id IN (${ph})`).run(...convIds);
    });

    return {
      changes,
      undoSnapshot: null,
      undoable: false,
      resultText: `Permanently deleted ${changes.length} conversation(s).`,
    };
  }

  const changes: AssistantActualChange[] = [];
  let undoSnapshot: Record<string, unknown> | null = null;

  runTransaction(db, () => {
    if (kind === 'create_project') {
      const projectName = String(payload.project_name || '').trim();
      const countRow = db.prepare('SELECT COUNT(*) as c FROM projects').get() as { c: number };
      const pid = crypto.randomUUID();
      const color = PROJECT_PALETTE[Number(countRow.c || 0) % PROJECT_PALETTE.length];
      db.prepare(
        'INSERT INTO projects (id, name, description, color, is_favorite, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)'
      ).run(pid, projectName, 'Created via AI Assistant', color, now, now);
      changes.push({
        kind: 'project',
        id: pid,
        title: projectName,
        detail: `Created project "${projectName}"`,
      });
      undoSnapshot = { type: 'create_project', project_id: pid };
      return;
    }

    if (kind === 'rename_project') {
      const projectId = String(payload.project_id || '');
      const newName = String(payload.new_name || '').trim();
      const row = db.prepare('SELECT id, name, updated_at FROM projects WHERE id = ?').get(projectId) as
        | { id: string; name: string; updated_at: number }
        | undefined;
      if (!row) throw new Error('Target Project no longer exists.');
      db.prepare('UPDATE projects SET name = ?, updated_at = ? WHERE id = ?').run(
        newName,
        now,
        projectId
      );
      changes.push({
        kind: 'project',
        id: row.id,
        title: newName,
        detail: `Renamed project from "${row.name}" to "${newName}"`,
      });
      undoSnapshot = {
        type: 'rename_project',
        project_id: row.id,
        prev_name: row.name,
        prev_updated_at: row.updated_at,
      };
      return;
    }

    if (kind === 'rename_conversation') {
      const convId = String(payload.conversation_id || '');
      const newTitle = String(payload.new_title || '').trim();
      const row = db
        .prepare('SELECT id, title, updated_at FROM conversations WHERE id = ?')
        .get(convId) as { id: string; title: string; updated_at: number } | undefined;
      if (!row) throw new Error('Target conversation no longer exists.');
      db.prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?').run(
        newTitle,
        now,
        convId
      );
      syncConversationFts(db, convId);
      changes.push({
        kind: 'conversation',
        id: row.id,
        title: newTitle,
        detail: `Renamed title from "${row.title}" to "${newTitle}"`,
      });
      undoSnapshot = {
        type: 'rename_conversation',
        prev_items: [{ id: row.id, prev_title: row.title, prev_updated_at: row.updated_at }],
      };
      return;
    }

    const convIds = sanitizeStringArray(payload.conversation_ids, 50);
    const ph = convIds.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT id, title, project_id, folder_id, is_favorite, is_archived, is_trashed, trashed_at
         FROM conversations WHERE id IN (${ph}) AND merged_into_id IS NULL`
      )
      .all(...convIds) as Array<Record<string, unknown>>;

    if (rows.length === 0) {
      throw new Error('No eligible conversations found to modify.');
    }

    if (kind === 'assign_project') {
      let targetProjectId: string | null = payload.target_project_id
        ? String(payload.target_project_id)
        : null;
      const targetProjectName =
        typeof payload.target_project_name === 'string' && payload.target_project_name.trim()
          ? payload.target_project_name.trim()
          : null;
      let createdProjectId: string | null = null;

      if (targetProjectName && !targetProjectId) {
        const existing = findMatchingProject(db, undefined, targetProjectName);
        if (existing) {
          targetProjectId = existing.id;
        } else {
          const cnt = db.prepare('SELECT COUNT(*) as c FROM projects').get() as { c: number };
          const pid = crypto.randomUUID();
          const color = PROJECT_PALETTE[Number(cnt.c || 0) % PROJECT_PALETTE.length];
          db.prepare(
            'INSERT INTO projects (id, name, description, color, is_favorite, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)'
          ).run(pid, targetProjectName, 'Created via AI Assistant', color, now, now);
          targetProjectId = pid;
          createdProjectId = pid;
        }
      }

      const prevItems: Array<{ id: string; prev_project_id: string | null }> = [];
      const upd = db.prepare('UPDATE conversations SET project_id = ? WHERE id = ?');
      for (const r of rows) {
        const cid = String(r.id);
        prevItems.push({ id: cid, prev_project_id: r.project_id ? String(r.project_id) : null });
        upd.run(targetProjectId, cid);
        changes.push({
          kind: 'conversation',
          id: cid,
          title: String(r.title),
          detail: targetProjectName
            ? `Assigned to Project "${targetProjectName}"`
            : 'Cleared Project assignment',
        });
      }
      if (targetProjectId) {
        db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, targetProjectId);
      }
      undoSnapshot = {
        type: 'assign_project',
        created_project_id: createdProjectId,
        prev_items: prevItems,
      };
      return;
    }

    if (kind === 'assign_folder') {
      const targetFolderId = payload.target_folder_id ? String(payload.target_folder_id) : null;
      const prevItems: Array<{ id: string; prev_folder_id: string | null }> = [];
      const upd = db.prepare('UPDATE conversations SET folder_id = ? WHERE id = ?');
      for (const r of rows) {
        const cid = String(r.id);
        prevItems.push({ id: cid, prev_folder_id: r.folder_id ? String(r.folder_id) : null });
        upd.run(targetFolderId, cid);
        changes.push({
          kind: 'conversation',
          id: cid,
          title: String(r.title),
          detail: targetFolderId ? 'Updated Folder assignment' : 'Cleared Folder assignment',
        });
      }
      undoSnapshot = { type: 'assign_folder', prev_items: prevItems };
      return;
    }

    if (kind === 'add_tags') {
      const tagNames = sanitizeStringArray(payload.tag_names, 20);
      const findTag = db.prepare('SELECT id FROM tags WHERE LOWER(name) = LOWER(?)');
      const insTag = db.prepare('INSERT INTO tags (id, name, created_at) VALUES (?, ?, ?)');
      const hasLink = db.prepare(
        'SELECT 1 FROM conversation_tags WHERE conversation_id = ? AND tag_id = ?'
      );
      const insLink = db.prepare(
        'INSERT INTO conversation_tags (conversation_id, tag_id) VALUES (?, ?)'
      );
      const createdTagIds: string[] = [];
      const addedLinks: Array<{ conversation_id: string; tag_id: string }> = [];

      for (const name of tagNames) {
        let tagRow = findTag.get(name) as { id: string } | undefined;
        if (!tagRow) {
          const tid = crypto.randomUUID();
          insTag.run(tid, name, now);
          tagRow = { id: tid };
          createdTagIds.push(tid);
        }
        for (const r of rows) {
          const cid = String(r.id);
          if (!hasLink.get(cid, tagRow.id)) {
            insLink.run(cid, tagRow.id);
            addedLinks.push({ conversation_id: cid, tag_id: tagRow.id });
          }
        }
      }
      for (const r of rows) {
        changes.push({
          kind: 'conversation',
          id: String(r.id),
          title: String(r.title),
          detail: `Added tag(s): ${tagNames.map((t) => `#${t}`).join(', ')}`,
        });
      }
      undoSnapshot = { type: 'add_tags', created_tag_ids: createdTagIds, added_links: addedLinks };
      return;
    }

    if (kind === 'remove_tags') {
      const tagNames = sanitizeStringArray(payload.tag_names, 20);
      const findTag = db.prepare('SELECT id FROM tags WHERE LOWER(name) = LOWER(?)');
      const hasLink = db.prepare(
        'SELECT 1 FROM conversation_tags WHERE conversation_id = ? AND tag_id = ?'
      );
      const delLink = db.prepare(
        'DELETE FROM conversation_tags WHERE conversation_id = ? AND tag_id = ?'
      );
      const removedLinks: Array<{ conversation_id: string; tag_id: string }> = [];

      for (const name of tagNames) {
        const tagRow = findTag.get(name) as { id: string } | undefined;
        if (!tagRow) continue;
        for (const r of rows) {
          const cid = String(r.id);
          if (hasLink.get(cid, tagRow.id)) {
            delLink.run(cid, tagRow.id);
            removedLinks.push({ conversation_id: cid, tag_id: tagRow.id });
          }
        }
      }
      for (const r of rows) {
        changes.push({
          kind: 'conversation',
          id: String(r.id),
          title: String(r.title),
          detail: `Removed tag(s): ${tagNames.map((t) => `#${t}`).join(', ')}`,
        });
      }
      undoSnapshot = { type: 'remove_tags', removed_links: removedLinks };
      return;
    }

    if (kind === 'set_favorite') {
      const val = payload.value ? 1 : 0;
      const prevItems = rows.map((r) => ({
        id: String(r.id),
        prev_is_favorite: Number(r.is_favorite || 0),
      }));
      const upd = db.prepare('UPDATE conversations SET is_favorite = ? WHERE id = ?');
      for (const r of rows) {
        upd.run(val, String(r.id));
        changes.push({
          kind: 'conversation',
          id: String(r.id),
          title: String(r.title),
          detail: val ? 'Marked as Favorite' : 'Removed Favorite',
        });
      }
      undoSnapshot = { type: 'set_favorite', prev_items: prevItems };
      return;
    }

    if (kind === 'set_archived') {
      const val = payload.value ? 1 : 0;
      const prevItems = rows.map((r) => ({
        id: String(r.id),
        prev_is_archived: Number(r.is_archived || 0),
      }));
      const upd = db.prepare('UPDATE conversations SET is_archived = ? WHERE id = ?');
      for (const r of rows) {
        upd.run(val, String(r.id));
        changes.push({
          kind: 'conversation',
          id: String(r.id),
          title: String(r.title),
          detail: val ? 'Archived conversation' : 'Restored from Archive',
        });
      }
      undoSnapshot = { type: 'set_archived', prev_items: prevItems };
      return;
    }

    if (kind === 'move_to_trash' || kind === 'restore_from_trash') {
      const isTrash = kind === 'move_to_trash' ? 1 : 0;
      const prevItems = rows.map((r) => ({
        id: String(r.id),
        prev_is_trashed: Number(r.is_trashed || 0),
        prev_trashed_at: r.trashed_at != null ? Number(r.trashed_at) : null,
      }));
      const upd = db.prepare(
        'UPDATE conversations SET is_trashed = ?, trashed_at = ? WHERE id = ?'
      );
      for (const r of rows) {
        upd.run(isTrash, isTrash ? now : null, String(r.id));
        changes.push({
          kind: 'conversation',
          id: String(r.id),
          title: String(r.title),
          detail: isTrash ? 'Moved to Trash' : 'Restored from Trash',
        });
      }
      undoSnapshot = { type: 'trash_state', prev_items: prevItems };
    }
  });

  return {
    changes,
    undoSnapshot,
    undoable: undoSnapshot !== null,
    resultText: `${proposal.summary} (${changes.length} item(s) updated).`,
  };
}

export async function submitAssistantInstruction(params: {
  session_id: string;
  instruction: string;
  permission_level?: AssistantPermissionLevel;
  provider?: AiProviderType | 'custom_openai';
  user_confirmed_external_send?: boolean;
  request_id?: string;
}): Promise<{
  cancelled?: boolean;
  user_message: AssistantMessage;
  assistant_message: AssistantMessage;
  activity: AssistantActivity;
  session: AssistantSession;
}> {
  const profileId = getCurrentProfileId();
  const db = getDb(profileId);

  const sessionRow = db
    .prepare('SELECT * FROM assistant_sessions WHERE id = ?')
    .get(params.session_id) as Record<string, unknown> | undefined;
  if (!sessionRow) {
    throw new Error('Assistant session not found.');
  }

  let session = mapSessionRow(sessionRow);
  const instruction = String(params.instruction || '').trim();
  if (!instruction) {
    throw new Error('Enter an instruction or question for the AI Assistant.');
  }

  const permissionLevel =
    params.permission_level !== undefined
      ? normalizePermission(params.permission_level, session.permission_level)
      : session.permission_level;
  const provider =
    params.provider !== undefined
      ? normalizeProvider(params.provider, session.provider)
      : session.provider;

  if (provider !== 'ollama' && !params.user_confirmed_external_send) {
    throw new Error(
      'Confirm sending scoped archive context to the selected external/custom AI provider before continuing.'
    );
  }

  // Persist updated session settings & auto-title first session message cleanly
  const now = Date.now();
  const nextTitle =
    session.title === 'New Instruction Session'
      ? instruction.slice(0, 60) + (instruction.length > 60 ? '...' : '')
      : session.title;
  session =
    updateAssistantSession(session.id, {
      title: nextTitle,
      permission_level: permissionLevel,
      provider,
    }) || session;

  // Insert user instruction message immediately
  const userMsgId = crypto.randomUUID();
  db.prepare(
    'INSERT INTO assistant_messages (id, session_id, role, content, activity_id, created_at) VALUES (?, ?, ?, ?, NULL, ?)'
  ).run(userMsgId, session.id, 'user', instruction, now);
  const userMessage: AssistantMessage = {
    id: userMsgId,
    session_id: session.id,
    role: 'user',
    content: instruction,
    activity_id: null,
    created_at: now,
  };

  // Build strict scoped context
  const allProjects = db
    .prepare(
      `SELECT p.id, p.name,
              (SELECT COUNT(*) FROM conversations c WHERE c.project_id = p.id AND c.is_trashed = 0 AND c.merged_into_id IS NULL) as conv_count
       FROM projects p
       ORDER BY p.name COLLATE NOCASE ASC`
    )
    .all() as Array<{ id: string; name: string; conv_count: number }>;

  const allFolders = db
    .prepare('SELECT id, name, project_id FROM folders ORDER BY name COLLATE NOCASE ASC')
    .all() as Array<{ id: string; name: string; project_id: string | null }>;

  const scopedProjSet = new Set(session.scoped_project_ids);
  const convIdsFromScopedProjects: string[] = [];
  if (session.scoped_project_ids.length > 0) {
    const ph = session.scoped_project_ids.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT id FROM conversations
         WHERE project_id IN (${ph}) AND is_trashed = 0 AND merged_into_id IS NULL
         ORDER BY updated_at DESC LIMIT 25`
      )
      .all(...session.scoped_project_ids) as Array<{ id: string }>;
    for (const r of rows) convIdsFromScopedProjects.push(r.id);
  }

  const combinedScopedIds = sanitizeStringArray(
    [...session.scoped_conversation_ids, ...convIdsFromScopedProjects],
    30
  );
  const includeExcerpts = combinedScopedIds.length <= 8;
  const scopedConversations = loadConversationSummariesByIds(db, combinedScopedIds, includeExcerpts);

  // Recent activities across profile so "Undo your previous changes" / "Explain why..." always works
  const recentActivities = (
    db
      .prepare('SELECT * FROM assistant_activities ORDER BY created_at DESC LIMIT 10')
      .all() as Array<Record<string, unknown>>
  ).map(mapActivityRow);

  // Also include conversation IDs referenced in recent activities so correction/mistake queries can target them
  const recentActivityConvIds: string[] = [];
  for (const act of recentActivities.slice(0, 5)) {
    for (const ch of act.actual_changes) {
      if (ch.kind === 'conversation') recentActivityConvIds.push(ch.id);
    }
    for (const it of act.proposal?.affected_items || []) {
      if (it.kind === 'conversation') recentActivityConvIds.push(it.id);
    }
  }

  // Bounded metadata search ONLY when user asks to search/find conversations
  const searchCandidates = searchMetadataCandidatesForInstruction(
    db,
    instruction,
    session.scoped_project_ids
  );

  const permittedConvIds = new Set<string>([
    ...scopedConversations.map((c) => c.id),
    ...recentActivityConvIds,
    ...searchCandidates.map((c) => c.id),
  ]);

  // Recent session messages (excluding the newly added one)
  const priorMessages = (
    db
      .prepare(
        'SELECT role, content FROM assistant_messages WHERE session_id = ? AND id != ? ORDER BY created_at DESC LIMIT 8'
      )
      .all(session.id, userMsgId) as Array<{ role: string; content: string }>
  ).reverse();

  const requestId = String(params.request_id || '').trim() || crypto.randomUUID();
  const abortController = new AbortController();
  const reqKey = makeRequestKey(profileId, requestId);
  activeRequests.set(reqKey, abortController);

  const systemInstruction = `You are the built-in AI Operations Assistant for "My GPT Archive", a private local-first personal archive manager.
You are NOT a general-purpose chatbot. Your job is to understand user instructions, corrections, feedback, explanations, and undo/recovery requests about the user's real archive data, and output structured tool plans.

STRICT RULES:
1. Never invent conversation IDs, project IDs, folder IDs, or activity IDs. Only reference exact IDs provided in the context.
2. Never claim an action has been executed or undone — the application executes changes ONLY after the user clicks Approve.
3. Original conversation message text CANNOT be modified or rewritten. Never propose modifying message text; only organization, titles, tags, flags, merges, trash, projects, or undo of prior actions.
4. Respect permission_level="${permissionLevel}":
   - If "read": you may ONLY inspect, analyze, search, and explain. For modification requests, set action.kind="none", intent="read_analysis", and explain clearly what changes would be needed if switched to Suggest or Edit.
   - If "suggest" or "edit": for any requested modification or undo, return intent="propose_action" (or "undo_request") with the structured "action" object so the app presents an Approval Preview first.
   - For simple read-only questions, explanations, or search summaries, use intent="read_analysis" and action.kind="none".
5. Respond with ONLY a valid JSON object matching this exact schema:
{
  "intent": "read_analysis | propose_action | undo_request | clarification_needed",
  "interpretation": "<1 concise sentence restating what the user instructed or corrected>",
  "reply": "<clear, helpful response referencing exact titles/projects/activity records>",
  "action": {
    "kind": "none | assign_project | assign_folder | rename_conversation | add_tags | remove_tags | set_favorite | set_archived | move_to_trash | restore_from_trash | create_project | rename_project | true_merge | permanent_delete | undo_activity",
    "target_conversation_ids": ["..."],
    "target_project_id": null,
    "target_project_name": null,
    "target_folder_id": null,
    "target_folder_name": null,
    "new_title": null,
    "tag_names": [],
    "value": true,
    "undo_activity_id": null
  }
}`;

  const contextPayload = {
    permission_level: permissionLevel,
    archive_projects: allProjects,
    archive_folders: allFolders,
    explicitly_scoped_project_ids: session.scoped_project_ids,
    scoped_conversations: scopedConversations,
    metadata_search_matches: searchCandidates,
    recent_ai_activities: recentActivities.map((a) => ({
      id: a.id,
      instruction: a.user_instruction,
      interpretation: a.ai_interpretation,
      action_kind: a.action_kind,
      status: a.status,
      undoable: a.undoable,
      execution_result: a.execution_result,
      actual_changes: a.actual_changes,
      created_at: a.created_at,
    })),
    recent_session_history: priorMessages,
  };

  const userPrompt = `ARCHIVE CONTEXT (strictly scoped):
${JSON.stringify(contextPayload, null, 2)}

USER INSTRUCTION:
${instruction}`;

  try {
    const completion = await runWithProfileContext(profileId, () => {
      const activeDb = getDb(profileId);
      return generateChatCompletion({
        db: activeDb,
        providerOverride: provider,
        systemInstruction,
        userPrompt,
        signal: abortController.signal,
      });
    });

    const parsed = extractJsonObjectFromText(completion.text);
    const interpretation =
      parsed && typeof parsed.interpretation === 'string' && parsed.interpretation.trim()
        ? parsed.interpretation.trim()
        : instruction;
    let reply =
      parsed && typeof parsed.reply === 'string' && parsed.reply.trim()
        ? parsed.reply.trim()
        : completion.text.trim();
    const rawAction =
      parsed && parsed.action && typeof parsed.action === 'object'
        ? (parsed.action as Record<string, unknown>)
        : { kind: 'none' };

    const { proposal, warningNote } = buildValidatedProposal({
      db,
      rawAction,
      permittedConvIds,
      scopedProjectIds: scopedProjSet,
      recentActivities,
    });

    const actNow = Date.now();
    const actId = crypto.randomUUID();
    const msgId = crypto.randomUUID();

    let status: AssistantActivityStatus = 'completed';
    let actionKind: AssistantActionKind = 'read_analysis';
    let requiresDestructiveConfirm = 0;
    let executionResult = 'Read-only response completed.';

    if (proposal) {
      if (permissionLevel === 'read') {
        actionKind = 'read_analysis';
        status = 'completed';
        executionResult = 'Blocked by Read permission (no proposal or modification applied).';
        reply = `${reply}\n\n[Permission is set to Read: "${proposal.summary}" was not queued. Switch Permission Level to Suggest or Edit if you want me to propose and apply this change.]`;
      } else {
        actionKind = proposal.action_kind;
        status = 'pending_approval';
        requiresDestructiveConfirm = proposal.requires_destructive_confirm ? 1 : 0;
        executionResult = 'Waiting for user approval.';
      }
    } else if (warningNote) {
      reply = `${reply}\n\n${warningNote}`;
      executionResult = warningNote;
    }

    const storedProposal = permissionLevel === 'read' ? null : proposal;

    db.prepare(
      `INSERT INTO assistant_activities (
         id, session_id, user_instruction, ai_interpretation, explanation,
         permission_level, action_kind, proposal_json, status,
         requires_destructive_confirm, actual_changes_json, undo_snapshot_json,
         undoable, execution_result, model_used, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 'null', 0, ?, ?, ?, ?)`
    ).run(
      actId,
      session.id,
      instruction,
      interpretation,
      reply,
      permissionLevel,
      actionKind,
      JSON.stringify(storedProposal || {}),
      status,
      requiresDestructiveConfirm,
      executionResult,
      completion.modelLabel,
      actNow,
      actNow
    );

    db.prepare(
      'INSERT INTO assistant_messages (id, session_id, role, content, activity_id, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(msgId, session.id, 'assistant', reply, actId, actNow);

    const actRow = db
      .prepare('SELECT * FROM assistant_activities WHERE id = ?')
      .get(actId) as Record<string, unknown>;
    const msgRow = db
      .prepare('SELECT * FROM assistant_messages WHERE id = ?')
      .get(msgId) as Record<string, unknown>;

    return {
      user_message: userMessage,
      assistant_message: mapMessageRow(msgRow),
      activity: mapActivityRow(actRow),
      session,
    };
  } catch (err) {
    const isAborted =
      abortController.signal.aborted || (err instanceof Error && err.name === 'AbortError');
    const savedKey = (
      db.prepare("SELECT value FROM settings WHERE key = 'ai_openai_api_key'").get() as
        | { value?: string }
        | undefined
    )?.value;
    const safeError = isAborted
      ? 'Operation cancelled by user before completion.'
      : sanitizeSecretFromText(
          err instanceof Error ? err.message : 'AI Assistant failed to process instruction.',
          savedKey ? [savedKey] : []
        );

    const failNow = Date.now();
    const actId = crypto.randomUUID();
    const msgId = crypto.randomUUID();
    const status: AssistantActivityStatus = isAborted ? 'cancelled' : 'failed';
    const msgText = isAborted
      ? 'Stopped the operation before completion. No archive records were modified.'
      : `Unable to complete instruction: ${safeError}`;

    db.prepare(
      `INSERT INTO assistant_activities (
         id, session_id, user_instruction, ai_interpretation, explanation,
         permission_level, action_kind, proposal_json, status,
         requires_destructive_confirm, actual_changes_json, undo_snapshot_json,
         undoable, execution_result, model_used, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'read_analysis', '{}', ?, 0, '[]', 'null', 0, ?, NULL, ?, ?)`
    ).run(
      actId,
      session.id,
      instruction,
      instruction,
      msgText,
      permissionLevel,
      status,
      safeError,
      failNow,
      failNow
    );

    db.prepare(
      'INSERT INTO assistant_messages (id, session_id, role, content, activity_id, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(msgId, session.id, isAborted ? 'system' : 'assistant', msgText, actId, failNow);

    const actRow = db
      .prepare('SELECT * FROM assistant_activities WHERE id = ?')
      .get(actId) as Record<string, unknown>;
    const msgRow = db
      .prepare('SELECT * FROM assistant_messages WHERE id = ?')
      .get(msgId) as Record<string, unknown>;

    if (isAborted) {
      return {
        cancelled: true,
        user_message: userMessage,
        assistant_message: mapMessageRow(msgRow),
        activity: mapActivityRow(actRow),
        session,
      };
    }

    throw new Error(safeError);
  } finally {
    activeRequests.delete(reqKey);
  }
}

export function approveAssistantActivity(
  activityId: string,
  options?: { confirm_destructive?: boolean }
): { activity: AssistantActivity; message: AssistantMessage } {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM assistant_activities WHERE id = ?')
    .get(activityId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error('Activity proposal not found.');
  }

  const activity = mapActivityRow(row);
  if (activity.status !== 'pending_approval' || !activity.proposal) {
    throw new Error('This activity is no longer pending approval.');
  }

  const sessionRow = db
    .prepare('SELECT permission_level FROM assistant_sessions WHERE id = ?')
    .get(activity.session_id) as { permission_level?: string } | undefined;
  const currentPerm = normalizePermission(sessionRow?.permission_level, 'suggest');
  if (currentPerm !== 'edit') {
    throw new Error(
      currentPerm === 'read'
        ? 'Permission Level is set to Read. Switch to Edit to approve and apply changes.'
        : 'Permission Level is set to Suggest (preview only). Switch to Edit to execute approved changes.'
    );
  }

  if (activity.requires_destructive_confirm && !options?.confirm_destructive) {
    throw new Error(
      'This operation involves bulk, merge, trash, or irreversible changes and requires explicit confirmation.'
    );
  }

  const outcome = executeProposalAgainstDb(db, activity.proposal);
  const now = Date.now();
  db.prepare(
    `UPDATE assistant_activities
     SET status = 'executed',
         actual_changes_json = ?,
         undo_snapshot_json = ?,
         undoable = ?,
         execution_result = ?,
         updated_at = ?
     WHERE id = ?`
  ).run(
    JSON.stringify(outcome.changes),
    JSON.stringify(outcome.undoSnapshot),
    outcome.undoable ? 1 : 0,
    outcome.resultText,
    now,
    activity.id
  );

  const msgId = crypto.randomUUID();
  const confirmContent = outcome.undoable
    ? `Applied: ${outcome.resultText} You can undo this action anytime from the Activity Log.`
    : `Applied: ${outcome.resultText}`;
  db.prepare(
    'INSERT INTO assistant_messages (id, session_id, role, content, activity_id, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(msgId, activity.session_id, 'system', confirmContent, activity.id, now);

  const updatedRow = db
    .prepare('SELECT * FROM assistant_activities WHERE id = ?')
    .get(activity.id) as Record<string, unknown>;
  const msgRow = db
    .prepare('SELECT * FROM assistant_messages WHERE id = ?')
    .get(msgId) as Record<string, unknown>;

  return {
    activity: mapActivityRow(updatedRow),
    message: mapMessageRow(msgRow),
  };
}

export function rejectAssistantActivity(
  activityId: string,
  reason?: string
): { activity: AssistantActivity; message: AssistantMessage } {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM assistant_activities WHERE id = ?')
    .get(activityId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error('Activity proposal not found.');
  }
  const activity = mapActivityRow(row);
  if (activity.status !== 'pending_approval') {
    throw new Error('Only pending proposals can be rejected.');
  }

  const now = Date.now();
  const cleanReason = String(reason || '').trim();
  const resultText = cleanReason
    ? `Rejected by user: ${cleanReason}`
    : 'Rejected by user. No changes were made.';

  db.prepare(
    `UPDATE assistant_activities
     SET status = 'rejected', execution_result = ?, updated_at = ?
     WHERE id = ?`
  ).run(resultText, now, activity.id);

  const msgId = crypto.randomUUID();
  db.prepare(
    'INSERT INTO assistant_messages (id, session_id, role, content, activity_id, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(msgId, activity.session_id, 'system', resultText, activity.id, now);

  const updatedRow = db
    .prepare('SELECT * FROM assistant_activities WHERE id = ?')
    .get(activity.id) as Record<string, unknown>;
  const msgRow = db
    .prepare('SELECT * FROM assistant_messages WHERE id = ?')
    .get(msgId) as Record<string, unknown>;

  return {
    activity: mapActivityRow(updatedRow),
    message: mapMessageRow(msgRow),
  };
}

export function undoAssistantActivity(activityId: string): {
  undone_activity: AssistantActivity;
  audit_activity: AssistantActivity;
  message: AssistantMessage;
} {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM assistant_activities WHERE id = ?')
    .get(activityId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error('Activity record not found.');
  }
  const activity = mapActivityRow(row);

  const sessionRow = db
    .prepare('SELECT permission_level FROM assistant_sessions WHERE id = ?')
    .get(activity.session_id) as { permission_level?: string } | undefined;
  const currentPerm = normalizePermission(sessionRow?.permission_level, 'suggest');
  if (currentPerm === 'read') {
    throw new Error('Permission Level is set to Read. Switch to Edit to undo changes.');
  }
  if (currentPerm !== 'edit') {
    throw new Error('Switch Permission Level to Edit before undoing applied changes.');
  }

  if (activity.status !== 'executed' || !activity.undoable) {
    throw new Error('This action cannot be undone (already undone or irreversible).');
  }

  const rawSnap = parseJsonSafe<Record<string, unknown> | null>(row.undo_snapshot_json, null);
  if (!rawSnap) {
    throw new Error('Undo snapshot data is unavailable for this action.');
  }

  const undoOutcome = executeUndoSnapshot(db, activity, rawSnap);
  const now = Date.now();

  db.prepare(
    `UPDATE assistant_activities
     SET status = 'undone', undoable = 0, execution_result = ?, updated_at = ?
     WHERE id = ?`
  ).run(undoOutcome.summary, now, activity.id);

  // Record an explicit audit row for the Undo operation itself
  const auditId = crypto.randomUUID();
  db.prepare(
    `INSERT INTO assistant_activities (
       id, session_id, user_instruction, ai_interpretation, explanation,
       permission_level, action_kind, proposal_json, status,
       requires_destructive_confirm, actual_changes_json, undo_snapshot_json,
       undoable, execution_result, model_used, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'edit', 'undo_activity', '{}', 'executed', 0, ?, 'null', 0, ?, NULL, ?, ?)`
  ).run(
    auditId,
    activity.session_id,
    `Undo action: ${activity.proposal?.summary || activity.ai_interpretation}`,
    `Restore state prior to activity ${activity.id}`,
    undoOutcome.summary,
    JSON.stringify(undoOutcome.changes),
    undoOutcome.summary,
    now,
    now
  );

  const msgId = crypto.randomUUID();
  db.prepare(
    'INSERT INTO assistant_messages (id, session_id, role, content, activity_id, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(msgId, activity.session_id, 'system', undoOutcome.summary, auditId, now);

  const updatedRow = db
    .prepare('SELECT * FROM assistant_activities WHERE id = ?')
    .get(activity.id) as Record<string, unknown>;
  const auditRow = db
    .prepare('SELECT * FROM assistant_activities WHERE id = ?')
    .get(auditId) as Record<string, unknown>;
  const msgRow = db
    .prepare('SELECT * FROM assistant_messages WHERE id = ?')
    .get(msgId) as Record<string, unknown>;

  return {
    undone_activity: mapActivityRow(updatedRow),
    audit_activity: mapActivityRow(auditRow),
    message: mapMessageRow(msgRow),
  };
}

export function undoLatestAssistantActivity(sessionId?: string): {
  undone_activity: AssistantActivity;
  audit_activity: AssistantActivity;
  message: AssistantMessage;
} {
  const db = getDb();
  const row = sessionId
    ? (db
        .prepare(
          "SELECT id FROM assistant_activities WHERE session_id = ? AND status = 'executed' AND undoable = 1 ORDER BY created_at DESC LIMIT 1"
        )
        .get(sessionId) as { id: string } | undefined)
    : (db
        .prepare(
          "SELECT id FROM assistant_activities WHERE status = 'executed' AND undoable = 1 ORDER BY created_at DESC LIMIT 1"
        )
        .get() as { id: string } | undefined);

  if (!row) {
    throw new Error('No reversible AI changes are available to undo.');
  }
  return undoAssistantActivity(row.id);
}
