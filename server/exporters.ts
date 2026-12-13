import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import JSZip from 'jszip';
import {
  closeDb,
  ensureDataDirectories,
  getCurrentAttachmentsDir,
  getCurrentDbPath,
  getCurrentProfileId,
  getDb,
  reinitializeDb,
} from './db.ts';
import {
  copyFileSyncWithRetry,
  cpSyncWithRetry,
  renameSyncWithRetry,
  rmSyncWithRetry,
  unlinkSyncWithRetry,
} from './fsRetry.ts';
import {
  APP_VERSION,
  BACKUP_FORMAT_VERSION,
  BACKUPS_DIR,
  computeDatabaseVerificationDigest,
  countFilesRecursive,
  ensureProfileDirectories,
  getApplicationSettings,
  getProfilePaths,
  getProfileRecord,
  listRegisteredProfiles,
  readProfileSettingsJson,
  registerNewProfile,
  runWithProfileContext,
  saveApplicationSettings,
  withProfileLock,
  writeProfileSettingsJson,
} from './profiles.ts';
import type { BackupInspectionResult, MessageAttachment, MessageRole } from '../src/types/archive.ts';
import { defaultAuthorNameForRole } from './roleUtils.ts';

export type ExportFormat = 'json' | 'markdown' | 'txt' | 'csv' | 'notion_zip' | 'backup_zip';
export type ExportScope = 'conversation' | 'merge' | 'selected' | 'folder' | 'project' | 'archive';

interface ExportConversationRecord {
  id: string;
  external_id: string | null;
  title: string;
  source: string;
  is_external: number;
  cloned_from_id: string | null;
  model_slug: string | null;
  project_id: string | null;
  folder_id: string | null;
  is_favorite: number;
  is_archived: number;
  created_at: number;
  updated_at: number;
  imported_at: number;
  project_name: string | null;
  folder_name: string | null;
  tags: string[];
  messages: Array<{
    id: string;
    external_message_id: string | null;
    parent_external_id: string | null;
    branch_index: number;
    is_active_branch: number;
    role: string;
    author_name: string;
    content: string;
    content_type: string;
    attachments: MessageAttachment[];
    sequence_order: number;
    created_at: number | null;
    updated_at: number | null;
    is_edited: number;
  }>;
  notes: Array<{
    id: string;
    title: string;
    content: string;
    note_type: string;
    message_id: string | null;
    created_at: number;
  }>;
}

function sanitizeFilename(name: string): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || 'untitled').slice(0, 100);
}

function sha256Buffer(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function formatDateIso(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return 'Unknown';
  try {
    return new Date(ms).toISOString();
  } catch {
    return 'Unknown';
  }
}

function collectSubfolderIds(rootFolderId: string): string[] {
  const db = getDb();
  const allFolders = db.prepare('SELECT id, parent_id FROM folders').all() as Array<{
    id: string;
    parent_id: string | null;
  }>;
  const result = new Set<string>([rootFolderId]);
  let added = true;
  while (added) {
    added = false;
    for (const f of allFolders) {
      if (f.parent_id && result.has(f.parent_id) && !result.has(f.id)) {
        result.add(f.id);
        added = true;
      }
    }
  }
  return Array.from(result);
}

function getFolderPathSegments(folderId: string | null): string[] {
  if (!folderId) return [];
  const db = getDb();
  const segments: string[] = [];
  let current: string | null = folderId;
  let guard = 0;
  while (current && guard < 25) {
    const row = db
      .prepare('SELECT id, name, parent_id FROM folders WHERE id = ?')
      .get(current) as { id: string; name: string; parent_id: string | null } | undefined;
    if (!row) break;
    segments.unshift(sanitizeFilename(row.name));
    current = row.parent_id;
    guard++;
  }
  return segments;
}

function loadConversationsForExport(conversationIds: string[]): ExportConversationRecord[] {
  if (conversationIds.length === 0) return [];
  const db = getDb();
  const records: ExportConversationRecord[] = [];

  for (const cid of conversationIds) {
    const conv = db
      .prepare(
        `SELECT c.*, p.name as project_name, f.name as folder_name
         FROM conversations c
         LEFT JOIN projects p ON c.project_id = p.id
         LEFT JOIN folders f ON c.folder_id = f.id
         WHERE c.id = ?`
      )
      .get(cid) as Record<string, unknown> | undefined;
    if (!conv) continue;

    const tags = (
      db
        .prepare(
          `SELECT t.name FROM tags t
           JOIN conversation_tags ct ON t.id = ct.tag_id
           WHERE ct.conversation_id = ?`
        )
        .all(cid) as Array<{ name: string }>
    ).map((t) => t.name);

    const rawMsgs = db
      .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY sequence_order ASC')
      .all(cid) as Array<Record<string, unknown>>;

    const messages = rawMsgs.map((m) => ({
      id: String(m.id),
      external_message_id: m.external_message_id ? String(m.external_message_id) : null,
      parent_external_id: m.parent_external_id ? String(m.parent_external_id) : null,
      branch_index: Number(m.branch_index || 0),
      is_active_branch: Number(m.is_active_branch ?? 1),
      role: String(m.role),
      author_name: String(m.author_name || ''),
      content: String(m.content || ''),
      content_type: String(m.content_type || 'text'),
      attachments: JSON.parse(String(m.attachments_json || '[]')) as MessageAttachment[],
      sequence_order: Number(m.sequence_order || 0),
      created_at: m.created_at != null ? Number(m.created_at) : null,
      updated_at: m.updated_at != null ? Number(m.updated_at) : null,
      is_edited: Number(m.is_edited || 0),
    }));

    const notes = db
      .prepare(
        'SELECT id, title, content, note_type, message_id, created_at FROM notes WHERE conversation_id = ? ORDER BY created_at ASC'
      )
      .all(cid) as ExportConversationRecord['notes'];

    records.push({
      id: String(conv.id),
      external_id: conv.external_id ? String(conv.external_id) : null,
      title: String(conv.title),
      source: String(conv.source),
      is_external: Number(conv.is_external ?? 1),
      cloned_from_id: conv.cloned_from_id ? String(conv.cloned_from_id) : null,
      model_slug: conv.model_slug ? String(conv.model_slug) : null,
      project_id: conv.project_id ? String(conv.project_id) : null,
      folder_id: conv.folder_id ? String(conv.folder_id) : null,
      is_favorite: Number(conv.is_favorite || 0),
      is_archived: Number(conv.is_archived || 0),
      created_at: Number(conv.created_at),
      updated_at: Number(conv.updated_at),
      imported_at: Number(conv.imported_at),
      project_name: conv.project_name ? String(conv.project_name) : null,
      folder_name: conv.folder_name ? String(conv.folder_name) : null,
      tags,
      messages,
      notes,
    });
  }

  return records;
}

function renderConversationMarkdown(
  conv: ExportConversationRecord,
  options?: { attachmentPrefix?: string; includeSourceDivider?: boolean }
): string {
  const lines: string[] = [];
  lines.push(`# ${conv.title}`);
  lines.push('');
  lines.push(`- **Source**: ${conv.source}${conv.model_slug ? ` (${conv.model_slug})` : ''}`);
  lines.push(`- **Archive ID**: \`${conv.id}\``);
  if (conv.external_id) lines.push(`- **External Conversation ID**: \`${conv.external_id}\``);
  lines.push(`- **Created**: ${formatDateIso(conv.created_at)}`);
  lines.push(`- **Updated**: ${formatDateIso(conv.updated_at)}`);
  if (conv.project_name) lines.push(`- **Project**: ${conv.project_name}`);
  if (conv.folder_name) lines.push(`- **Folder**: ${conv.folder_name}`);
  if (conv.tags.length > 0) lines.push(`- **Tags**: ${conv.tags.join(', ')}`);
  lines.push('');
  lines.push('---');
  lines.push('');

  const activeMsgs = conv.messages.filter((m) => m.is_active_branch === 1);
  const msgsToExport = activeMsgs.length > 0 ? activeMsgs : conv.messages;

  for (const msg of msgsToExport) {
    const speaker = msg.author_name || defaultAuthorNameForRole(msg.role as MessageRole);
    const ts = msg.created_at ? ` · ${formatDateIso(msg.created_at)}` : '';
    const msgIdNote = msg.external_message_id ? ` \`[${msg.external_message_id}]\`` : '';
    lines.push(`### ${speaker}${ts}${msgIdNote}`);
    lines.push('');
    lines.push(msg.content);
    if (msg.attachments.length > 0) {
      lines.push('');
      for (const att of msg.attachments) {
        if (att.file_path && options?.attachmentPrefix) {
          const relPath = `${options.attachmentPrefix}/${path.basename(att.file_path)}`;
          const isImg = att.mime_type?.startsWith('image/');
          lines.push(isImg ? `![${att.name}](${relPath})` : `- Attachment: [${att.name}](${relPath})`);
        } else {
          lines.push(`- Attachment: ${att.name}${att.mime_type ? ` (${att.mime_type})` : ''}`);
        }
      }
    }
    lines.push('');
  }

  if (conv.notes.length > 0) {
    lines.push('---');
    lines.push('');
    lines.push('## Attached Notes & Annotations');
    lines.push('');
    for (const note of conv.notes) {
      lines.push(`### ${note.title} (${note.note_type})`);
      lines.push('');
      lines.push(note.content);
      lines.push('');
    }
  }

  return lines.join('\n');
}

function renderConversationText(conv: ExportConversationRecord): string {
  const lines: string[] = [];
  lines.push(`TITLE: ${conv.title}`);
  lines.push(
    `SOURCE: ${conv.source} | ID: ${conv.id}${conv.external_id ? ` | EXTERNAL_ID: ${conv.external_id}` : ''}`
  );
  lines.push(`CREATED: ${formatDateIso(conv.created_at)} | UPDATED: ${formatDateIso(conv.updated_at)}`);
  if (conv.tags.length > 0) lines.push(`TAGS: ${conv.tags.join(', ')}`);
  lines.push('='.repeat(72));
  lines.push('');

  const activeMsgs = conv.messages.filter((m) => m.is_active_branch === 1);
  const msgsToExport = activeMsgs.length > 0 ? activeMsgs : conv.messages;

  for (const msg of msgsToExport) {
    const speaker = (msg.author_name || msg.role).toUpperCase();
    const ts = msg.created_at ? ` [${formatDateIso(msg.created_at)}]` : '';
    lines.push(`${speaker}${ts}:`);
    lines.push(msg.content);
    if (msg.attachments.length > 0) {
      lines.push(`Attachments: ${msg.attachments.map((a) => a.name).join(', ')}`);
    }
    lines.push('');
    lines.push('-'.repeat(40));
    lines.push('');
  }

  return lines.join('\n');
}

function csvEscape(val: unknown): string {
  const s = String(val ?? '');
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export async function generateProfileBackupZip(targetProfileId?: string): Promise<{
  buffer: Buffer;
  filename: string;
  contentType: string;
}> {
  const profileId = targetProfileId || getCurrentProfileId();
  const profile = getProfileRecord(profileId);
  if (!profile) {
    throw new Error('Target profile not found.');
  }

  return runWithProfileContext(profileId, async () => {
    const db = getDb(profileId);
    const dbPath = getCurrentDbPath(profileId);
    const attachmentsDir = getCurrentAttachmentsDir(profileId);
    ensureDataDirectories(profileId);

    // Flush WAL into main DB before reading bytes
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // ignore if busy
    }

    const zip = new JSZip();
    const sqliteBuf = fs.existsSync(dbPath) ? fs.readFileSync(dbPath) : Buffer.alloc(0);
    if (sqliteBuf.length > 0) {
      zip.file('archive.sqlite', sqliteBuf);
    }

    const allIds = (db.prepare('SELECT id FROM conversations').all() as Array<{ id: string }>).map(
      (r) => r.id
    );
    const allConvs = loadConversationsForExport(allIds);
    const projects = db.prepare('SELECT * FROM projects').all();
    const folders = db.prepare('SELECT * FROM folders').all();
    const tags = db.prepare('SELECT * FROM tags').all();
    const merges = db.prepare('SELECT * FROM merges').all();
    const mergeItems = db.prepare('SELECT * FROM merge_items').all();
    const trueMerges = db.prepare('SELECT * FROM true_merges').all();
    const trueMergeSources = db.prepare('SELECT * FROM true_merge_sources').all();
    const notes = db.prepare('SELECT * FROM notes').all();
    const knowledgePages = db.prepare('SELECT * FROM knowledge_pages').all();
    const knowledgeLinks = db.prepare('SELECT * FROM knowledge_links').all();
    const importLogs = db.prepare('SELECT * FROM import_logs').all();
    const dbSettingsRows = db.prepare('SELECT key, value FROM settings').all() as Array<{
      key: string;
      value: string;
    }>;
    const settingsObj: Record<string, string> = {};
    for (const r of dbSettingsRows) settingsObj[r.key] = r.value;

    const exportedAt = new Date().toISOString();
    const exportJsonStr = JSON.stringify(
      {
        exported_at: exportedAt,
        app: 'My GPT Archive',
        version: BACKUP_FORMAT_VERSION,
        profile_id: profile.id,
        profile_name: profile.name,
        projects,
        folders,
        tags,
        merges,
        merge_items: mergeItems,
        true_merges: trueMerges,
        true_merge_sources: trueMergeSources,
        notes,
        knowledge_pages: knowledgePages,
        knowledge_links: knowledgeLinks,
        import_logs: importLogs,
        settings: settingsObj,
        conversations: allConvs,
      },
      null,
      2
    );
    zip.file('archive_export.json', exportJsonStr);

    // Ensure profile-settings.json is synced & bundled
    writeProfileSettingsJson(profile, settingsObj);
    const profileSettingsPayload = readProfileSettingsJson(profile.id);
    zip.file('profile-settings.json', JSON.stringify(profileSettingsPayload, null, 2));

    const attachmentsSha256: Record<string, string> = {};
    let attachmentCount = 0;
    if (fs.existsSync(attachmentsDir)) {
      const addDir = (dir: string, zipPrefix: string, relBase: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          const relZip = `${zipPrefix}/${entry.name}`;
          const relKey = relBase ? `${relBase}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            addDir(full, relZip, relKey);
          } else if (entry.isFile()) {
            const fileBuf = fs.readFileSync(full);
            zip.file(relZip, fileBuf);
            attachmentsSha256[relKey] = sha256Buffer(fileBuf);
            attachmentCount++;
          }
        }
      };
      addDir(attachmentsDir, 'attachments', '');
    }

    const digest = computeDatabaseVerificationDigest(dbPath);

    zip.file(
      'manifest.json',
      JSON.stringify(
        {
          app: 'My GPT Archive',
          app_version: APP_VERSION,
          backup_format_version: BACKUP_FORMAT_VERSION,
          backup_type: 'my_gpt_archive_profile_backup',
          profile_id: profile.id,
          profile_name: profile.name,
          backup_created_at: exportedAt,
          exported_at: exportedAt,
          conversation_count: digest.conversations,
          counts: {
            conversations: digest.conversations,
            messages: digest.messages,
            non_empty_messages: digest.non_empty_messages,
            projects: projects.length,
            folders: folders.length,
            tags: tags.length,
            merges: merges.length,
            notes: notes.length,
            knowledge_pages: knowledgePages.length,
            attachments: attachmentCount,
          },
          included_sections: [
            'archive.sqlite',
            'archive_export.json',
            'profile-settings.json',
            'attachments',
          ],
          integrity: {
            archive_sqlite_sha256: sqliteBuf.length > 0 ? sha256Buffer(sqliteBuf) : null,
            archive_export_json_sha256: sha256Buffer(exportJsonStr),
            messages_content_sha256: digest.content_sha256,
            attachments_sha256: attachmentsSha256,
          },
        },
        null,
        2
      )
    );

    const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const stamp = exportedAt.slice(0, 10);
    const safeProfile = sanitizeFilename(profile.name).replace(/\s+/g, '_');
    return {
      buffer: buf,
      filename: `MyGPTArchive_${safeProfile}_Backup_${stamp}.zip`,
      contentType: 'application/zip',
    };
  });
}

export async function generateExport(params: {
  scope: ExportScope;
  format: ExportFormat;
  id?: string;
  selectedIds?: string[];
}): Promise<{ buffer: Buffer; filename: string; contentType: string }> {
  const db = getDb();
  const attachmentsDir = getCurrentAttachmentsDir();

  // Full archive SQLite + attachments backup ZIP (scoped to current profile)
  if (params.format === 'backup_zip') {
    return generateProfileBackupZip(getCurrentProfileId());
  }

  let conversationIds: string[] = [];
  let baseTitle = 'my-gpt-archive';
  let mergeMeta: { id: string; title: string; description: string; created_at: number } | null = null;

  if (params.scope === 'conversation' && params.id) {
    conversationIds = [params.id];
  } else if (params.scope === 'merge' && params.id) {
    const mergeRow = db
      .prepare('SELECT id, title, description, created_at FROM merges WHERE id = ?')
      .get(params.id) as { id: string; title: string; description: string; created_at: number } | undefined;
    if (!mergeRow) throw new Error('Merged collection not found.');
    mergeMeta = mergeRow;
    baseTitle = sanitizeFilename(mergeRow.title);
    const items = db
      .prepare('SELECT conversation_id FROM merge_items WHERE merge_id = ? ORDER BY position ASC')
      .all(params.id) as Array<{ conversation_id: string }>;
    conversationIds = items.map((i) => i.conversation_id);
  } else if (params.scope === 'selected' && Array.isArray(params.selectedIds)) {
    conversationIds = params.selectedIds;
    baseTitle = `selected-${conversationIds.length}-conversations`;
  } else if (params.scope === 'folder' && params.id) {
    const folderRow = db.prepare('SELECT name FROM folders WHERE id = ?').get(params.id) as
      | { name: string }
      | undefined;
    baseTitle = sanitizeFilename(folderRow?.name || 'folder-export');
    const folderIds = collectSubfolderIds(params.id);
    const placeholders = folderIds.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT id FROM conversations WHERE folder_id IN (${placeholders}) AND is_trashed = 0 AND merged_into_id IS NULL ORDER BY created_at ASC`
      )
      .all(...folderIds) as Array<{ id: string }>;
    conversationIds = rows.map((r) => r.id);
  } else if (params.scope === 'project' && params.id) {
    const projRow = db.prepare('SELECT name FROM projects WHERE id = ?').get(params.id) as
      | { name: string }
      | undefined;
    baseTitle = sanitizeFilename(projRow?.name || 'project-export');
    const rows = db
      .prepare(
        'SELECT id FROM conversations WHERE project_id = ? AND is_trashed = 0 AND merged_into_id IS NULL ORDER BY created_at ASC'
      )
      .all(params.id) as Array<{ id: string }>;
    conversationIds = rows.map((r) => r.id);
  } else {
    const profile = getProfileRecord(getCurrentProfileId());
    baseTitle = profile ? `${sanitizeFilename(profile.name)}-archive` : 'my-gpt-archive-full';
    const rows = db
      .prepare('SELECT id FROM conversations WHERE is_trashed = 0 AND merged_into_id IS NULL ORDER BY updated_at DESC')
      .all() as Array<{ id: string }>;
    conversationIds = rows.map((r) => r.id);
  }

  const conversations = loadConversationsForExport(conversationIds);
  if (params.scope === 'conversation' && conversations[0]) {
    baseTitle = sanitizeFilename(conversations[0].title);
  }

  if (params.format === 'json') {
    const profile = getProfileRecord(getCurrentProfileId());
    const payload =
      params.scope === 'merge' && mergeMeta
        ? {
            exported_at: new Date().toISOString(),
            profile_id: profile?.id || null,
            profile_name: profile?.name || null,
            type: 'virtual_merge',
            merge: mergeMeta,
            conversations,
          }
        : params.scope === 'conversation' && conversations.length === 1
        ? conversations[0]
        : {
            exported_at: new Date().toISOString(),
            profile_id: profile?.id || null,
            profile_name: profile?.name || null,
            scope: params.scope,
            count: conversations.length,
            conversations,
          };

    return {
      buffer: Buffer.from(JSON.stringify(payload, null, 2), 'utf8'),
      filename: `${baseTitle}.json`,
      contentType: 'application/json; charset=utf-8',
    };
  }

  if (params.format === 'markdown') {
    const chunks: string[] = [];
    if (mergeMeta) {
      chunks.push(`# ${mergeMeta.title}`);
      if (mergeMeta.description) {
        chunks.push('');
        chunks.push(mergeMeta.description);
      }
      chunks.push('');
      chunks.push(
        `*Merged Collection (${conversations.length} source conversations) · Exported ${new Date().toISOString()}*`
      );
      chunks.push('');
      chunks.push('---');
      chunks.push('');
    }
    conversations.forEach((conv, idx) => {
      if (mergeMeta) {
        chunks.push(
          `<!-- Source Part ${idx + 1}: ${conv.title} (ID: ${conv.id}, External ID: ${conv.external_id || 'none'}) -->`
        );
        chunks.push(`## Part ${idx + 1}: ${conv.title}`);
        chunks.push('');
      }
      chunks.push(renderConversationMarkdown(conv));
      if (idx < conversations.length - 1) {
        chunks.push('\n\n---\n\n');
      }
    });
    return {
      buffer: Buffer.from(chunks.join('\n'), 'utf8'),
      filename: `${baseTitle}.md`,
      contentType: 'text/markdown; charset=utf-8',
    };
  }

  if (params.format === 'txt') {
    const chunks: string[] = [];
    if (mergeMeta) {
      chunks.push(`MERGED COLLECTION: ${mergeMeta.title}`);
      chunks.push(`SOURCE CONVERSATIONS: ${conversations.length}`);
      chunks.push('='.repeat(72));
      chunks.push('');
    }
    conversations.forEach((conv, idx) => {
      if (mergeMeta) {
        chunks.push(`>>> PART ${idx + 1}: ${conv.title} (ID: ${conv.id})`);
      }
      chunks.push(renderConversationText(conv));
      chunks.push('');
    });
    return {
      buffer: Buffer.from(chunks.join('\n'), 'utf8'),
      filename: `${baseTitle}.txt`,
      contentType: 'text/plain; charset=utf-8',
    };
  }

  if (params.format === 'csv') {
    const header = [
      'conversation_id',
      'external_id',
      'conversation_title',
      'source',
      'project',
      'folder',
      'tags',
      'message_id',
      'external_message_id',
      'sequence_order',
      'is_active_branch',
      'role',
      'author_name',
      'created_at',
      'content',
    ];
    const rows = [header.join(',')];
    for (const conv of conversations) {
      for (const msg of conv.messages) {
        rows.push(
          [
            conv.id,
            conv.external_id || '',
            conv.title,
            conv.source,
            conv.project_name || '',
            conv.folder_name || '',
            conv.tags.join('; '),
            msg.id,
            msg.external_message_id || '',
            msg.sequence_order,
            msg.is_active_branch,
            msg.role,
            msg.author_name,
            msg.created_at ? formatDateIso(msg.created_at) : '',
            msg.content,
          ]
            .map(csvEscape)
            .join(',')
        );
      }
    }
    return {
      buffer: Buffer.from(rows.join('\n'), 'utf8'),
      filename: `${baseTitle}.csv`,
      contentType: 'text/csv; charset=utf-8',
    };
  }

  // Notion-compatible export ZIP
  const zip = new JSZip();
  const rootDir = 'Notion_Export';
  const indexRows: string[] = [
    `# ${mergeMeta ? mergeMeta.title : 'My GPT Archive — Notion Export'}`,
    '',
    `Exported on ${new Date().toISOString()} · ${conversations.length} conversation(s)`,
    '',
    '| Title | Source | Project | Folder | Created | File |',
    '| --- | --- | --- | --- | --- | --- |',
  ];

  const usedPaths = new Set<string>();

  for (const conv of conversations) {
    const projSeg = conv.project_name ? sanitizeFilename(conv.project_name) : 'Uncategorized';
    const folderSegs = getFolderPathSegments(conv.folder_id);
    const dirSegments = [rootDir, projSeg, ...folderSegs];
    const slug = sanitizeFilename(conv.title);
    let mdRelPath = [...dirSegments, `${slug}.md`].join('/');
    let counter = 2;
    while (usedPaths.has(mdRelPath)) {
      mdRelPath = [...dirSegments, `${slug} (${counter++}).md`].join('/');
    }
    usedPaths.add(mdRelPath);

    const attFolderRel = [...dirSegments, 'attachments', conv.id.slice(0, 8)].join('/');
    const attRelativeFromMd = `./attachments/${conv.id.slice(0, 8)}`;

    for (const msg of conv.messages) {
      for (const att of msg.attachments) {
        if (att.file_path) {
          const fullDisk = path.resolve(attachmentsDir, att.file_path);
          if (fullDisk.startsWith(attachmentsDir) && fs.existsSync(fullDisk)) {
            zip.file(`${attFolderRel}/${path.basename(att.file_path)}`, fs.readFileSync(fullDisk));
          }
        }
      }
    }

    const mdBody = renderConversationMarkdown(conv, { attachmentPrefix: attRelativeFromMd });
    zip.file(mdRelPath, mdBody);

    indexRows.push(
      `| ${conv.title.replace(/\|/g, '\\|')} | ${conv.source} | ${conv.project_name || '-'} | ${conv.folder_name || '-'} | ${formatDateIso(conv.created_at).slice(0, 10)} | [${slug}.md](./${mdRelPath.replace(`${rootDir}/`, '')}) |`
    );
  }

  if (mergeMeta) {
    const combinedMd = [
      `# ${mergeMeta.title} (Merged Continuous Document)`,
      '',
      mergeMeta.description || '',
      '',
      ...conversations.map(
        (c, i) => `## Part ${i + 1}: ${c.title}\n\n` + renderConversationMarkdown(c)
      ),
    ].join('\n\n---\n\n');
    zip.file(`${rootDir}/${sanitizeFilename(mergeMeta.title)}_Combined.md`, combinedMd);
  }

  zip.file(`${rootDir}/Index.md`, indexRows.join('\n'));
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return {
    buffer: buf,
    filename: `${baseTitle}-notion-export.zip`,
    contentType: 'application/zip',
  };
}

function assertSafeZipEntryPath(entryPath: string): string {
  if (!entryPath || entryPath.includes('\0')) {
    throw new Error(`Unsafe ZIP entry path detected: "${entryPath}"`);
  }
  const normalized = entryPath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Absolute ZIP entry path rejected: "${entryPath}"`);
  }
  const segments = normalized.split('/');
  if (segments.some((s) => s === '..')) {
    throw new Error(`Path traversal attempt rejected in ZIP entry: "${entryPath}"`);
  }
  return normalized;
}

interface ParsedBackupBundle {
  zip: JSZip;
  manifest: Record<string, unknown>;
  sqliteBuf: Buffer;
  sqliteDigest: ReturnType<typeof computeDatabaseVerificationDigest>;
  profileSettingsJson: Record<string, unknown> | null;
  attachmentEntries: Array<{ relPath: string; entry: JSZip.JSZipObject }>;
  inspection: BackupInspectionResult;
}

async function parseAndValidateBackupZip(buffer: Buffer): Promise<ParsedBackupBundle> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch {
    throw new Error('Invalid or corrupted ZIP file.');
  }

  // 1. Path traversal guard across ALL entries
  for (const entryPath of Object.keys(zip.files)) {
    assertSafeZipEntryPath(entryPath);
  }

  // 2. Reject external ChatGPT / Claude exports passed to Restore
  const hasConversationsJson = Boolean(zip.file('conversations.json'));
  const sqliteEntry = zip.file('archive.sqlite');
  const manifestEntry = zip.file('manifest.json');

  if (hasConversationsJson && !sqliteEntry) {
    throw new Error(
      'This ZIP looks like an external ChatGPT conversation export, not a My GPT Archive Backup ZIP. Use "Import" instead of "Restore".'
    );
  }

  if (!sqliteEntry) {
    throw new Error(
      'Invalid My GPT Archive backup ZIP: missing required "archive.sqlite" database file.'
    );
  }

  if (!manifestEntry) {
    throw new Error(
      'Invalid My GPT Archive backup ZIP: missing required "manifest.json" file.'
    );
  }

  // 3. Read & validate manifest
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(await manifestEntry.async('string')) as Record<string, unknown>;
  } catch {
    throw new Error('Invalid backup ZIP: manifest.json is malformed JSON.');
  }

  if (manifest.app !== 'My GPT Archive') {
    throw new Error(
      'Invalid backup ZIP: manifest.json does not identify a My GPT Archive backup.'
    );
  }

  const rawVersion =
    typeof manifest.backup_format_version === 'number' ? manifest.backup_format_version : 1;
  if (!Number.isInteger(rawVersion) || rawVersion < 1 || rawVersion > BACKUP_FORMAT_VERSION) {
    throw new Error(
      `Unsupported backup format version (${String(manifest.backup_format_version)}). Supported versions: 1–${BACKUP_FORMAT_VERSION}.`
    );
  }

  // 4. Verify SQLite file header, integrity_check, required schema & message digest
  const sqliteBuf = await sqliteEntry.async('nodebuffer');
  if (
    sqliteBuf.length < 16 ||
    sqliteBuf.subarray(0, 16).toString('utf8') !== 'SQLite format 3\0'
  ) {
    throw new Error('Invalid backup ZIP: archive.sqlite is corrupted or not a valid SQLite database.');
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-gpt-backup-check-'));
  const tmpSqlitePath = path.join(tmpDir, 'archive.sqlite');
  let sqliteDigest: ReturnType<typeof computeDatabaseVerificationDigest>;
  let tableCounts = {
    projects: 0,
    folders: 0,
    tags: 0,
    merges: 0,
    notes: 0,
    knowledge_pages: 0,
  };

  try {
    fs.writeFileSync(tmpSqlitePath, sqliteBuf);
    const checkDb = new DatabaseSync(tmpSqlitePath, { readOnly: true });
    try {
      const integrityRow = checkDb.prepare('PRAGMA integrity_check;').get() as
        | { integrity_check?: string }
        | undefined;
      if (!integrityRow || integrityRow.integrity_check !== 'ok') {
        throw new Error(
          `SQLite integrity check failed: ${integrityRow?.integrity_check || 'unknown error'}`
        );
      }

      const requiredTables = ['conversations', 'messages', 'projects', 'folders', 'tags', 'settings'];
      for (const tbl of requiredTables) {
        const exists = checkDb
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
          .get(tbl);
        if (!exists) {
          throw new Error(`Backup database is missing required table "${tbl}".`);
        }
      }

      tableCounts = {
        projects: Number((checkDb.prepare('SELECT COUNT(*) as c FROM projects').get() as { c: number }).c || 0),
        folders: Number((checkDb.prepare('SELECT COUNT(*) as c FROM folders').get() as { c: number }).c || 0),
        tags: Number((checkDb.prepare('SELECT COUNT(*) as c FROM tags').get() as { c: number }).c || 0),
        merges: Number(
          checkDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='merges'").get()
            ? ((checkDb.prepare('SELECT COUNT(*) as c FROM merges').get() as { c: number }).c || 0)
            : 0
        ),
        notes: Number(
          checkDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='notes'").get()
            ? ((checkDb.prepare('SELECT COUNT(*) as c FROM notes').get() as { c: number }).c || 0)
            : 0
        ),
        knowledge_pages: Number(
          checkDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='knowledge_pages'").get()
            ? ((checkDb.prepare('SELECT COUNT(*) as c FROM knowledge_pages').get() as { c: number }).c || 0)
            : 0
        ),
      };
    } finally {
      checkDb.close();
    }

    sqliteDigest = computeDatabaseVerificationDigest(tmpSqlitePath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 5. Integrity checksums check (when present in manifest v2)
  const warnings: string[] = [];
  let integrityVerified = false;
  const integrityObj =
    manifest.integrity && typeof manifest.integrity === 'object'
      ? (manifest.integrity as Record<string, unknown>)
      : null;

  if (integrityObj) {
    if (
      typeof integrityObj.archive_sqlite_sha256 === 'string' &&
      integrityObj.archive_sqlite_sha256 !== sha256Buffer(sqliteBuf)
    ) {
      throw new Error(
        'Backup integrity check failed: archive.sqlite SHA-256 checksum does not match manifest.'
      );
    }
    if (typeof integrityObj.archive_export_json_sha256 === 'string') {
      const exportEntry = zip.file('archive_export.json');
      if (!exportEntry) {
        throw new Error(
          'Backup integrity check failed: missing archive_export.json referenced by manifest.'
        );
      }
      const exportBuf = await exportEntry.async('nodebuffer');
      if (integrityObj.archive_export_json_sha256 !== sha256Buffer(exportBuf)) {
        throw new Error(
          'Backup integrity check failed: archive_export.json SHA-256 checksum does not match manifest.'
        );
      }
    }
    if (
      typeof integrityObj.messages_content_sha256 === 'string' &&
      integrityObj.messages_content_sha256 !== sqliteDigest.content_sha256
    ) {
      throw new Error(
        'Backup integrity check failed: message content digest does not match manifest.'
      );
    }
    integrityVerified = true;
  } else {
    warnings.push('Legacy backup (v1): manifest does not include SHA-256 checksums, verified via SQLite integrity_check.');
  }

  // Verify manifest counts if recorded
  if (
    typeof manifest.conversation_count === 'number' &&
    manifest.conversation_count !== sqliteDigest.conversations
  ) {
    throw new Error(
      `Backup count mismatch: manifest lists ${manifest.conversation_count} conversations, database contains ${sqliteDigest.conversations}.`
    );
  }

  // Validate attachments and checksums
  const attachmentEntries: Array<{ relPath: string; entry: JSZip.JSZipObject }> = [];
  const expectedAttHashes =
    integrityObj?.attachments_sha256 && typeof integrityObj.attachments_sha256 === 'object'
      ? (integrityObj.attachments_sha256 as Record<string, string>)
      : null;

  for (const [entryPath, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    const normalized = assertSafeZipEntryPath(entryPath);
    if (normalized.startsWith('attachments/')) {
      const relPath = normalized.slice('attachments/'.length);
      if (!relPath) continue;
      if (expectedAttHashes && expectedAttHashes[relPath]) {
        const buf = await entry.async('nodebuffer');
        if (sha256Buffer(buf) !== expectedAttHashes[relPath]) {
          throw new Error(`Attachment integrity check failed for "${relPath}".`);
        }
      }
      attachmentEntries.push({ relPath, entry });
    }
  }

  let profileSettingsJson: Record<string, unknown> | null = null;
  const profileSettingsEntry = zip.file('profile-settings.json');
  if (profileSettingsEntry) {
    try {
      profileSettingsJson = JSON.parse(await profileSettingsEntry.async('string')) as Record<
        string,
        unknown
      >;
    } catch {
      warnings.push('profile-settings.json in backup could not be parsed; database settings will still be preserved.');
    }
  }

  const profileName =
    typeof manifest.profile_name === 'string' && manifest.profile_name.trim()
      ? manifest.profile_name.trim()
      : 'Restored Archive';
  const existingProfiles = listRegisteredProfiles();
  const hasNameCollision = existingProfiles.some(
    (p) => p.name.toLowerCase() === profileName.toLowerCase()
  );

  return {
    zip,
    manifest,
    sqliteBuf,
    sqliteDigest,
    profileSettingsJson,
    attachmentEntries,
    inspection: {
      valid: true,
      app: String(manifest.app),
      backup_format_version: rawVersion,
      app_version: typeof manifest.app_version === 'string' ? manifest.app_version : null,
      profile_id: typeof manifest.profile_id === 'string' ? manifest.profile_id : null,
      profile_name: profileName,
      exported_at:
        typeof manifest.exported_at === 'string'
          ? manifest.exported_at
          : typeof manifest.backup_created_at === 'string'
          ? manifest.backup_created_at
          : null,
      counts: {
        conversations: sqliteDigest.conversations,
        messages: sqliteDigest.messages,
        projects: tableCounts.projects,
        folders: tableCounts.folders,
        tags: tableCounts.tags,
        merges: tableCounts.merges,
        notes: tableCounts.notes,
        knowledge_pages: tableCounts.knowledge_pages,
        attachments: attachmentEntries.length,
      },
      integrity_verified: integrityVerified || rawVersion === 1,
      has_name_collision: hasNameCollision,
      warnings,
    },
  };
}

export async function inspectBackupZip(buffer: Buffer): Promise<BackupInspectionResult> {
  const parsed = await parseAndValidateBackupZip(buffer);
  return parsed.inspection;
}

function readDbSettingsMap(dbPath: string): Record<string, string> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{
      key: string;
      value: string;
    }>;
    const out: Record<string, string> = {};
    for (const r of rows) out[r.key] = r.value;
    return out;
  } catch {
    return {};
  } finally {
    db.close();
  }
}

export async function restoreProfileFromBackupZip(
  buffer: Buffer,
  options: {
    mode: 'new_profile' | 'existing_profile';
    targetProfileId?: string;
    newProfileName?: string;
    confirm?: boolean;
  }
): Promise<{
  profile_id: string;
  profile_name: string;
  restored_conversations: number;
  restored_messages: number;
  restored_attachments: number;
  pre_restore_backup_path?: string;
}> {
  const bundle = await parseAndValidateBackupZip(buffer);

  if (options.mode === 'new_profile') {
    const desiredName = (options.newProfileName || bundle.inspection.profile_name || 'Restored Profile').trim();
    if (!desiredName) {
      throw new Error('Please specify a name for the restored profile.');
    }
    const existingProfiles = listRegisteredProfiles();
    if (existingProfiles.some((p) => p.name.toLowerCase() === desiredName.toLowerCase())) {
      throw new Error(
        `A profile named "${desiredName}" already exists. Choose a different profile name.`
      );
    }

    // Always allocate a brand-new permanent UUID so existing profiles are never overwritten
    const newId = crypto.randomUUID();
    const paths = ensureProfileDirectories(newId);

    try {
      fs.writeFileSync(paths.dbPath, bundle.sqliteBuf);

      let restoredAttachments = 0;
      for (const item of bundle.attachmentEntries) {
        const target = path.resolve(paths.attachmentsDir, item.relPath);
        if (!target.startsWith(paths.attachmentsDir + path.sep)) continue;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, await item.entry.async('nodebuffer'));
        restoredAttachments++;
      }

      // Initialize & verify actual message content inside the new profile
      const db = reinitializeDb(newId);
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        // ignore
      }

      const verified = computeDatabaseVerificationDigest(paths.dbPath);
      if (
        verified.conversations !== bundle.sqliteDigest.conversations ||
        verified.messages !== bundle.sqliteDigest.messages ||
        verified.content_sha256 !== bundle.sqliteDigest.content_sha256
      ) {
        throw new Error('Post-restore message content verification failed.');
      }

      const now = Date.now();
      const newProfile = {
        id: newId,
        name: desiredName,
        created_at: now,
        updated_at: now,
      };
      const dbSettings = readDbSettingsMap(paths.dbPath);
      const rawSettingsFromJson =
        bundle.profileSettingsJson?.settings &&
        typeof bundle.profileSettingsJson.settings === 'object'
          ? (bundle.profileSettingsJson.settings as Record<string, string>)
          : {};
      writeProfileSettingsJson(newProfile, { ...rawSettingsFromJson, ...dbSettings });

      const appSettings = getApplicationSettings();
      saveApplicationSettings({
        ...appSettings,
        profiles: [...appSettings.profiles, newProfile],
      });

      return {
        profile_id: newProfile.id,
        profile_name: newProfile.name,
        restored_conversations: verified.conversations,
        restored_messages: verified.messages,
        restored_attachments: restoredAttachments,
      };
    } catch (err) {
      closeDb(newId);
      try {
        if (fs.existsSync(paths.profileDir)) {
          rmSyncWithRetry(paths.profileDir);
        }
      } catch {
        // ignore cleanup
      }
      throw err;
    }
  }

  // Mode B: Restore into an Existing Profile (with automatic pre-restore backup & rollback safety)
  if (!options.confirm) {
    throw new Error('Restoring into an existing profile requires explicit user confirmation.');
  }
  const targetId = options.targetProfileId || getCurrentProfileId();
  const targetProfile = getProfileRecord(targetId);
  if (!targetProfile) {
    throw new Error('Destination profile not found.');
  }

  return withProfileLock(targetId, async () => {
    const targetPaths = getProfilePaths(targetId);
    ensureProfileDirectories(targetId);

    // 1. Create complete automatic pre-restore backup ZIP + filesystem snapshot
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const preRestoreZipPath = path.join(
      BACKUPS_DIR,
      `pre-restore-${targetId}-${stamp}.zip`
    );
    const safetySnapshotDir = path.join(
      BACKUPS_DIR,
      `snapshot-${targetId}-${stamp}`
    );
    fs.mkdirSync(BACKUPS_DIR, { recursive: true });
    fs.mkdirSync(safetySnapshotDir, { recursive: true });

    const preBackup = await generateProfileBackupZip(targetId);
    fs.writeFileSync(preRestoreZipPath, preBackup.buffer);

    closeDb(targetId);

    // Raw filesystem snapshot for instant rollback if swap fails
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(targetPaths.dbPath + suffix)) {
        copyFileSyncWithRetry(
          targetPaths.dbPath + suffix,
          path.join(safetySnapshotDir, `archive.sqlite${suffix}`)
        );
      }
    }
    if (fs.existsSync(targetPaths.attachmentsDir)) {
      cpSyncWithRetry(targetPaths.attachmentsDir, path.join(safetySnapshotDir, 'attachments'));
    }

    // 2. Stage restored files in isolated staging dir first
    const stagingDir = path.join(
      path.dirname(targetPaths.profileDir),
      `.restore-staging-${crypto.randomUUID()}`
    );
    const stagingAttDir = path.join(stagingDir, 'attachments');
    const dbSwapTmp = path.join(
      targetPaths.profileDir,
      `.archive.sqlite.restore-tmp-${crypto.randomUUID()}`
    );
    const attSwapTmp = path.join(
      targetPaths.profileDir,
      `.attachments.restore-tmp-${crypto.randomUUID()}`
    );
    const oldAttBackup = path.join(
      targetPaths.profileDir,
      `.attachments.old-${crypto.randomUUID()}`
    );
    fs.mkdirSync(stagingAttDir, { recursive: true });

    try {
      const stagedDbPath = path.join(stagingDir, 'archive.sqlite');
      fs.writeFileSync(stagedDbPath, bundle.sqliteBuf);

      let restoredAttachments = 0;
      for (const item of bundle.attachmentEntries) {
        const dest = path.resolve(stagingAttDir, item.relPath);
        if (!dest.startsWith(stagingAttDir + path.sep)) continue;
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, await item.entry.async('nodebuffer'));
        restoredAttachments++;
      }

      // Copy into same-directory temp targets first, then perform retry-safe atomic swaps
      copyFileSyncWithRetry(stagedDbPath, dbSwapTmp);
      cpSyncWithRetry(stagingAttDir, attSwapTmp);

      for (const suffix of ['-wal', '-shm']) {
        unlinkSyncWithRetry(targetPaths.dbPath + suffix);
      }
      renameSyncWithRetry(dbSwapTmp, targetPaths.dbPath);

      if (fs.existsSync(targetPaths.attachmentsDir)) {
        renameSyncWithRetry(targetPaths.attachmentsDir, oldAttBackup);
      }
      renameSyncWithRetry(attSwapTmp, targetPaths.attachmentsDir);

      const restoredDb = reinitializeDb(targetId);
      try {
        restoredDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        // ignore
      }

      const verified = computeDatabaseVerificationDigest(targetPaths.dbPath);
      const actualAtts = countFilesRecursive(targetPaths.attachmentsDir);
      if (
        verified.conversations !== bundle.sqliteDigest.conversations ||
        verified.messages !== bundle.sqliteDigest.messages ||
        verified.content_sha256 !== bundle.sqliteDigest.content_sha256
      ) {
        throw new Error('Post-restore message content verification failed.');
      }

      const dbSettings = readDbSettingsMap(targetPaths.dbPath);
      const rawSettingsFromJson =
        bundle.profileSettingsJson?.settings &&
        typeof bundle.profileSettingsJson.settings === 'object'
          ? (bundle.profileSettingsJson.settings as Record<string, string>)
          : {};
      writeProfileSettingsJson(targetProfile, { ...rawSettingsFromJson, ...dbSettings });

      // Remove temporary rollback directories (keep preRestoreZipPath as safety backup!)
      rmSyncWithRetry(oldAttBackup);
      rmSyncWithRetry(safetySnapshotDir);

      return {
        profile_id: targetProfile.id,
        profile_name: targetProfile.name,
        restored_conversations: verified.conversations,
        restored_messages: verified.messages,
        restored_attachments: Math.max(restoredAttachments, actualAtts.count),
        pre_restore_backup_path: preRestoreZipPath,
      };
    } catch (err) {
      // Rollback cleanly so destination profile remains intact
      closeDb(targetId);
      try {
        for (const suffix of ['', '-wal', '-shm']) {
          unlinkSyncWithRetry(targetPaths.dbPath + suffix);
          const snapDb = path.join(safetySnapshotDir, `archive.sqlite${suffix}`);
          if (fs.existsSync(snapDb)) {
            const rollbackTmp = `${targetPaths.dbPath}${suffix}.rollback-tmp-${crypto.randomUUID()}`;
            copyFileSyncWithRetry(snapDb, rollbackTmp);
            renameSyncWithRetry(rollbackTmp, targetPaths.dbPath + suffix);
          }
        }
        rmSyncWithRetry(targetPaths.attachmentsDir);
        const snapAtt = path.join(safetySnapshotDir, 'attachments');
        if (fs.existsSync(oldAttBackup)) {
          renameSyncWithRetry(oldAttBackup, targetPaths.attachmentsDir);
        } else if (fs.existsSync(snapAtt)) {
          cpSyncWithRetry(snapAtt, targetPaths.attachmentsDir);
        } else {
          fs.mkdirSync(targetPaths.attachmentsDir, { recursive: true });
        }
        reinitializeDb(targetId);
      } catch (rollbackErr) {
        console.error('[My GPT Archive] Rollback error after failed restore:', rollbackErr);
      }
      throw err;
    } finally {
      try {
        unlinkSyncWithRetry(dbSwapTmp);
        rmSyncWithRetry(attSwapTmp);
        rmSyncWithRetry(stagingDir);
      } catch {
        // best-effort staging cleanup
      }
    }
  });
}

// Keep backward-compatible wrapper if called directly
export async function restoreFromBackupZip(buffer: Buffer): Promise<{
  restored_conversations: number;
  restored_attachments: number;
}> {
  const res = await restoreProfileFromBackupZip(buffer, {
    mode: 'existing_profile',
    targetProfileId: getCurrentProfileId(),
    confirm: true,
  });
  return {
    restored_conversations: res.restored_conversations,
    restored_attachments: res.restored_attachments,
  };
}
