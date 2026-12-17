import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import {
  closeDb,
  getCurrentAttachmentsDir,
  getCurrentDbPath,
  getCurrentProfileDir,
  getCurrentProfileId,
  getDb,
  runTransaction,
  sanitizeFtsQuery,
  syncConversationFts,
  syncKnowledgeFts,
  syncNoteFts,
} from './db.ts';
import {
  getApplicationSettings,
  getProfileRecord,
  getProfileStorageStats,
  isLegacyFallbackActive,
  isValidProfileId,
  listRegisteredProfiles,
  registerNewProfile,
  removeRegisteredProfile,
  renameRegisteredProfile,
  runWithProfileContext,
  withProfileLock,
  writeProfileSettingsJson,
} from './profiles.ts';
import { commitImportSession, inspectUploadedFile, inspectUploadedFiles } from './importers.ts';
import {
  generateExport,
  generateProfileBackupZip,
  inspectBackupZip,
  restoreFromBackupZip,
  restoreProfileFromBackupZip,
} from './exporters.ts';
import {
  getKnowledgePageById,
  runExternalAiKnowledgeExtraction,
  runLocalKnowledgeExtraction,
  saveKnowledgePage,
} from './knowledge.ts';
import {
  listOllamaModels,
  testAiProviderConnection,
  testOllamaChatModelConnection,
  testOllamaEmbeddingModelConnection,
  type AiProviderType,
} from './aiProvider.ts';
import {
  annotateSidebarProjectsWithArchive,
  parseSidebarListContent,
} from './sidebarListParser.ts';
import {
  applySortChatsDecisions,
  getSortChatsJob,
  retrySortChatsJob,
  startSortChatsJob,
  stopSortChatsJob,
} from './sortChats.ts';
import {
  applyTitleMatchDecisions,
  parseTitleMatchFiles,
  parseTitleMatchText,
  previewTitleMatchSort,
} from './titleMatchSort.ts';
import {
  deleteTrueMergeHiddenSources,
  getTrueMergeInfoForConversation,
  listTrueMerges,
  performTrueMerge,
  unmergeTrueMerge,
} from './trueMerge.ts';
import {
  approveAssistantActivity,
  cancelAssistantRequest,
  createAssistantSession,
  deleteAssistantSession,
  getAssistantSessionDetail,
  listAssistantActivities,
  listAssistantSessions,
  rejectAssistantActivity,
  submitAssistantInstruction,
  undoAssistantActivity,
  undoLatestAssistantActivity,
  updateAssistantSession,
  type AssistantPermissionLevel,
} from './assistant.ts';
import {
  DATA_DIR_RESOLUTION,
  getAppVersion,
  readAppVersionManifest,
  UPDATER_DATA_DIR,
  USER_DATA_ROOT_DIR,
} from './appPaths.ts';
import { getGitHubCredentialStatus, sanitizeSecretFromText } from './credentials.ts';
import {
  applyBatchOrderingRepair,
  applyConversationOrderingRepair,
  listOrderingSnapshots,
  previewConversationOrderingRepair,
  scanArchiveOrderingIssues,
  undoOrderingRepair,
  type ProposedMessageOrderEntry,
} from './orderingRepair.ts';
import { getRuntimeBuildInfo } from './buildInfo.ts';
import {
  checkForGitHubUpdates,
  connectAndVerifyGitHubToken,
  disconnectGitHubCredentials,
  getLastUpdateCheckRecord,
} from './githubUpdater.ts';
import { LATEST_SCHEMA_VERSION } from './migrations.ts';
import { readUpdateStatus, startSelfUpdateInstallation } from './updaterManager.ts';
import { inspectImageBuffer, sanitizeSvgBuffer } from './imageAssets.ts';
import {
  hydrateMessageAttachmentsOnRead,
  relinkAndRestoreExistingImages,
  scanExistingConversationImages,
} from './imageRecovery.ts';
import type {
  ArchiveMessage,
  ArchiveStats,
  ConversationSummary,
  Folder,
  Note,
  Project,
  SearchResultItem,
  Tag,
  VirtualMerge,
} from '../src/types/archive.ts';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 250 * 1024 * 1024 },
});

function hydrateTagsForConversations(convIds: string[]): Map<string, Tag[]> {
  const map = new Map<string, Tag[]>();
  if (convIds.length === 0) return map;
  const db = getDb();
  const placeholders = convIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT ct.conversation_id, t.id, t.name, t.created_at
       FROM conversation_tags ct
       JOIN tags t ON ct.tag_id = t.id
       WHERE ct.conversation_id IN (${placeholders})
       ORDER BY t.name ASC`
    )
    .all(...convIds) as Array<{ conversation_id: string; id: string; name: string; created_at: number }>;

  for (const r of rows) {
    const arr = map.get(r.conversation_id) || [];
    arr.push({ id: r.id, name: r.name, created_at: r.created_at });
    map.set(r.conversation_id, arr);
  }
  return map;
}

function getAllSubfolderIds(rootId: string): string[] {
  const db = getDb();
  const all = db.prepare('SELECT id, parent_id FROM folders').all() as Array<{
    id: string;
    parent_id: string | null;
  }>;
  const set = new Set<string>([rootId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const f of all) {
      if (f.parent_id && set.has(f.parent_id) && !set.has(f.id)) {
        set.add(f.id);
        changed = true;
      }
    }
  }
  return Array.from(set);
}

export function createApiRouter(onShutdown?: () => void): express.Router {
  const router = express.Router();

  // --- Profile Context Resolution Middleware (supports simultaneous multi-tab sessions) ---
  router.use((req, res, next) => {
    const appSettings = getApplicationSettings();
    const headerId = req.header('x-profile-id')?.trim();
    const queryId = typeof req.query.profile === 'string' ? req.query.profile.trim() : '';
    const requestedId = headerId || queryId;

    // Profile, health & updater endpoints do not fail if active tab header is stale
    if (req.path.startsWith('/profiles') || req.path === '/health' || req.path.startsWith('/updates')) {
      const safeId =
        requestedId && appSettings.profiles.some((p) => p.id === requestedId)
          ? requestedId
          : appSettings.default_profile_id;
      runWithProfileContext(safeId, () => next());
      return;
    }

    if (requestedId) {
      if (!isLegacyFallbackActive()) {
        if (!isValidProfileId(requestedId)) {
          res.status(400).json({ error: 'Invalid profile identifier.', code: 'INVALID_PROFILE_ID' });
          return;
        }
        const exists = appSettings.profiles.some((p) => p.id === requestedId);
        if (!exists) {
          res.status(404).json({ error: 'Selected profile no longer exists.', code: 'PROFILE_NOT_FOUND' });
          return;
        }
      }
      runWithProfileContext(requestedId, () => next());
      return;
    }

    runWithProfileContext(appSettings.default_profile_id, () => next());
  });

  // --- Multi-Profile Management Endpoints ---
  router.get('/profiles', (_req, res) => {
    const appSettings = getApplicationSettings();
    const profiles = appSettings.profiles.map((p) => {
      const storage = getProfileStorageStats(p.id);
      return {
        id: p.id,
        name: p.name,
        is_default: p.id === appSettings.default_profile_id,
        created_at: p.created_at,
        updated_at: p.updated_at,
        ...storage,
      };
    });
    res.json({
      default_profile_id: appSettings.default_profile_id,
      fallback_legacy: isLegacyFallbackActive(),
      migration: appSettings.migration || null,
      profiles,
    });
  });

  router.post('/profiles', (req, res) => {
    try {
      const name = String(req.body?.name || '').trim();
      const created = registerNewProfile(name);
      // Initialize SQLite schema immediately for the new profile
      const db = getDb(created.id);
      const count = (db.prepare('SELECT COUNT(*) as c FROM conversations').get() as { c: number }).c;
      const storage = getProfileStorageStats(created.id);
      res.status(201).json({
        profile: {
          ...created,
          is_default: false,
          ...storage,
          conversation_count: Number(count || 0),
        },
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create profile.' });
    }
  });

  router.patch('/profiles/:id', (req, res) => {
    try {
      const name = String(req.body?.name || '').trim();
      const updated = renameRegisteredProfile(req.params.id, name);
      const storage = getProfileStorageStats(updated.id);
      const appSettings = getApplicationSettings();
      res.json({
        profile: {
          ...updated,
          is_default: updated.id === appSettings.default_profile_id,
          ...storage,
        },
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to rename profile.' });
    }
  });

  router.delete('/profiles/:id', async (req, res) => {
    if (req.query.confirm !== 'true') {
      res.status(400).json({ error: 'Deleting a profile requires explicit confirmation (?confirm=true).' });
      return;
    }
    const targetId = req.params.id;
    try {
      await withProfileLock(targetId, async () => {
        closeDb(targetId);
        removeRegisteredProfile(targetId);
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to delete profile.' });
    }
  });

  router.get('/profiles/:id/backup', async (req, res) => {
    try {
      const profile = getProfileRecord(req.params.id);
      if (!profile) {
        res.status(404).json({ error: 'Profile not found.' });
        return;
      }
      const { buffer, filename, contentType } = await withProfileLock(profile.id, () =>
        generateProfileBackupZip(profile.id)
      );
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(buffer);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Backup generation failed.' });
    }
  });

  router.post('/profiles/restore/inspect', upload.single('file'), async (req, res) => {
    try {
      if (!req.file) {
        res.status(400).json({ error: 'No backup ZIP file uploaded.' });
        return;
      }
      const inspection = await inspectBackupZip(req.file.buffer);
      res.json(inspection);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Backup validation failed.' });
    }
  });

  router.post('/profiles/restore', upload.single('file'), async (req, res) => {
    try {
      if (!req.file) {
        res.status(400).json({ error: 'No backup ZIP file uploaded.' });
        return;
      }
      const mode = req.body.mode === 'existing_profile' ? 'existing_profile' : 'new_profile';
      const targetProfileId =
        typeof req.body.target_profile_id === 'string' ? req.body.target_profile_id.trim() : undefined;
      const newProfileName =
        typeof req.body.new_profile_name === 'string' ? req.body.new_profile_name.trim() : undefined;
      const confirm = req.body.confirm === 'true' || req.body.confirm === true;

      const result = await restoreProfileFromBackupZip(req.file.buffer, {
        mode,
        targetProfileId,
        newProfileName,
        confirm,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Backup restore failed.' });
    }
  });

  // --- Stats & System Info ---
  router.get('/stats', (_req, res) => {
    const db = getDb();
    const activeProfileId = getCurrentProfileId();
    const activeProfile = getProfileRecord(activeProfileId);
    const dbPath = getCurrentDbPath(activeProfileId);
    const attachmentsDir = getCurrentAttachmentsDir(activeProfileId);
    const counts = db
      .prepare(
        `SELECT
          COUNT(*) as total_conversations,
          SUM(CASE WHEN is_trashed = 0 AND is_archived = 0 THEN 1 ELSE 0 END) as active_conversations,
          SUM(CASE WHEN is_trashed = 0 AND is_archived = 0 AND (project_id IS NULL OR project_id = '') AND (folder_id IS NULL OR folder_id = '') THEN 1 ELSE 0 END) as uncategorized_conversations,
          SUM(CASE WHEN is_trashed = 0 AND is_archived = 0 AND project_id IS NOT NULL AND project_id != '' THEN 1 ELSE 0 END) as in_project_conversations,
          SUM(CASE WHEN is_trashed = 0 AND is_archived = 0 AND folder_id IS NOT NULL AND folder_id != '' THEN 1 ELSE 0 END) as in_folder_conversations,
          SUM(CASE WHEN is_trashed = 0 AND is_favorite = 1 THEN 1 ELSE 0 END) as favorite_conversations,
          SUM(CASE WHEN is_trashed = 0 AND is_archived = 1 THEN 1 ELSE 0 END) as archived_conversations,
          SUM(CASE WHEN is_trashed = 1 THEN 1 ELSE 0 END) as trashed_conversations
         FROM conversations
         WHERE merged_into_id IS NULL`
      )
      .get() as Record<string, number | null>;

    const msgCount = (
      db
        .prepare(
          `SELECT COUNT(*) as c FROM messages m
           JOIN conversations c ON m.conversation_id = c.id
           WHERE c.merged_into_id IS NULL`
        )
        .get() as { c: number }
    ).c;
    const mergeCount = (db.prepare('SELECT COUNT(*) as c FROM merges').get() as { c: number }).c;
    const trueMergeCount = (
      db.prepare("SELECT COUNT(*) as c FROM true_merges WHERE status = 'active'").get() as { c: number }
    ).c;
    const noteCount = (db.prepare('SELECT COUNT(*) as c FROM notes').get() as { c: number }).c;
    const knowledgeCount = (db.prepare('SELECT COUNT(*) as c FROM knowledge_pages').get() as { c: number }).c;
    const projCount = (db.prepare('SELECT COUNT(*) as c FROM projects').get() as { c: number }).c;
    const folderCount = (db.prepare('SELECT COUNT(*) as c FROM folders').get() as { c: number }).c;
    const tagCount = (db.prepare('SELECT COUNT(*) as c FROM tags').get() as { c: number }).c;

    let dbSize = 0;
    try {
      if (fs.existsSync(dbPath)) dbSize = fs.statSync(dbPath).size;
    } catch {
      // ignore
    }

    const stats: ArchiveStats = {
      total_conversations: Number(counts.total_conversations || 0),
      active_conversations: Number(counts.active_conversations || 0),
      uncategorized_conversations: Number(counts.uncategorized_conversations || 0),
      in_project_conversations: Number(counts.in_project_conversations || 0),
      in_folder_conversations: Number(counts.in_folder_conversations || 0),
      favorite_conversations: Number(counts.favorite_conversations || 0),
      archived_conversations: Number(counts.archived_conversations || 0),
      trashed_conversations: Number(counts.trashed_conversations || 0),
      total_messages: Number(msgCount || 0),
      total_merges: Number(mergeCount || 0),
      total_true_merges: Number(trueMergeCount || 0),
      total_notes: Number(noteCount || 0),
      total_knowledge_pages: Number(knowledgeCount || 0),
      total_projects: Number(projCount || 0),
      total_folders: Number(folderCount || 0),
      total_tags: Number(tagCount || 0),
      db_path: dbPath,
      attachments_path: attachmentsDir,
      db_size_bytes: dbSize,
      gemini_configured: Boolean(process.env.GEMINI_API_KEY),
      profile_id: activeProfile?.id || activeProfileId,
      profile_name: activeProfile?.name || 'Default Archive',
    };
    res.json(stats);
  });

  router.post('/system/shutdown', (_req, res) => {
    res.json({ ok: true, message: 'Shutting down My GPT Archive server.' });
    if (onShutdown) {
      setTimeout(onShutdown, 300);
    }
  });

  // --- Health & Self-Updater Endpoints ---
  router.get('/health', (_req, res) => {
    const buildInfo = getRuntimeBuildInfo();
    res.json({
      ok: true,
      app: 'My GPT Archive',
      version: buildInfo.version,
      installed_commit_sha: buildInfo.git_commit_sha,
      git_branch: buildInfo.git_branch,
      git_commit_short: buildInfo.git_commit_short,
      is_dirty: buildInfo.is_dirty,
      verification_status: buildInfo.verification_status,
      build_id: buildInfo.build_id,
      build_date: buildInfo.build_date,
      build_source: buildInfo.build_source,
      dist_stale: buildInfo.dist_stale,
      schema_version: LATEST_SCHEMA_VERSION,
      pid: process.pid,
      uptime_ms: Math.round(process.uptime() * 1000),
    });
  });

  router.get('/updates/status', (_req, res) => {
    const manifest = readAppVersionManifest();
    const buildInfo = getRuntimeBuildInfo();
    const credentialStatus = getGitHubCredentialStatus();
    const lastCheck = getLastUpdateCheckRecord();
    const updateStatus = readUpdateStatus();

    const preUpdateBackupsDir = path.join(USER_DATA_ROOT_DIR, 'backups');
    let preUpdateBackupCount = 0;
    try {
      if (fs.existsSync(preUpdateBackupsDir)) {
        preUpdateBackupCount = fs
          .readdirSync(preUpdateBackupsDir, { withFileTypes: true })
          .filter((d) => d.isDirectory() && d.name.startsWith('pre-update-')).length;
      }
    } catch {
      // ignore
    }

    res.json({
      current_version: buildInfo.version,
      package_version: buildInfo.package_version,
      version_consistent: buildInfo.version_consistent,
      installed_commit_sha: buildInfo.git_commit_sha,
      git_branch: buildInfo.git_branch,
      git_commit_short: buildInfo.git_commit_short,
      has_git: buildInfo.has_git,
      is_dirty: buildInfo.is_dirty,
      dirty_files_count: buildInfo.dirty_files_count,
      dist_stale: buildInfo.dist_stale,
      verification_status: buildInfo.verification_status,
      build_id: buildInfo.build_id,
      build_date: buildInfo.build_date,
      build_source: buildInfo.build_source,
      schema_version: LATEST_SCHEMA_VERSION,
      release_date: manifest.release_date || null,
      channel: buildInfo.channel || manifest.channel || 'main',
      data_root_dir: USER_DATA_ROOT_DIR,
      data_root_source: DATA_DIR_RESOLUTION.source,
      runtime_environment: DATA_DIR_RESOLUTION.environment,
      updater_dir: UPDATER_DATA_DIR,
      pre_update_backup_count: preUpdateBackupCount,
      credential_status: credentialStatus,
      last_check: lastCheck,
      update_status: updateStatus,
    });
  });

  router.post('/updates/github/connect', async (req, res) => {
    try {
      const token = String(req.body?.token || '');
      const result = await connectAndVerifyGitHubToken({ token });
      res.json({
        ok: true,
        credential_status: result.status,
        permission_warning: result.permission_warning || null,
      });
    } catch (err) {
      res.status(400).json({
        error: sanitizeSecretFromText(err instanceof Error ? err.message : 'Failed to connect GitHub repository.'),
      });
    }
  });

  router.delete('/updates/github/disconnect', (_req, res) => {
    try {
      const status = disconnectGitHubCredentials();
      res.json({ ok: true, credential_status: status });
    } catch (err) {
      res.status(500).json({
        error: sanitizeSecretFromText(err instanceof Error ? err.message : 'Failed to clear stored GitHub token.'),
      });
    }
  });

  router.post('/updates/check', async (_req, res) => {
    try {
      const result = await checkForGitHubUpdates();
      res.json(result);
    } catch (err) {
      res.status(500).json({
        ok: false,
        current_version: getAppVersion(),
        latest_version: null,
        update_available: false,
        error_code: 'unknown',
        error: sanitizeSecretFromText(err instanceof Error ? err.message : 'Failed to check for updates.'),
      });
    }
  });

  router.post('/updates/install', async (req, res) => {
    try {
      if (req.body?.confirm !== true) {
        res.status(400).json({ error: 'Explicit user confirmation is required before installing an update.' });
        return;
      }

      const activeStates = new Set([
        'downloading',
        'verifying',
        'prepared',
        'stopping_server',
        'backing_up',
        'installing',
        'migrating',
        'restarting',
        'rolling_back',
      ]);
      const currentStatus = readUpdateStatus();
      if (
        activeStates.has(currentStatus.state) &&
        Date.now() - Number(currentStatus.updated_at || 0) < 120000
      ) {
        res.status(409).json({
          error: 'An update is already in progress. Please wait for it to finish.',
          update_status: currentStatus,
        });
        return;
      }

      const port = Number(req.socket.localPort || process.env.PORT || 3000);
      const started = await startSelfUpdateInstallation({
        port,
        onTriggerShutdown: onShutdown,
      });

      res.json({
        ok: true,
        ...started,
        message: 'Update downloaded and verified. Restarting My GPT Archive to apply the update...',
      });
    } catch (err) {
      res.status(400).json({
        error: sanitizeSecretFromText(err instanceof Error ? err.message : 'Failed to install update.'),
      });
    }
  });

  // --- Settings ---
  router.get('/settings', (_req, res) => {
    const db = getDb();
    const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>;
    const result: Record<string, string> = {};
    let hasOpenAiApiKey = false;
    for (const r of rows) {
      if (r.key === 'ai_openai_api_key') {
        if (String(r.value || '').trim()) {
          hasOpenAiApiKey = true;
        }
        continue;
      }
      if (r.key === 'ai_openai_api_key_configured' || r.key === 'clear_ai_openai_api_key') {
        continue;
      }
      result[r.key] = r.value;
    }
    result.ai_openai_api_key_configured = hasOpenAiApiKey ? '1' : '0';
    res.json(result);
  });

  router.put('/settings', (req, res) => {
    const db = getDb();
    const entries = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, string>;
    const stmt = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
    const delStmt = db.prepare('DELETE FROM settings WHERE key = ?');
    runTransaction(db, () => {
      const shouldClearKey =
        entries.clear_ai_openai_api_key === '1' || entries.clear_ai_openai_api_key === 'true';
      if (shouldClearKey) {
        delStmt.run('ai_openai_api_key');
      }

      for (const [k, v] of Object.entries(entries)) {
        if (typeof v !== 'string') continue;
        if (k === 'clear_ai_openai_api_key' || k === 'ai_openai_api_key_configured') {
          continue;
        }
        if (k === 'ai_openai_api_key') {
          const trimmedKey = v.trim();
          // Preserve existing saved key when omitted or left blank unless explicitly cleared
          if (trimmedKey) {
            stmt.run('ai_openai_api_key', trimmedKey);
          }
          continue;
        }
        stmt.run(k, v);
      }
    });
    const profile = getProfileRecord(getCurrentProfileId());
    if (profile && !isLegacyFallbackActive()) {
      const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>;
      const snapshot: Record<string, string> = {};
      for (const r of rows) {
        if (r.key === 'ai_openai_api_key') continue;
        snapshot[r.key] = r.value;
      }
      writeProfileSettingsJson(profile, snapshot);
    }
    res.json({ ok: true });
  });

  // --- Conversations List, Search & Filtering ---
  function buildHighlightedSnippet(text: string, query: string, maxLen = 180): string {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    const lower = clean.toLowerCase();
    const qLower = query.toLowerCase().trim();
    if (!qLower) return clean.slice(0, maxLen);

    let idx = lower.indexOf(qLower);
    let matchLen = qLower.length;
    if (idx === -1) {
      const tokens = qLower.split(/\s+/).filter(Boolean);
      for (const t of tokens) {
        const ti = lower.indexOf(t);
        if (ti !== -1) {
          idx = ti;
          matchLen = t.length;
          break;
        }
      }
    }
    if (idx === -1) return clean.slice(0, maxLen);

    const half = Math.floor((maxLen - matchLen) / 2);
    const start = Math.max(0, idx - half);
    const end = Math.min(clean.length, start + maxLen);
    const prefix = start > 0 ? '...' : '';
    const suffix = end < clean.length ? '...' : '';
    const slice = clean.slice(start, end);
    const relIdx = idx - start;
    if (relIdx < 0 || relIdx + matchLen > slice.length) {
      return `${prefix}${slice}${suffix}`;
    }
    return `${prefix}${slice.slice(0, relIdx)}<<${slice.slice(relIdx, relIdx + matchLen)}>>${slice.slice(
      relIdx + matchLen
    )}${suffix}`;
  }

  function buildConversationFilters(query: express.Request['query']): {
    whereSql: string;
    args: Array<string | number>;
    orderCol: string;
    sortDir: 'ASC' | 'DESC';
    qRaw: string;
    ftsQuery: string;
  } {
    const view = String(query.view || 'all');
    const org = query.org ? String(query.org) : '';
    const archivedParam = query.archived ? String(query.archived) : '';
    const favoriteParam = query.favorite ? String(query.favorite) : '';
    const projectId = query.projectId ? String(query.projectId) : null;
    const folderId = query.folderId ? String(query.folderId) : null;
    const source = query.source ? String(query.source) : null;
    const tagId = query.tagId ? String(query.tagId) : null;
    const dateFrom = query.dateFrom ? Number(query.dateFrom) : null;
    const dateTo = query.dateTo ? Number(query.dateTo) : null;
    const importFrom = query.importFrom ? Number(query.importFrom) : null;
    const importTo = query.importTo ? Number(query.importTo) : null;
    const qRaw = String(query.q || '').trim();
    const ftsQuery = sanitizeFtsQuery(qRaw);
    const sortBy = String(query.sortBy || 'updated_at');
    const sortDir: 'ASC' | 'DESC' =
      String(query.sortDir || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';

    const where: string[] = ['c.merged_into_id IS NULL'];
    const args: Array<string | number> = [];

    const effectiveOrg = org || view;

    if (view === 'trashed') {
      where.push('c.is_trashed = 1');
    } else {
      where.push('c.is_trashed = 0');

      if (effectiveOrg === 'archived') {
        where.push('c.is_archived = 1');
      } else {
        const defaultArchived =
          view === 'all_including_archived' || view === 'favorites' || effectiveOrg === 'favorites'
            ? 'include'
            : 'exclude';
        const effectiveArchived = archivedParam || defaultArchived;
        if (effectiveArchived === 'exclude') {
          where.push('c.is_archived = 0');
        } else if (effectiveArchived === 'only') {
          where.push('c.is_archived = 1');
        }
      }

      if (effectiveOrg === 'favorites' || favoriteParam === '1') {
        where.push('c.is_favorite = 1');
      }
      if (effectiveOrg === 'uncategorized') {
        where.push("(c.project_id IS NULL OR c.project_id = '') AND (c.folder_id IS NULL OR c.folder_id = '')");
      } else if (effectiveOrg === 'in_projects') {
        where.push("(c.project_id IS NOT NULL AND c.project_id != '')");
      } else if (effectiveOrg === 'in_folders') {
        where.push("(c.folder_id IS NOT NULL AND c.folder_id != '')");
      }
    }

    if (projectId) {
      where.push('c.project_id = ?');
      args.push(projectId);
    }

    if (folderId) {
      const fIds = getAllSubfolderIds(folderId);
      where.push(`c.folder_id IN (${fIds.map(() => '?').join(',')})`);
      args.push(...fIds);
    }

    if (source) {
      where.push('LOWER(c.source) = LOWER(?)');
      args.push(source);
    }

    if (tagId) {
      where.push('EXISTS (SELECT 1 FROM conversation_tags ct WHERE ct.conversation_id = c.id AND ct.tag_id = ?)');
      args.push(tagId);
    }

    if (dateFrom && Number.isFinite(dateFrom)) {
      where.push('c.created_at >= ?');
      args.push(dateFrom);
    }
    if (dateTo && Number.isFinite(dateTo)) {
      where.push('c.created_at <= ?');
      args.push(dateTo);
    }

    if (importFrom && Number.isFinite(importFrom)) {
      where.push('c.imported_at >= ?');
      args.push(importFrom);
    }
    if (importTo && Number.isFinite(importTo)) {
      where.push('c.imported_at <= ?');
      args.push(importTo);
    }

    if (qRaw) {
      const rawTokens = qRaw.split(/\s+/).filter(Boolean).slice(0, 6);
      const tokensToMatch = rawTokens.length > 1 ? rawTokens : [qRaw];

      for (const tok of tokensToMatch) {
        const tokLike = `%${tok}%`;
        const tokFts = sanitizeFtsQuery(tok);
        const searchParts: string[] = [
          'LOWER(c.title) LIKE LOWER(?)',
          "LOWER(COALESCE(p.name, '')) LIKE LOWER(?)",
          "LOWER(COALESCE(f.name, '')) LIKE LOWER(?)",
          'EXISTS (SELECT 1 FROM conversation_tags ct JOIN tags t ON ct.tag_id = t.id WHERE ct.conversation_id = c.id AND LOWER(t.name) LIKE LOWER(?))',
        ];
        const searchArgs: Array<string | number> = [tokLike, tokLike, tokLike, tokLike];

        if (tokFts) {
          searchParts.push(
            'EXISTS (SELECT 1 FROM fts_messages fm WHERE fm.conversation_id = c.id AND fts_messages MATCH ?)'
          );
          searchArgs.push(tokFts);
        } else {
          searchParts.push(
            'EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.is_active_branch = 1 AND LOWER(m.content) LIKE LOWER(?))'
          );
          searchArgs.push(tokLike);
        }

        where.push(`(${searchParts.join(' OR ')})`);
        args.push(...searchArgs);
      }
    }

    const orderCol =
      sortBy === 'created_at'
        ? 'c.created_at'
        : sortBy === 'imported_at'
        ? 'c.imported_at'
        : sortBy === 'title'
        ? 'c.title COLLATE NOCASE'
        : 'c.updated_at';

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    return { whereSql, args, orderCol, sortDir, qRaw, ftsQuery };
  }

  router.get('/conversations/sources', (_req, res) => {
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT LOWER(source) as source, COUNT(*) as count
         FROM conversations
         WHERE is_trashed = 0 AND merged_into_id IS NULL AND source IS NOT NULL AND source != ''
         GROUP BY LOWER(source)
         ORDER BY count DESC, source ASC`
      )
      .all() as Array<{ source: string; count: number }>;
    res.json({ sources: rows });
  });

  router.get('/conversations/ids', (req, res) => {
    const db = getDb();
    const { whereSql, args, orderCol, sortDir } = buildConversationFilters(req.query);
    const rows = db
      .prepare(
        `SELECT c.id
         FROM conversations c
         LEFT JOIN projects p ON c.project_id = p.id
         LEFT JOIN folders f ON c.folder_id = f.id
         ${whereSql}
         ORDER BY ${orderCol} ${sortDir}`
      )
      .all(...args) as Array<{ id: string }>;
    const ids = rows.map((r) => r.id);
    res.json({ ids, total: ids.length });
  });

  router.get('/conversations', (req, res) => {
    const db = getDb();
    const limit = Math.min(500, Math.max(1, Number(req.query.limit || 200)));
    const offset = Math.max(0, Number(req.query.offset || 0));
    const { whereSql, args, orderCol, sortDir, qRaw, ftsQuery } = buildConversationFilters(req.query);

    const rows = db
      .prepare(
        `SELECT
           c.id, c.external_id, c.import_hash, c.title, c.source, c.is_external, c.cloned_from_id,
           c.model_slug, c.project_id, c.folder_id, c.is_favorite, c.is_archived, c.is_trashed,
           c.trashed_at, c.message_count, c.created_at, c.updated_at, c.imported_at,
           c.merged_into_id, c.is_true_merged,
           (SELECT COUNT(*) FROM true_merge_sources tms JOIN true_merges tm ON tms.true_merge_id = tm.id WHERE tm.merged_conversation_id = c.id AND tm.status = 'active') as true_merge_source_count,
           p.name as project_name, p.color as project_color, f.name as folder_name,
           (SELECT SUBSTR(m.content, 1, 180) FROM messages m WHERE m.conversation_id = c.id AND m.is_active_branch = 1 ORDER BY m.sequence_order ASC LIMIT 1) as preview_text
         FROM conversations c
         LEFT JOIN projects p ON c.project_id = p.id
         LEFT JOIN folders f ON c.folder_id = f.id
         ${whereSql}
         ORDER BY ${orderCol} ${sortDir}
         LIMIT ? OFFSET ?`
      )
      .all(...args, limit, offset) as Array<Omit<ConversationSummary, 'tags'>>;

    const totalRow = db
      .prepare(
        `SELECT COUNT(*) as total
         FROM conversations c
         LEFT JOIN projects p ON c.project_id = p.id
         LEFT JOIN folders f ON c.folder_id = f.id
         ${whereSql}`
      )
      .get(...args) as { total: number };

    const convIds = rows.map((r) => r.id);
    const tagMap = hydrateTagsForConversations(convIds);

    // Hydrate best matching search excerpts when query is active
    const matchByConvId = new Map<
      string,
      {
        match_excerpt: string;
        match_message_id: string | null;
        match_role: string | null;
        match_in: 'title' | 'message' | 'project' | 'folder' | 'tag';
      }
    >();

    if (qRaw && convIds.length > 0) {
      const placeholders = convIds.map(() => '?').join(',');
      const ftsOrQuery = (() => {
        const tokens = qRaw
          .split(/\s+/)
          .map((t) => t.replace(/["'`*():^]/g, '').trim())
          .filter(Boolean);
        return tokens.length > 1 ? tokens.map((t) => `"${t}"*`).join(' OR ') : ftsQuery;
      })();

      if (ftsOrQuery) {
        const ftsHits = db
          .prepare(
            `SELECT
               fm.conversation_id, fm.message_id, fm.role,
               snippet(fts_messages, 3, '<<', '>>', '...', 24) as content_snippet,
               snippet(fts_messages, 2, '<<', '>>', '...', 14) as title_snippet
             FROM fts_messages fm
             WHERE fm.conversation_id IN (${placeholders}) AND fts_messages MATCH ?
             ORDER BY bm25(fts_messages, 2.0, 1.0)`
          )
          .all(...convIds, ftsOrQuery) as Array<{
          conversation_id: string;
          message_id: string;
          role: string;
          content_snippet: string;
          title_snippet: string;
        }>;

        for (const h of ftsHits) {
          const existing = matchByConvId.get(h.conversation_id);
          const hasContentHit = Boolean(h.content_snippet && h.content_snippet.includes('<<'));
          const hasTitleHit = Boolean(h.title_snippet && h.title_snippet.includes('<<'));
          if (!existing) {
            if (hasContentHit && h.message_id) {
              matchByConvId.set(h.conversation_id, {
                match_excerpt: h.content_snippet,
                match_message_id: h.message_id,
                match_role: h.role || null,
                match_in: 'message',
              });
            } else if (hasTitleHit) {
              matchByConvId.set(h.conversation_id, {
                match_excerpt: h.title_snippet,
                match_message_id: null,
                match_role: null,
                match_in: 'title',
              });
            }
          } else if (existing.match_in === 'title' && hasContentHit && h.message_id) {
            matchByConvId.set(h.conversation_id, {
              match_excerpt: h.content_snippet,
              match_message_id: h.message_id,
              match_role: h.role || null,
              match_in: 'message',
            });
          }
        }
      }

      const tokensLower = qRaw.toLowerCase().split(/\s+/).filter(Boolean);
      const matchesAnyToken = (text: string | null | undefined) => {
        if (!text) return false;
        const low = text.toLowerCase();
        return low.includes(qRaw.toLowerCase()) || tokensLower.some((t) => low.includes(t));
      };

      for (const r of rows) {
        if (matchByConvId.has(r.id)) continue;
        if (matchesAnyToken(r.title)) {
          matchByConvId.set(r.id, {
            match_excerpt: buildHighlightedSnippet(r.title, qRaw, 160),
            match_message_id: null,
            match_role: null,
            match_in: 'title',
          });
          continue;
        }
        const firstTok = tokensLower[0] || qRaw;
        const msgFallback = db
          .prepare(
            `SELECT id, role, content FROM messages
             WHERE conversation_id = ? AND is_active_branch = 1 AND (LOWER(content) LIKE LOWER(?) OR LOWER(content) LIKE LOWER(?))
             ORDER BY sequence_order ASC LIMIT 1`
          )
          .get(r.id, `%${qRaw}%`, `%${firstTok}%`) as
          | { id: string; role: string; content: string }
          | undefined;
        if (msgFallback) {
          matchByConvId.set(r.id, {
            match_excerpt: buildHighlightedSnippet(msgFallback.content, qRaw, 180),
            match_message_id: msgFallback.id,
            match_role: msgFallback.role,
            match_in: 'message',
          });
          continue;
        }
        if (matchesAnyToken(r.project_name)) {
          matchByConvId.set(r.id, {
            match_excerpt: buildHighlightedSnippet(`Project: ${r.project_name}`, qRaw, 120),
            match_message_id: null,
            match_role: null,
            match_in: 'project',
          });
          continue;
        }
        if (matchesAnyToken(r.folder_name)) {
          matchByConvId.set(r.id, {
            match_excerpt: buildHighlightedSnippet(`Folder: ${r.folder_name}`, qRaw, 120),
            match_message_id: null,
            match_role: null,
            match_in: 'folder',
          });
          continue;
        }
        const convTags = tagMap.get(r.id) || [];
        const matchedTag = convTags.find((t) => matchesAnyToken(t.name));
        if (matchedTag) {
          matchByConvId.set(r.id, {
            match_excerpt: buildHighlightedSnippet(`#${matchedTag.name}`, qRaw, 120),
            match_message_id: null,
            match_role: null,
            match_in: 'tag',
          });
        }
      }
    }

    const items: ConversationSummary[] = rows.map((r) => {
      const match = matchByConvId.get(r.id);
      return {
        ...r,
        tags: tagMap.get(r.id) || [],
        match_excerpt: match ? match.match_excerpt : null,
        match_message_id: match ? match.match_message_id : null,
        match_role: match ? match.match_role : null,
        match_in: match ? match.match_in : null,
      };
    });

    res.json({ items, total: Number(totalRow.total || 0) });
  });

  // --- Single Conversation Reader ---
  router.get('/conversations/:id', (req, res) => {
    const db = getDb();
    const conv = db
      .prepare(
        `SELECT c.id, c.external_id, c.import_hash, c.title, c.source, c.is_external, c.cloned_from_id,
                orig.title as cloned_from_title,
                c.model_slug, c.project_id, c.folder_id, c.is_favorite, c.is_archived, c.is_trashed,
                c.trashed_at, c.message_count, c.created_at, c.updated_at, c.imported_at,
                c.merged_into_id, c.is_true_merged,
                c.current_node, (c.raw_json IS NOT NULL) as has_raw_json,
                p.name as project_name, f.name as folder_name
         FROM conversations c
         LEFT JOIN conversations orig ON c.cloned_from_id = orig.id
         LEFT JOIN projects p ON c.project_id = p.id
         LEFT JOIN folders f ON c.folder_id = f.id
         WHERE c.id = ?`
      )
      .get(req.params.id) as Record<string, unknown> | undefined;

    if (!conv) {
      res.status(404).json({ error: 'Conversation not found.' });
      return;
    }

    const includeBranches = req.query.includeBranches === '1';
    const rawMsgs = db
      .prepare(
        `SELECT * FROM messages WHERE conversation_id = ? ${
          includeBranches ? '' : 'AND is_active_branch = 1'
        } ORDER BY sequence_order ASC`
      )
      .all(req.params.id) as Array<Record<string, unknown>>;

    const messages: ArchiveMessage[] = rawMsgs.map((m) => ({
      id: String(m.id),
      conversation_id: String(m.conversation_id),
      external_message_id: m.external_message_id ? String(m.external_message_id) : null,
      parent_external_id: m.parent_external_id ? String(m.parent_external_id) : null,
      branch_index: Number(m.branch_index || 0),
      is_active_branch: Number(m.is_active_branch ?? 1),
      role: m.role as ArchiveMessage['role'],
      author_name: String(m.author_name || ''),
      content: String(m.content || ''),
      content_type: String(m.content_type || 'text'),
      attachments: JSON.parse(String(m.attachments_json || '[]')),
      metadata: JSON.parse(String(m.metadata_json || '{}')),
      sequence_order: Number(m.sequence_order || 0),
      created_at: m.created_at != null ? Number(m.created_at) : null,
      updated_at: m.updated_at != null ? Number(m.updated_at) : null,
      is_edited: Number(m.is_edited || 0),
      original_conversation_id: m.original_conversation_id ? String(m.original_conversation_id) : null,
      original_conversation_title: m.original_conversation_title ? String(m.original_conversation_title) : null,
    }));

    const branchCountRow = db
      .prepare('SELECT COUNT(*) as c FROM messages WHERE conversation_id = ? AND is_active_branch = 0')
      .get(req.params.id) as { c: number };

    const tagMap = hydrateTagsForConversations([req.params.id]);
    const notes = db
      .prepare('SELECT * FROM notes WHERE conversation_id = ? ORDER BY created_at DESC')
      .all(req.params.id) as unknown as Note[];

    const clones = db
      .prepare('SELECT id, title, updated_at FROM conversations WHERE cloned_from_id = ? AND is_trashed = 0 AND merged_into_id IS NULL')
      .all(req.params.id);

    const merges = db
      .prepare(
        `SELECT m.id, m.title FROM merges m
         JOIN merge_items mi ON m.id = mi.merge_id
         WHERE mi.conversation_id = ?`
      )
      .all(req.params.id);

    const hydratedMessages = hydrateMessageAttachmentsOnRead(messages);
    const trueMergeInfo = getTrueMergeInfoForConversation(req.params.id);

    res.json({
      conversation: {
        ...conv,
        tags: tagMap.get(req.params.id) || [],
      },
      messages: hydratedMessages,
      branch_message_count: Number(branchCountRow.c || 0),
      notes,
      editable_copies: clones,
      included_in_merges: merges,
      true_merge_info: trueMergeInfo,
    });
  });

  router.get('/conversations/:id/raw', (req, res) => {
    const db = getDb();
    const row = db.prepare('SELECT raw_json FROM conversations WHERE id = ?').get(req.params.id) as
      | { raw_json: string | null }
      | undefined;
    if (!row) {
      res.status(404).json({ error: 'Conversation not found.' });
      return;
    }
    res.json({ raw_json: row.raw_json ? JSON.parse(row.raw_json) : null });
  });

  // --- Create Internal Conversation ---
  router.post('/conversations', (req, res) => {
    const db = getDb();
    const now = Date.now();
    const title = String(req.body.title || 'New Internal Note Conversation').trim();
    const initialMessages = Array.isArray(req.body.messages) ? req.body.messages : [];
    const convId = crypto.randomUUID();

    runTransaction(db, () => {
      db.prepare(
        `INSERT INTO conversations (
           id, external_id, import_hash, title, source, is_external, cloned_from_id,
           model_slug, project_id, folder_id, is_favorite, is_archived, is_trashed,
           message_count, created_at, updated_at, imported_at, raw_json, current_node
         ) VALUES (?, NULL, ?, ?, 'internal', 0, NULL, NULL, ?, ?, 0, 0, 0, ?, ?, ?, ?, NULL, NULL)`
      ).run(
        convId,
        crypto.randomUUID(),
        title,
        req.body.project_id || null,
        req.body.folder_id || null,
        initialMessages.length,
        now,
        now,
        now
      );

      const insertMsg = db.prepare(
        `INSERT INTO messages (
           id, conversation_id, external_message_id, parent_external_id, branch_index,
           is_active_branch, role, author_name, content, content_type, attachments_json,
           metadata_json, sequence_order, created_at, updated_at, is_edited
         ) VALUES (?, ?, NULL, NULL, 0, 1, ?, ?, ?, 'text', '[]', '{}', ?, ?, ?, 0)`
      );
      initialMessages.forEach((m: { role?: string; author_name?: string; content?: string }, idx: number) => {
        const raw = String(m.role || '').toLowerCase();
        const role =
          raw === 'assistant' || raw === 'system' || raw === 'developer' || raw === 'tool'
            ? raw
            : 'user';
        const defaultName =
          role === 'user'
            ? 'User'
            : role === 'assistant'
            ? 'Assistant'
            : role === 'system'
            ? 'System'
            : role === 'developer'
            ? 'Developer'
            : 'Tool';
        insertMsg.run(
          crypto.randomUUID(),
          convId,
          role,
          m.author_name || defaultName,
          String(m.content || ''),
          idx,
          now,
          now
        );
      });
      syncConversationFts(db, convId);
    });

    res.status(201).json({ id: convId });
  });

  // --- Create Editable Copy of Conversation ---
  router.post('/conversations/:id/clone', (req, res) => {
    const db = getDb();
    const src = db.prepare('SELECT * FROM conversations WHERE id = ?').get(req.params.id) as
      | Record<string, unknown>
      | undefined;
    if (!src) {
      res.status(404).json({ error: 'Source conversation not found.' });
      return;
    }

    const now = Date.now();
    const newId = crypto.randomUUID();
    const customTitle = req.body?.title && String(req.body.title).trim()
      ? String(req.body.title).trim()
      : `${String(src.title)} (Editable Copy)`;

    // Copy attachment files physically so the cloned conversation is 100% independent
    const attachmentsDir = getCurrentAttachmentsDir();
    const srcAttDir = path.join(attachmentsDir, String(src.id));
    const dstAttDir = path.join(attachmentsDir, newId);
    if (fs.existsSync(srcAttDir)) {
      fs.cpSync(srcAttDir, dstAttDir, { recursive: true, force: true });
    }

    runTransaction(db, () => {
      db.prepare(
        `INSERT INTO conversations (
           id, external_id, import_hash, title, source, is_external, cloned_from_id,
           model_slug, project_id, folder_id, is_favorite, is_archived, is_trashed,
           message_count, created_at, updated_at, imported_at, raw_json, current_node
         ) VALUES (?, NULL, ?, ?, ?, 0, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, NULL, NULL)`
      ).run(
        newId,
        crypto.randomUUID(),
        customTitle,
        String(src.source || 'internal'),
        String(src.id),
        src.model_slug ? String(src.model_slug) : null,
        src.project_id ? String(src.project_id) : null,
        src.folder_id ? String(src.folder_id) : null,
        Number(src.message_count || 0),
        now,
        now,
        now
      );

      const srcMsgs = db
        .prepare('SELECT * FROM messages WHERE conversation_id = ? AND is_active_branch = 1 ORDER BY sequence_order ASC')
        .all(req.params.id) as Array<Record<string, unknown>>;

      const insertMsg = db.prepare(
        `INSERT INTO messages (
           id, conversation_id, external_message_id, parent_external_id, branch_index,
           is_active_branch, role, author_name, content, content_type, attachments_json,
           metadata_json, sequence_order, created_at, updated_at, is_edited
         ) VALUES (?, ?, ?, ?, 0, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
      );

      const insertVer = db.prepare(
        `INSERT INTO message_versions (id, message_id, conversation_id, version_number, content, editor_note, created_at)
         VALUES (?, ?, ?, 1, ?, 'Initial copy from source conversation', ?)`
      );

      srcMsgs.forEach((m, idx) => {
        const msgId = crypto.randomUUID();
        const rawContent = String(m.content || '').split(`/api/attachments/${String(src.id)}/`).join(`/api/attachments/${newId}/`);
        let rawAtts = String(m.attachments_json || '[]');
        try {
          const parsedAtts = JSON.parse(rawAtts) as Array<Record<string, unknown>>;
          const updatedAtts = parsedAtts.map((a) =>
            typeof a.file_path === 'string' && a.file_path.startsWith(`${String(src.id)}/`)
              ? { ...a, file_path: `${newId}/${a.file_path.slice(String(src.id).length + 1)}` }
              : a
          );
          rawAtts = JSON.stringify(updatedAtts);
        } catch {
          // keep original json
        }

        insertMsg.run(
          msgId,
          newId,
          m.external_message_id ? String(m.external_message_id) : null,
          m.parent_external_id ? String(m.parent_external_id) : null,
          String(m.role),
          String(m.author_name || ''),
          rawContent,
          String(m.content_type || 'text'),
          rawAtts,
          String(m.metadata_json || '{}'),
          idx,
          m.created_at != null ? Number(m.created_at) : null,
          m.updated_at != null ? Number(m.updated_at) : null
        );
        insertVer.run(crypto.randomUUID(), msgId, newId, rawContent, now);
      });

      const srcTags = db
        .prepare('SELECT tag_id FROM conversation_tags WHERE conversation_id = ?')
        .all(req.params.id) as Array<{ tag_id: string }>;
      const insTag = db.prepare('INSERT OR IGNORE INTO conversation_tags (conversation_id, tag_id) VALUES (?, ?)');
      for (const t of srcTags) insTag.run(newId, t.tag_id);

      syncConversationFts(db, newId);
    });

    res.status(201).json({ id: newId, title: customTitle });
  });

  // --- Update Conversation Organization / Title / Status ---
  router.patch('/conversations/:id', (req, res) => {
    const db = getDb();
    const existing = db.prepare('SELECT * FROM conversations WHERE id = ?').get(req.params.id) as
      | Record<string, unknown>
      | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Conversation not found.' });
      return;
    }

    const now = Date.now();
    const updates: string[] = [];
    const args: Array<string | number | null> = [];

    if (req.body.title !== undefined) {
      const nextTitle = String(req.body.title).trim();
      if (!nextTitle) {
        res.status(400).json({ error: 'Conversation title cannot be empty.' });
        return;
      }
      updates.push('title = ?');
      args.push(nextTitle);
      updates.push('updated_at = ?');
      args.push(now);
    }
    if (req.body.project_id !== undefined) {
      updates.push('project_id = ?');
      args.push(req.body.project_id || null);
    }
    if (req.body.folder_id !== undefined) {
      updates.push('folder_id = ?');
      args.push(req.body.folder_id || null);
    }
    if (req.body.is_favorite !== undefined) {
      updates.push('is_favorite = ?');
      args.push(req.body.is_favorite ? 1 : 0);
    }
    if (req.body.is_archived !== undefined) {
      updates.push('is_archived = ?');
      args.push(req.body.is_archived ? 1 : 0);
    }
    if (req.body.is_trashed !== undefined) {
      const trashed = req.body.is_trashed ? 1 : 0;
      updates.push('is_trashed = ?');
      args.push(trashed);
      updates.push('trashed_at = ?');
      args.push(trashed ? now : null);
    }

    if (updates.length > 0) {
      runTransaction(db, () => {
        db.prepare(`UPDATE conversations SET ${updates.join(', ')} WHERE id = ?`).run(...args, req.params.id);
        if (req.body.title !== undefined) {
          syncConversationFts(db, req.params.id);
        }
      });
    }

    res.json({ ok: true });
  });

  // --- Bulk Conversation Actions ---
  router.post('/conversations/bulk', (req, res) => {
    const db = getDb();
    const ids = Array.isArray(req.body.ids) ? (req.body.ids as string[]) : [];
    const action = String(req.body.action || '');
    if (ids.length === 0) {
      res.status(400).json({ error: 'No conversation IDs provided.' });
      return;
    }

    const now = Date.now();
    const placeholders = ids.map(() => '?').join(',');

    runTransaction(db, () => {
      if (action === 'favorite') {
        db.prepare(`UPDATE conversations SET is_favorite = 1 WHERE id IN (${placeholders})`).run(...ids);
      } else if (action === 'unfavorite') {
        db.prepare(`UPDATE conversations SET is_favorite = 0 WHERE id IN (${placeholders})`).run(...ids);
      } else if (action === 'archive') {
        db.prepare(`UPDATE conversations SET is_archived = 1 WHERE id IN (${placeholders})`).run(...ids);
      } else if (action === 'unarchive') {
        db.prepare(`UPDATE conversations SET is_archived = 0 WHERE id IN (${placeholders})`).run(...ids);
      } else if (action === 'trash') {
        db.prepare(`UPDATE conversations SET is_trashed = 1, trashed_at = ? WHERE id IN (${placeholders})`).run(
          now,
          ...ids
        );
      } else if (action === 'restore') {
        db.prepare(
          `UPDATE conversations SET is_trashed = 0, trashed_at = NULL WHERE id IN (${placeholders})`
        ).run(...ids);
      } else if (action === 'move_project') {
        db.prepare(`UPDATE conversations SET project_id = ? WHERE id IN (${placeholders})`).run(
          req.body.project_id || null,
          ...ids
        );
      } else if (action === 'move_folder') {
        db.prepare(`UPDATE conversations SET folder_id = ? WHERE id IN (${placeholders})`).run(
          req.body.folder_id || null,
          ...ids
        );
      } else if (action === 'clear_organization') {
        db.prepare(
          `UPDATE conversations SET project_id = NULL, folder_id = NULL WHERE id IN (${placeholders})`
        ).run(...ids);
      } else if (action === 'add_tags') {
        const rawTags = Array.isArray(req.body.tag_names) ? (req.body.tag_names as unknown[]) : [];
        const tagNames = Array.from(
          new Set(
            rawTags
              .map((t) => String(t || '').trim().replace(/^#+/, ''))
              .filter((t) => t.length > 0)
          )
        );
        if (tagNames.length === 0) {
          throw new Error('Provide at least one tag name.');
        }
        const findTag = db.prepare('SELECT id FROM tags WHERE LOWER(name) = LOWER(?)');
        const insertTag = db.prepare('INSERT INTO tags (id, name, created_at) VALUES (?, ?, ?)');
        const linkTag = db.prepare(
          'INSERT OR IGNORE INTO conversation_tags (conversation_id, tag_id) VALUES (?, ?)'
        );
        for (const name of tagNames) {
          let existingTag = findTag.get(name) as { id: string } | undefined;
          if (!existingTag) {
            const tid = crypto.randomUUID();
            insertTag.run(tid, name, now);
            existingTag = { id: tid };
          }
          for (const cid of ids) {
            linkTag.run(cid, existingTag.id);
          }
        }
      } else if (action === 'remove_tags') {
        const rawTags = Array.isArray(req.body.tag_names) ? (req.body.tag_names as unknown[]) : [];
        const tagNames = Array.from(
          new Set(
            rawTags
              .map((t) => String(t || '').trim().replace(/^#+/, ''))
              .filter((t) => t.length > 0)
          )
        );
        for (const name of tagNames) {
          const existingTag = db
            .prepare('SELECT id FROM tags WHERE LOWER(name) = LOWER(?)')
            .get(name) as { id: string } | undefined;
          if (existingTag) {
            db.prepare(
              `DELETE FROM conversation_tags WHERE tag_id = ? AND conversation_id IN (${placeholders})`
            ).run(existingTag.id, ...ids);
          }
        }
      } else if (action === 'permanent_delete') {
        if (!req.body.confirm) {
          throw new Error('Permanent deletion requires explicit confirmation.');
        }
        const attachmentsDir = getCurrentAttachmentsDir();
        for (const cid of ids) {
          const removedHidden = deleteTrueMergeHiddenSources(db, cid);
          for (const hid of removedHidden) {
            const hAttDir = path.join(attachmentsDir, hid);
            if (fs.existsSync(hAttDir)) {
              fs.rmSync(hAttDir, { recursive: true, force: true });
            }
          }
          db.prepare('DELETE FROM fts_messages WHERE conversation_id = ?').run(cid);
          const attDir = path.join(attachmentsDir, cid);
          if (fs.existsSync(attDir)) {
            fs.rmSync(attDir, { recursive: true, force: true });
          }
        }
        db.prepare(`DELETE FROM conversations WHERE id IN (${placeholders})`).run(...ids);
      }
    });

    res.json({ ok: true, affected: ids.length });
  });

  router.delete('/conversations/:id', (req, res) => {
    if (req.query.confirm !== 'true') {
      res.status(400).json({ error: 'Permanent deletion requires ?confirm=true.' });
      return;
    }
    const db = getDb();
    const attachmentsDir = getCurrentAttachmentsDir();
    let removedHidden: string[] = [];
    runTransaction(db, () => {
      removedHidden = deleteTrueMergeHiddenSources(db, req.params.id);
      db.prepare('DELETE FROM fts_messages WHERE conversation_id = ?').run(req.params.id);
      db.prepare('DELETE FROM conversations WHERE id = ?').run(req.params.id);
    });
    for (const hid of [req.params.id, ...removedHidden]) {
      const attDir = path.join(attachmentsDir, hid);
      if (fs.existsSync(attDir)) {
        fs.rmSync(attDir, { recursive: true, force: true });
      }
    }
    res.json({ ok: true });
  });

  // --- Message Editing, Deletion & Version History ---
  router.post('/conversations/:id/messages', (req, res) => {
    const db = getDb();
    const conv = db.prepare('SELECT id FROM conversations WHERE id = ?').get(req.params.id) as
      | { id: string }
      | undefined;
    if (!conv) {
      res.status(404).json({ error: 'Conversation not found.' });
      return;
    }
    const now = Date.now();
    const msgId = crypto.randomUUID();
    const rawRole = String(req.body.role || '').toLowerCase();
    const role =
      rawRole === 'assistant' || rawRole === 'system' || rawRole === 'developer' || rawRole === 'tool'
        ? rawRole
        : 'user';
    const defaultAuthor =
      role === 'user'
        ? 'User'
        : role === 'assistant'
        ? 'Assistant'
        : role === 'system'
        ? 'System'
        : role === 'developer'
        ? 'Developer'
        : 'Tool';
    const content = String(req.body.content || '').trim();
    if (!content) {
      res.status(400).json({ error: 'Message content cannot be empty.' });
      return;
    }

    runTransaction(db, () => {
      const maxSeqRow = db
        .prepare('SELECT COALESCE(MAX(sequence_order), -1) as m FROM messages WHERE conversation_id = ?')
        .get(conv.id) as { m: number };
      const seq = Number(maxSeqRow.m) + 1;
      db.prepare(
        `INSERT INTO messages (
           id, conversation_id, external_message_id, parent_external_id, branch_index,
           is_active_branch, role, author_name, content, content_type, attachments_json,
           metadata_json, sequence_order, created_at, updated_at, is_edited
         ) VALUES (?, ?, NULL, NULL, 0, 1, ?, ?, ?, 'text', '[]', '{}', ?, ?, ?, 0)`
      ).run(msgId, conv.id, role, defaultAuthor, content, seq, now, now);

      db.prepare(
        `INSERT INTO message_versions (id, message_id, conversation_id, version_number, content, editor_note, created_at)
         VALUES (?, ?, ?, 1, ?, 'Created message', ?)`
      ).run(crypto.randomUUID(), msgId, conv.id, content, now);

      const activeCount = (
        db.prepare('SELECT COUNT(*) as c FROM messages WHERE conversation_id = ? AND is_active_branch = 1').get(conv.id) as { c: number }
      ).c;
      db.prepare('UPDATE conversations SET message_count = ?, updated_at = ? WHERE id = ?').run(
        activeCount,
        now,
        conv.id
      );
      syncConversationFts(db, conv.id);
    });

    res.status(201).json({ id: msgId });
  });

  router.patch('/messages/:id', (req, res) => {
    const db = getDb();
    const msg = db
      .prepare('SELECT * FROM messages WHERE id = ?')
      .get(req.params.id) as Record<string, unknown> | undefined;

    if (!msg) {
      res.status(404).json({ error: 'Message not found.' });
      return;
    }

    const newContent = String(req.body.content ?? '');
    const editorNote = String(req.body.editor_note ?? 'Edited content');
    const now = Date.now();

    runTransaction(db, () => {
      const verCount = (
        db.prepare('SELECT COUNT(*) as c FROM message_versions WHERE message_id = ?').get(req.params.id) as {
          c: number;
        }
      ).c;

      if (verCount === 0) {
        db.prepare(
          `INSERT INTO message_versions (id, message_id, conversation_id, version_number, content, editor_note, created_at)
           VALUES (?, ?, ?, 1, ?, 'Original content before edit', ?)`
        ).run(
          crypto.randomUUID(),
          req.params.id,
          String(msg.conversation_id),
          String(msg.content || ''),
          Number(msg.created_at || now)
        );
      }

      const nextVer = verCount === 0 ? 2 : verCount + 1;
      db.prepare(
        `INSERT INTO message_versions (id, message_id, conversation_id, version_number, content, editor_note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(crypto.randomUUID(), req.params.id, String(msg.conversation_id), nextVer, newContent, editorNote, now);

      db.prepare('UPDATE messages SET content = ?, updated_at = ?, is_edited = 1 WHERE id = ?').run(
        newContent,
        now,
        req.params.id
      );
      db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, String(msg.conversation_id));
      syncConversationFts(db, String(msg.conversation_id));
    });

    res.json({ ok: true });
  });

  router.delete('/messages/:id', (req, res) => {
    const db = getDb();
    const msg = db
      .prepare('SELECT id, conversation_id FROM messages WHERE id = ?')
      .get(req.params.id) as { id: string; conversation_id: string } | undefined;

    if (!msg) {
      res.status(404).json({ error: 'Message not found.' });
      return;
    }

    const now = Date.now();
    let remaining = 0;

    runTransaction(db, () => {
      db.prepare('DELETE FROM messages WHERE id = ?').run(msg.id);
      const countRow = db
        .prepare('SELECT COUNT(*) as c FROM messages WHERE conversation_id = ? AND is_active_branch = 1')
        .get(msg.conversation_id) as { c: number };
      remaining = Number(countRow.c || 0);
      db.prepare('UPDATE conversations SET message_count = ?, updated_at = ? WHERE id = ?').run(
        remaining,
        now,
        msg.conversation_id
      );
      syncConversationFts(db, msg.conversation_id);
    });

    res.json({ ok: true, conversation_id: msg.conversation_id, remaining_count: remaining });
  });

  router.get('/messages/:id/versions', (req, res) => {
    const db = getDb();
    const versions = db
      .prepare('SELECT * FROM message_versions WHERE message_id = ? ORDER BY version_number DESC')
      .all(req.params.id);
    res.json({ versions });
  });

  router.post('/messages/:id/restore-version', (req, res) => {
    const db = getDb();
    const versionId = String(req.body.version_id || '');
    const version = db
      .prepare('SELECT * FROM message_versions WHERE id = ? AND message_id = ?')
      .get(versionId, req.params.id) as Record<string, unknown> | undefined;
    if (!version) {
      res.status(404).json({ error: 'Version not found.' });
      return;
    }

    const msg = db
      .prepare('SELECT * FROM messages WHERE id = ?')
      .get(req.params.id) as Record<string, unknown> | undefined;
    if (!msg) {
      res.status(404).json({ error: 'Message not found.' });
      return;
    }

    const now = Date.now();
    runTransaction(db, () => {
      const verCount = (
        db.prepare('SELECT COUNT(*) as c FROM message_versions WHERE message_id = ?').get(req.params.id) as {
          c: number;
        }
      ).c;
      db.prepare(
        `INSERT INTO message_versions (id, message_id, conversation_id, version_number, content, editor_note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        crypto.randomUUID(),
        req.params.id,
        String(msg.conversation_id),
        verCount + 1,
        String(version.content || ''),
        `Restored from version ${version.version_number}`,
        now
      );
      db.prepare('UPDATE messages SET content = ?, updated_at = ?, is_edited = 1 WHERE id = ?').run(
        String(version.content || ''),
        now,
        req.params.id
      );
      db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, String(msg.conversation_id));
      syncConversationFts(db, String(msg.conversation_id));
    });

    res.json({ ok: true, restored_content: version.content });
  });

  // --- Full-Text Search ---
  router.get('/search', (req, res) => {
    const db = getDb();
    const qRaw = String(req.query.q || '').trim();
    const ftsQuery = sanitizeFtsQuery(qRaw);
    const projectId = req.query.projectId ? String(req.query.projectId) : null;
    const folderId = req.query.folderId ? String(req.query.folderId) : null;
    const source = req.query.source ? String(req.query.source) : null;
    const dateFrom = req.query.dateFrom ? Number(req.query.dateFrom) : null;
    const dateTo = req.query.dateTo ? Number(req.query.dateTo) : null;
    const favoriteOnly = req.query.favorite === '1';
    const archivedFilter = req.query.archived ? String(req.query.archived) : 'exclude';

    if (!ftsQuery) {
      res.json({ results: [], total: 0 });
      return;
    }

    const results: SearchResultItem[] = [];

    // 1. Search messages & titles via FTS5
    const msgConditions: string[] = ['c.is_trashed = 0', 'c.merged_into_id IS NULL'];
    const msgArgs: Array<string | number> = [ftsQuery];

    if (archivedFilter === 'exclude') msgConditions.push('c.is_archived = 0');
    else if (archivedFilter === 'only') msgConditions.push('c.is_archived = 1');

    if (favoriteOnly) msgConditions.push('c.is_favorite = 1');
    if (projectId) {
      msgConditions.push('c.project_id = ?');
      msgArgs.push(projectId);
    }
    if (folderId) {
      const fIds = getAllSubfolderIds(folderId);
      msgConditions.push(`c.folder_id IN (${fIds.map(() => '?').join(',')})`);
      msgArgs.push(...fIds);
    }
    if (source) {
      msgConditions.push('c.source = ?');
      msgArgs.push(source);
    }
    if (dateFrom && Number.isFinite(dateFrom)) {
      msgConditions.push('c.created_at >= ?');
      msgArgs.push(dateFrom);
    }
    if (dateTo && Number.isFinite(dateTo)) {
      msgConditions.push('c.created_at <= ?');
      msgArgs.push(dateTo);
    }

    const msgRows = db
      .prepare(
        `SELECT
           fm.conversation_id, fm.message_id, fm.role,
           snippet(fts_messages, 3, '<<', '>>', '...', 24) as content_snippet,
           snippet(fts_messages, 2, '<<', '>>', '...', 12) as title_snippet,
           c.title, c.source, c.created_at, c.project_id, c.folder_id,
           m.created_at as msg_created_at
         FROM fts_messages fm
         JOIN conversations c ON fm.conversation_id = c.id
         LEFT JOIN messages m ON fm.message_id = m.id
         WHERE fts_messages MATCH ? AND ${msgConditions.join(' AND ')}
         ORDER BY bm25(fts_messages, 2.0, 1.0)
         LIMIT 60`
      )
      .all(...msgArgs) as Array<Record<string, unknown>>;

    for (const r of msgRows) {
      results.push({
        type: r.message_id ? 'message' : 'conversation',
        id: String(r.message_id || r.conversation_id),
        conversation_id: String(r.conversation_id),
        message_id: r.message_id ? String(r.message_id) : null,
        title: String(r.title),
        excerpt: String(r.content_snippet || r.title_snippet || r.title),
        role: r.role ? String(r.role) : undefined,
        source: String(r.source),
        created_at: r.msg_created_at != null ? Number(r.msg_created_at) : Number(r.created_at),
        project_id: r.project_id ? String(r.project_id) : null,
        folder_id: r.folder_id ? String(r.folder_id) : null,
      });
    }

    // 2. Search tags matching query
    const tagMatchedConvs = db
      .prepare(
        `SELECT DISTINCT c.id as conversation_id, c.title, c.source, c.created_at, t.name as tag_name
         FROM tags t
         JOIN conversation_tags ct ON t.id = ct.tag_id
         JOIN conversations c ON ct.conversation_id = c.id
         WHERE LOWER(t.name) LIKE LOWER(?) AND c.is_trashed = 0 AND c.merged_into_id IS NULL
         LIMIT 20`
      )
      .all(`%${qRaw}%`) as Array<Record<string, unknown>>;

    for (const tc of tagMatchedConvs) {
      if (!results.some((x) => x.conversation_id === tc.conversation_id)) {
        results.push({
          type: 'conversation',
          id: String(tc.conversation_id),
          conversation_id: String(tc.conversation_id),
          message_id: null,
          title: String(tc.title),
          excerpt: `Matched tag: #${String(tc.tag_name)}`,
          source: String(tc.source),
          created_at: Number(tc.created_at),
        });
      }
    }

    // 3. Search Notes via FTS5
    const noteRows = db
      .prepare(
        `SELECT fn.note_id, n.title, n.conversation_id, n.message_id, n.created_at,
                snippet(fts_notes, 2, '<<', '>>', '...', 24) as excerpt
         FROM fts_notes fn
         JOIN notes n ON fn.note_id = n.id
         WHERE fts_notes MATCH ?
         LIMIT 20`
      )
      .all(ftsQuery) as Array<Record<string, unknown>>;

    for (const n of noteRows) {
      results.push({
        type: 'note',
        id: String(n.note_id),
        conversation_id: n.conversation_id ? String(n.conversation_id) : null,
        message_id: n.message_id ? String(n.message_id) : null,
        title: String(n.title),
        excerpt: String(n.excerpt || ''),
        created_at: Number(n.created_at),
      });
    }

    // 4. Search Knowledge Library via FTS5
    const knowRows = db
      .prepare(
        `SELECT fk.page_id, kp.title, kp.created_at, kp.category,
                snippet(fts_knowledge, 2, '<<', '>>', '...', 24) as excerpt
         FROM fts_knowledge fk
         JOIN knowledge_pages kp ON fk.page_id = kp.id
         WHERE fts_knowledge MATCH ?
         LIMIT 20`
      )
      .all(ftsQuery) as Array<Record<string, unknown>>;

    for (const k of knowRows) {
      results.push({
        type: 'knowledge',
        id: String(k.page_id),
        conversation_id: null,
        message_id: null,
        title: String(k.title),
        excerpt: String(k.excerpt || ''),
        source: String(k.category),
        created_at: Number(k.created_at),
      });
    }

    res.json({ results, total: results.length });
  });

  // --- Projects ---
  router.get('/projects', (_req, res) => {
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT p.*,
                (SELECT COUNT(*) FROM conversations c WHERE c.project_id = p.id AND c.is_trashed = 0 AND c.merged_into_id IS NULL) as conversation_count
         FROM projects p
         ORDER BY p.is_favorite DESC, p.name COLLATE NOCASE ASC`
      )
      .all() as unknown as Project[];
    res.json({ projects: rows });
  });

  router.post('/projects', (req, res) => {
    const db = getDb();
    const name = String(req.body.name || '').trim();
    if (!name) {
      res.status(400).json({ error: 'Project name is required.' });
      return;
    }
    const now = Date.now();
    const id = crypto.randomUUID();
    db.prepare(
      'INSERT INTO projects (id, name, description, color, is_favorite, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)'
    ).run(id, name, String(req.body.description || ''), String(req.body.color || '#2563EB'), now, now);
    const created = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
    res.status(201).json({ project: created });
  });

  router.patch('/projects/:id', (req, res) => {
    const db = getDb();
    const updates: string[] = [];
    const args: Array<string | number> = [];
    if (req.body.name !== undefined) {
      updates.push('name = ?');
      args.push(String(req.body.name).trim());
    }
    if (req.body.description !== undefined) {
      updates.push('description = ?');
      args.push(String(req.body.description));
    }
    if (req.body.color !== undefined) {
      updates.push('color = ?');
      args.push(String(req.body.color));
    }
    if (req.body.icon !== undefined) {
      updates.push('icon = ?');
      args.push(String(req.body.icon));
    }
    if (req.body.is_favorite !== undefined) {
      updates.push('is_favorite = ?');
      args.push(req.body.is_favorite ? 1 : 0);
    }
    if (updates.length > 0) {
      updates.push('updated_at = ?');
      args.push(Date.now());
      db.prepare(`UPDATE projects SET ${updates.join(', ')} WHERE id = ?`).run(...args, req.params.id);
    }
    res.json({ ok: true });
  });

  router.delete('/projects/:id', (req, res) => {
    const db = getDb();
    runTransaction(db, () => {
      db.prepare('UPDATE conversations SET project_id = NULL WHERE project_id = ?').run(req.params.id);
      db.prepare('UPDATE folders SET project_id = NULL WHERE project_id = ?').run(req.params.id);
      db.prepare('DELETE FROM projects WHERE id = ?').run(req.params.id);
    });
    res.json({ ok: true });
  });

  // --- Nested Folders ---
  router.get('/folders', (_req, res) => {
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT f.*,
                (SELECT COUNT(*) FROM conversations c WHERE c.folder_id = f.id AND c.is_trashed = 0 AND c.merged_into_id IS NULL) as conversation_count
         FROM folders f
         ORDER BY f.is_favorite DESC, f.name COLLATE NOCASE ASC`
      )
      .all() as unknown as Folder[];
    res.json({ folders: rows });
  });

  router.post('/folders', (req, res) => {
    const db = getDb();
    const name = String(req.body.name || '').trim();
    if (!name) {
      res.status(400).json({ error: 'Folder name is required.' });
      return;
    }
    const now = Date.now();
    const id = crypto.randomUUID();
    db.prepare(
      'INSERT INTO folders (id, name, project_id, parent_id, is_favorite, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)'
    ).run(id, name, req.body.project_id || null, req.body.parent_id || null, now, now);
    const created = db.prepare('SELECT * FROM folders WHERE id = ?').get(id);
    res.status(201).json({ folder: created });
  });

  router.patch('/folders/:id', (req, res) => {
    const db = getDb();
    const updates: string[] = [];
    const args: Array<string | number | null> = [];
    if (req.body.name !== undefined) {
      updates.push('name = ?');
      args.push(String(req.body.name).trim());
    }
    if (req.body.project_id !== undefined) {
      updates.push('project_id = ?');
      args.push(req.body.project_id || null);
    }
    if (req.body.color !== undefined) {
      updates.push('color = ?');
      args.push(String(req.body.color));
    }
    if (req.body.icon !== undefined) {
      updates.push('icon = ?');
      args.push(String(req.body.icon));
    }
    if (req.body.parent_id !== undefined) {
      if (req.body.parent_id === req.params.id) {
        res.status(400).json({ error: 'A folder cannot be its own parent.' });
        return;
      }
      updates.push('parent_id = ?');
      args.push(req.body.parent_id || null);
    }
    if (req.body.is_favorite !== undefined) {
      updates.push('is_favorite = ?');
      args.push(req.body.is_favorite ? 1 : 0);
    }
    if (updates.length > 0) {
      updates.push('updated_at = ?');
      args.push(Date.now());
      db.prepare(`UPDATE folders SET ${updates.join(', ')} WHERE id = ?`).run(...args, req.params.id);
    }
    res.json({ ok: true });
  });

  router.delete('/folders/:id', (req, res) => {
    const db = getDb();
    runTransaction(db, () => {
      const target = db.prepare('SELECT parent_id FROM folders WHERE id = ?').get(req.params.id) as
        | { parent_id: string | null }
        | undefined;
      // Preserve child folders and conversations by reparenting them upward safely
      db.prepare('UPDATE folders SET parent_id = ? WHERE parent_id = ?').run(
        target?.parent_id || null,
        req.params.id
      );
      db.prepare('UPDATE conversations SET folder_id = ? WHERE folder_id = ?').run(
        target?.parent_id || null,
        req.params.id
      );
      db.prepare('DELETE FROM folders WHERE id = ?').run(req.params.id);
    });
    res.json({ ok: true });
  });

  // --- Tags ---
  router.get('/tags', (_req, res) => {
    const db = getDb();
    const tags = db
      .prepare(
        `SELECT t.*, (SELECT COUNT(*) FROM conversation_tags ct JOIN conversations c ON ct.conversation_id = c.id WHERE ct.tag_id = t.id AND c.is_trashed = 0 AND c.merged_into_id IS NULL) as usage_count
         FROM tags t
         ORDER BY t.name COLLATE NOCASE ASC`
      )
      .all() as unknown as Tag[];
    res.json({ tags });
  });

  router.patch('/tags/:id', (req, res) => {
    const db = getDb();
    const updates: string[] = [];
    const args: string[] = [];
    if (req.body.color !== undefined) {
      updates.push('color = ?');
      args.push(String(req.body.color));
    }
    if (req.body.icon !== undefined) {
      updates.push('icon = ?');
      args.push(String(req.body.icon));
    }
    if (updates.length > 0) {
      db.prepare(`UPDATE tags SET ${updates.join(', ')} WHERE id = ?`).run(...args, req.params.id);
    }
    res.json({ ok: true });
  });

  router.post('/conversations/:id/tags', (req, res) => {
    const db = getDb();
    const name = String(req.body.name || '').trim();
    if (!name) {
      res.status(400).json({ error: 'Tag name is required.' });
      return;
    }
    const now = Date.now();
    let tag: Tag | undefined;
    runTransaction(db, () => {
      tag = db.prepare('SELECT * FROM tags WHERE LOWER(name) = LOWER(?)').get(name) as Tag | undefined;
      if (!tag) {
        const tid = crypto.randomUUID();
        db.prepare('INSERT INTO tags (id, name, created_at) VALUES (?, ?, ?)').run(tid, name, now);
        tag = { id: tid, name, created_at: now };
      }
      db.prepare('INSERT OR IGNORE INTO conversation_tags (conversation_id, tag_id) VALUES (?, ?)').run(
        req.params.id,
        tag.id
      );
    });
    res.status(201).json({ tag });
  });

  router.delete('/conversations/:id/tags/:tagId', (req, res) => {
    const db = getDb();
    db.prepare('DELETE FROM conversation_tags WHERE conversation_id = ? AND tag_id = ?').run(
      req.params.id,
      req.params.tagId
    );
    res.json({ ok: true });
  });

  // --- Virtual Merges (Non-destructive Conversation Merging) ---
  router.get('/merges', (_req, res) => {
    const db = getDb();
    const merges = db.prepare('SELECT * FROM merges ORDER BY updated_at DESC').all() as Array<
      Omit<VirtualMerge, 'items'>
    >;

    const result: VirtualMerge[] = merges.map((m) => {
      const items = db
        .prepare(
          `SELECT mi.*, c.title, c.source, c.message_count, c.created_at, c.updated_at, c.external_id
           FROM merge_items mi
           JOIN conversations c ON mi.conversation_id = c.id
           WHERE mi.merge_id = ? AND c.is_trashed = 0 AND c.merged_into_id IS NULL
           ORDER BY mi.position ASC`
        )
        .all(m.id) as Array<Record<string, unknown>>;

      let totalMsgs = 0;
      const mappedItems = items.map((it) => {
        totalMsgs += Number(it.message_count || 0);
        return {
          id: String(it.id),
          merge_id: String(it.merge_id),
          conversation_id: String(it.conversation_id),
          position: Number(it.position),
          added_at: Number(it.added_at),
          conversation: {
            id: String(it.conversation_id),
            external_id: it.external_id ? String(it.external_id) : null,
            import_hash: '',
            title: String(it.title),
            source: String(it.source) as ConversationSummary['source'],
            is_external: 1,
            cloned_from_id: null,
            model_slug: null,
            project_id: null,
            folder_id: null,
            is_favorite: 0,
            is_archived: 0,
            is_trashed: 0,
            trashed_at: null,
            message_count: Number(it.message_count || 0),
            created_at: Number(it.created_at),
            updated_at: Number(it.updated_at),
            imported_at: Number(it.created_at),
            tags: [],
          },
        };
      });

      return { ...m, items: mappedItems, total_messages: totalMsgs };
    });

    res.json({ merges: result });
  });

  router.post('/merges', (req, res) => {
    const db = getDb();
    const title = String(req.body.title || '').trim();
    const convIds = Array.isArray(req.body.conversation_ids) ? (req.body.conversation_ids as string[]) : [];
    if (!title) {
      res.status(400).json({ error: 'Merged collection title is required.' });
      return;
    }
    if (convIds.length < 2) {
      res.status(400).json({ error: 'Select at least 2 conversations to merge.' });
      return;
    }

    const now = Date.now();
    const mergeId = crypto.randomUUID();
    runTransaction(db, () => {
      db.prepare(
        `INSERT INTO merges (id, title, description, project_id, folder_id, is_favorite, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?)`
      ).run(mergeId, title, String(req.body.description || ''), req.body.project_id || null, req.body.folder_id || null, now, now);

      const insItem = db.prepare(
        'INSERT INTO merge_items (id, merge_id, conversation_id, position, added_at) VALUES (?, ?, ?, ?, ?)'
      );
      convIds.forEach((cid, idx) => {
        insItem.run(crypto.randomUUID(), mergeId, cid, idx, now);
      });
    });

    res.status(201).json({ id: mergeId });
  });

  router.get('/merges/:id/reader', (req, res) => {
    const db = getDb();
    const merge = db.prepare('SELECT * FROM merges WHERE id = ?').get(req.params.id) as
      | Omit<VirtualMerge, 'items'>
      | undefined;
    if (!merge) {
      res.status(404).json({ error: 'Merged collection not found.' });
      return;
    }

    const items = db
      .prepare(
        `SELECT mi.*, c.title, c.external_id, c.source, c.message_count, c.created_at, c.updated_at
         FROM merge_items mi
         JOIN conversations c ON mi.conversation_id = c.id
         WHERE mi.merge_id = ? AND c.is_trashed = 0 AND c.merged_into_id IS NULL
         ORDER BY mi.position ASC`
      )
      .all(req.params.id) as Array<Record<string, unknown>>;

    const continuousMessages: ArchiveMessage[] = [];
    const sourceSections: Array<{
      conversation_id: string;
      external_id: string | null;
      title: string;
      position: number;
      start_index: number;
      message_count: number;
      created_at: number;
    }> = [];

    for (const item of items) {
      const convId = String(item.conversation_id);
      const msgs = db
        .prepare(
          'SELECT * FROM messages WHERE conversation_id = ? AND is_active_branch = 1 ORDER BY sequence_order ASC'
        )
        .all(convId) as Array<Record<string, unknown>>;

      const startIndex = continuousMessages.length;
      for (const m of msgs) {
        continuousMessages.push({
          id: String(m.id),
          conversation_id: convId,
          external_message_id: m.external_message_id ? String(m.external_message_id) : null,
          parent_external_id: m.parent_external_id ? String(m.parent_external_id) : null,
          branch_index: Number(m.branch_index || 0),
          is_active_branch: 1,
          role: m.role as ArchiveMessage['role'],
          author_name: String(m.author_name || ''),
          content: String(m.content || ''),
          content_type: String(m.content_type || 'text'),
          attachments: JSON.parse(String(m.attachments_json || '[]')),
          metadata: JSON.parse(String(m.metadata_json || '{}')),
          sequence_order: Number(m.sequence_order || 0),
          created_at: m.created_at != null ? Number(m.created_at) : null,
          updated_at: m.updated_at != null ? Number(m.updated_at) : null,
          is_edited: Number(m.is_edited || 0),
          source_conversation_id: convId,
          source_conversation_title: String(item.title),
        });
      }

      sourceSections.push({
        conversation_id: convId,
        external_id: item.external_id ? String(item.external_id) : null,
        title: String(item.title),
        position: Number(item.position),
        start_index: startIndex,
        message_count: msgs.length,
        created_at: Number(item.created_at),
      });
    }

    res.json({
      merge,
      source_sections: sourceSections,
      messages: hydrateMessageAttachmentsOnRead(continuousMessages),
    });
  });

  router.patch('/merges/:id', (req, res) => {
    const db = getDb();
    const updates: string[] = [];
    const args: Array<string | number | null> = [];
    if (req.body.title !== undefined) {
      updates.push('title = ?');
      args.push(String(req.body.title).trim());
    }
    if (req.body.description !== undefined) {
      updates.push('description = ?');
      args.push(String(req.body.description));
    }
    if (req.body.is_favorite !== undefined) {
      updates.push('is_favorite = ?');
      args.push(req.body.is_favorite ? 1 : 0);
    }
    if (updates.length > 0) {
      updates.push('updated_at = ?');
      args.push(Date.now());
      db.prepare(`UPDATE merges SET ${updates.join(', ')} WHERE id = ?`).run(...args, req.params.id);
    }
    res.json({ ok: true });
  });

  router.post('/merges/:id/reorder', (req, res) => {
    const db = getDb();
    const orderedIds = Array.isArray(req.body.conversation_ids) ? (req.body.conversation_ids as string[]) : [];
    const now = Date.now();
    runTransaction(db, () => {
      const upd = db.prepare(
        'UPDATE merge_items SET position = ? WHERE merge_id = ? AND conversation_id = ?'
      );
      orderedIds.forEach((cid, idx) => {
        upd.run(idx, req.params.id, cid);
      });
      db.prepare('UPDATE merges SET updated_at = ? WHERE id = ?').run(now, req.params.id);
    });
    res.json({ ok: true });
  });

  router.post('/merges/:id/items', (req, res) => {
    const db = getDb();
    const convId = String(req.body.conversation_id || '');
    if (!convId) {
      res.status(400).json({ error: 'conversation_id is required.' });
      return;
    }
    const now = Date.now();
    const maxPos = (
      db.prepare('SELECT COALESCE(MAX(position), -1) as p FROM merge_items WHERE merge_id = ?').get(req.params.id) as {
        p: number;
      }
    ).p;
    db.prepare(
      'INSERT OR IGNORE INTO merge_items (id, merge_id, conversation_id, position, added_at) VALUES (?, ?, ?, ?, ?)'
    ).run(crypto.randomUUID(), req.params.id, convId, Number(maxPos) + 1, now);
    db.prepare('UPDATE merges SET updated_at = ? WHERE id = ?').run(now, req.params.id);
    res.json({ ok: true });
  });

  router.delete('/merges/:id/items/:conversationId', (req, res) => {
    const db = getDb();
    db.prepare('DELETE FROM merge_items WHERE merge_id = ? AND conversation_id = ?').run(
      req.params.id,
      req.params.conversationId
    );
    db.prepare('UPDATE merges SET updated_at = ? WHERE id = ?').run(Date.now(), req.params.id);
    res.json({ ok: true });
  });

  // Dissolve merge (NEVER deletes or modifies original conversations!)
  router.delete('/merges/:id', (req, res) => {
    const db = getDb();
    db.prepare('DELETE FROM merges WHERE id = ?').run(req.params.id);
    res.json({ ok: true });
  });

  // --- True Merges (Physical Database Merge + Lossless Recovery) ---
  router.get('/true-merges', (_req, res) => {
    const trueMerges = listTrueMerges();
    res.json({ true_merges: trueMerges });
  });

  router.post('/true-merges', (req, res) => {
    try {
      if (req.body.confirm !== true && req.body.confirm !== 'true') {
        res.status(400).json({ error: 'True Merge requires explicit user confirmation.' });
        return;
      }
      const conversationIds = Array.isArray(req.body.conversation_ids)
        ? (req.body.conversation_ids as string[])
        : [];
      const title = String(req.body.title || '').trim();
      const result = performTrueMerge({
        conversationIds,
        title,
        projectId: req.body.project_id !== undefined ? req.body.project_id : undefined,
        folderId: req.body.folder_id !== undefined ? req.body.folder_id : undefined,
      });
      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to perform True Merge.',
      });
    }
  });

  router.post('/true-merges/:id/unmerge', (req, res) => {
    try {
      if (req.body.confirm !== true && req.body.confirm !== 'true') {
        res.status(400).json({ error: 'Unmerging a True Merge requires explicit confirmation.' });
        return;
      }
      const result = unmergeTrueMerge(req.params.id);
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to unmerge True Merge.',
      });
    }
  });

  // --- Notes & Annotations ---
  router.get('/notes', (req, res) => {
    const db = getDb();
    const conversationId = req.query.conversationId ? String(req.query.conversationId) : null;
    const projectId = req.query.projectId ? String(req.query.projectId) : null;

    const where: string[] = [];
    const args: string[] = [];
    if (conversationId) {
      where.push('n.conversation_id = ?');
      args.push(conversationId);
    }
    if (projectId) {
      where.push('n.project_id = ?');
      args.push(projectId);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const notes = db
      .prepare(
        `SELECT n.*, c.title as conversation_title
         FROM notes n
         LEFT JOIN conversations c ON n.conversation_id = c.id
         ${whereSql}
         ORDER BY n.updated_at DESC`
      )
      .all(...args) as unknown as Note[];
    res.json({ notes });
  });

  router.post('/notes', (req, res) => {
    const db = getDb();
    const now = Date.now();
    const id = crypto.randomUUID();
    const title = String(req.body.title || 'Untitled Note').trim();
    const content = String(req.body.content || '');
    const noteType = String(req.body.note_type || 'user_note');

    runTransaction(db, () => {
      db.prepare(
        `INSERT INTO notes (id, title, content, conversation_id, message_id, project_id, folder_id, note_type, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        title,
        content,
        req.body.conversation_id || null,
        req.body.message_id || null,
        req.body.project_id || null,
        req.body.folder_id || null,
        noteType,
        now,
        now
      );
      db.prepare(
        'INSERT INTO note_versions (id, note_id, version_number, title, content, created_at) VALUES (?, ?, 1, ?, ?, ?)'
      ).run(crypto.randomUUID(), id, title, content, now);
      syncNoteFts(db, id);
    });

    const note = db.prepare('SELECT * FROM notes WHERE id = ?').get(id);
    res.status(201).json({ note });
  });

  router.patch('/notes/:id', (req, res) => {
    const db = getDb();
    const existing = db.prepare('SELECT * FROM notes WHERE id = ?').get(req.params.id) as Note | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Note not found.' });
      return;
    }
    const now = Date.now();
    const title = req.body.title !== undefined ? String(req.body.title).trim() : existing.title;
    const content = req.body.content !== undefined ? String(req.body.content) : existing.content;
    const projectId = req.body.project_id !== undefined ? req.body.project_id : existing.project_id;
    const folderId = req.body.folder_id !== undefined ? req.body.folder_id : existing.folder_id;

    runTransaction(db, () => {
      db.prepare(
        'UPDATE notes SET title = ?, content = ?, project_id = ?, folder_id = ?, updated_at = ? WHERE id = ?'
      ).run(title, content, projectId || null, folderId || null, now, req.params.id);

      const verCount = (
        db.prepare('SELECT COUNT(*) as c FROM note_versions WHERE note_id = ?').get(req.params.id) as { c: number }
      ).c;
      db.prepare(
        'INSERT INTO note_versions (id, note_id, version_number, title, content, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(crypto.randomUUID(), req.params.id, verCount + 1, title, content, now);
      syncNoteFts(db, req.params.id);
    });

    res.json({ ok: true });
  });

  router.get('/notes/:id/versions', (req, res) => {
    const db = getDb();
    const versions = db
      .prepare('SELECT * FROM note_versions WHERE note_id = ? ORDER BY version_number DESC')
      .all(req.params.id);
    res.json({ versions });
  });

  router.delete('/notes/:id', (req, res) => {
    const db = getDb();
    runTransaction(db, () => {
      db.prepare('DELETE FROM fts_notes WHERE note_id = ?').run(req.params.id);
      db.prepare('DELETE FROM notes WHERE id = ?').run(req.params.id);
    });
    res.json({ ok: true });
  });

  // --- Knowledge Library ---
  router.get('/knowledge', (_req, res) => {
    const db = getDb();
    const rows = db.prepare('SELECT id FROM knowledge_pages ORDER BY updated_at DESC').all() as Array<{ id: string }>;
    const pages = rows.map((r) => getKnowledgePageById(r.id)).filter(Boolean);
    res.json({ pages });
  });

  router.post('/knowledge', (req, res) => {
    const page = saveKnowledgePage({
      title: String(req.body.title || 'Untitled Knowledge Entry'),
      category: req.body.category || 'research',
      content: String(req.body.content || ''),
      provenance: req.body.provenance || 'user_written',
      model_used: req.body.model_used || null,
      project_id: req.body.project_id || null,
      links: Array.isArray(req.body.links) ? req.body.links : [],
    });
    res.status(201).json({ page });
  });

  router.patch('/knowledge/:id', (req, res) => {
    const existing = getKnowledgePageById(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'Knowledge page not found.' });
      return;
    }
    const page = saveKnowledgePage({
      id: req.params.id,
      title: req.body.title !== undefined ? String(req.body.title) : existing.title,
      category: req.body.category || existing.category,
      content: req.body.content !== undefined ? String(req.body.content) : existing.content,
      provenance: req.body.provenance || existing.provenance,
      model_used: req.body.model_used !== undefined ? req.body.model_used : existing.model_used,
      project_id: req.body.project_id !== undefined ? req.body.project_id : existing.project_id,
      links: Array.isArray(req.body.links) ? req.body.links : undefined,
    });
    res.json({ page });
  });

  router.delete('/knowledge/:id', (req, res) => {
    const db = getDb();
    runTransaction(db, () => {
      db.prepare('DELETE FROM fts_knowledge WHERE page_id = ?').run(req.params.id);
      db.prepare('DELETE FROM knowledge_pages WHERE id = ?').run(req.params.id);
    });
    res.json({ ok: true });
  });

  router.post('/knowledge/extract-local', (req, res) => {
    try {
      const page = runLocalKnowledgeExtraction({
        conversation_ids: Array.isArray(req.body.conversation_ids) ? req.body.conversation_ids : [],
        category: req.body.category || 'summary',
        title: req.body.title,
        project_id: req.body.project_id || null,
      });
      res.status(201).json({ page });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Extraction failed.' });
    }
  });

  router.post('/knowledge/extract-ai', async (req, res) => {
    try {
      const rawProv = String(req.body.provider || 'gemini');
      const provider: AiProviderType | 'custom_openai' =
        rawProv === 'ollama' ||
        rawProv === 'openai_compatible' ||
        rawProv === 'custom_openai' ||
        rawProv === 'gemini'
          ? rawProv
          : 'gemini';

      const page = await runExternalAiKnowledgeExtraction({
        conversation_ids: Array.isArray(req.body.conversation_ids) ? req.body.conversation_ids : [],
        category: req.body.category || 'summary',
        title: req.body.title,
        project_id: req.body.project_id || null,
        provider,
        custom_endpoint: req.body.custom_endpoint,
        custom_model: req.body.custom_model,
        user_confirmed_external_send: Boolean(req.body.user_confirmed_external_send),
      });
      res.status(201).json({ page });
    } catch (err) {
      const db = getDb();
      const savedKey = (
        db.prepare("SELECT value FROM settings WHERE key = 'ai_openai_api_key'").get() as
          | { value?: string }
          | undefined
      )?.value;
      res.status(400).json({
        error: sanitizeSecretFromText(
          err instanceof Error ? err.message : 'AI synthesis failed.',
          savedKey ? [savedKey] : []
        ),
      });
    }
  });

  // --- AI Provider Diagnostics & Ollama Model Discovery ---
  router.post('/ai/ollama/models', async (req, res) => {
    try {
      const url = typeof req.body?.url === 'string' ? req.body.url : 'http://localhost:11434';
      const result = await listOllamaModels(url);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to reach Ollama.' });
    }
  });

  router.post('/ai/ollama/test-chat', async (req, res) => {
    try {
      const db = getDb();
      const result = await testOllamaChatModelConnection({
        db,
        url: typeof req.body?.url === 'string' ? req.body.url : undefined,
        model: typeof req.body?.model === 'string' ? req.body.model : undefined,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: sanitizeSecretFromText(
          err instanceof Error ? err.message : 'Ollama chat model test failed.'
        ),
      });
    }
  });

  router.post('/ai/ollama/test-embedding', async (req, res) => {
    try {
      const db = getDb();
      const result = await testOllamaEmbeddingModelConnection({
        db,
        url: typeof req.body?.url === 'string' ? req.body.url : undefined,
        model: typeof req.body?.model === 'string' ? req.body.model : undefined,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: sanitizeSecretFromText(
          err instanceof Error ? err.message : 'Ollama embedding model test failed.'
        ),
      });
    }
  });

  router.post('/ai/test', async (req, res) => {
    const apiKeyInput = typeof req.body?.apiKey === 'string' ? req.body.apiKey : undefined;
    try {
      const db = getDb();
      const rawProv = String(req.body?.provider || 'ollama');
      const provider: AiProviderType | 'custom_openai' =
        rawProv === 'ollama' ||
        rawProv === 'openai_compatible' ||
        rawProv === 'custom_openai' ||
        rawProv === 'gemini'
          ? rawProv
          : 'ollama';
      const result = await testAiProviderConnection({
        db,
        provider,
        url: typeof req.body?.url === 'string' ? req.body.url : undefined,
        model: typeof req.body?.model === 'string' ? req.body.model : undefined,
        apiKey: apiKeyInput,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: sanitizeSecretFromText(
          err instanceof Error ? err.message : 'AI connection test failed.',
          apiKeyInput ? [apiKeyInput] : []
        ),
      });
    }
  });

  // --- Title Match Sort (100% Offline, Deterministic, No AI & No Message Reads) ---
  router.post('/title-sort/parse-files', upload.array('files', 100), (req, res) => {
    try {
      const uploadedFiles = Array.isArray(req.files) ? req.files : [];
      if (uploadedFiles.length === 0) {
        res.status(400).json({ error: 'Select one or more Project TXT, Markdown, CSV, or JSON files.' });
        return;
      }
      const parsed = parseTitleMatchFiles(
        uploadedFiles.map((f) => ({
          originalname: f.originalname || 'Project.txt',
          content: f.buffer.toString('utf8'),
        }))
      );
      res.json(parsed);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to parse Project title files.',
      });
    }
  });

  router.post('/title-sort/parse-text', (req, res) => {
    try {
      const rawText = typeof req.body?.content === 'string' ? req.body.content : '';
      const formatOrName =
        typeof req.body?.filename === 'string' && req.body.filename.trim()
          ? req.body.filename.trim()
          : typeof req.body?.format === 'string' && req.body.format.trim() && req.body.format !== 'auto'
          ? req.body.format.trim()
          : undefined;
      const parsed = parseTitleMatchText(rawText, formatOrName);
      res.json(parsed);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to parse Project title list.',
      });
    }
  });

  router.post('/title-sort/preview', (req, res) => {
    try {
      const preview = previewTitleMatchSort({
        conversation_ids: Array.isArray(req.body?.conversation_ids)
          ? req.body.conversation_ids
          : [],
        project_lists: Array.isArray(req.body?.project_lists) ? req.body.project_lists : [],
      });
      res.json(preview);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to preview Title Match Sort.',
      });
    }
  });

  router.post('/title-sort/apply', (req, res) => {
    try {
      const decisions = Array.isArray(req.body?.decisions) ? req.body.decisions : [];
      const result = applyTitleMatchDecisions(decisions);
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to apply Title Match Sort changes.',
      });
    }
  });

  // --- AI Sort Chats (Sidebar List Parsing, Background Classification, Stop & Apply) ---
  router.post('/sort-chats/parse', upload.single('file'), (req, res) => {
    try {
      let rawText = '';
      let formatOrName: string | undefined;

      if (req.file) {
        rawText = req.file.buffer.toString('utf8');
        formatOrName = req.file.originalname || undefined;
      } else {
        rawText = typeof req.body?.content === 'string' ? req.body.content : '';
        formatOrName =
          typeof req.body?.filename === 'string' && req.body.filename.trim()
            ? req.body.filename.trim()
            : typeof req.body?.format === 'string' && req.body.format.trim() && req.body.format !== 'auto'
            ? req.body.format.trim()
            : undefined;
      }

      const parsed = parseSidebarListContent(rawText, formatOrName);
      const db = getDb();
      const existingProjects = db.prepare('SELECT id, name FROM projects').all() as Array<{
        id: string;
        name: string;
      }>;
      const annotated = annotateSidebarProjectsWithArchive(parsed, existingProjects);
      res.json(annotated);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to parse sidebar list.',
      });
    }
  });

  router.post('/sort-chats/jobs', (req, res) => {
    try {
      const rawProv = String(req.body?.provider || 'ollama');
      const provider: AiProviderType | 'custom_openai' =
        rawProv === 'ollama' ||
        rawProv === 'openai_compatible' ||
        rawProv === 'custom_openai' ||
        rawProv === 'gemini'
          ? rawProv
          : 'ollama';

      const job = startSortChatsJob({
        conversation_ids: Array.isArray(req.body?.conversation_ids)
          ? req.body.conversation_ids
          : [],
        sidebar_projects: Array.isArray(req.body?.sidebar_projects)
          ? req.body.sidebar_projects
          : [],
        provider,
        use_exact_title_match: req.body?.use_exact_title_match !== false,
        custom_endpoint:
          typeof req.body?.custom_endpoint === 'string' ? req.body.custom_endpoint : undefined,
        custom_model:
          typeof req.body?.custom_model === 'string' ? req.body.custom_model : undefined,
        user_confirmed_external_send: Boolean(req.body?.user_confirmed_external_send),
      });
      res.status(201).json({ job });
    } catch (err) {
      res.status(400).json({
        error: sanitizeSecretFromText(
          err instanceof Error ? err.message : 'Failed to start AI sorting job.'
        ),
      });
    }
  });

  router.get('/sort-chats/jobs/:jobId', (req, res) => {
    const job = getSortChatsJob(req.params.jobId, getCurrentProfileId());
    if (!job) {
      res.status(404).json({ error: 'Sorting job not found for this archive profile.' });
      return;
    }
    res.json({ job });
  });

  router.post('/sort-chats/jobs/:jobId/stop', (req, res) => {
    const job = stopSortChatsJob(req.params.jobId, getCurrentProfileId());
    if (!job) {
      res.status(404).json({ error: 'Sorting job not found for this archive profile.' });
      return;
    }
    res.json({ job });
  });

  router.post('/sort-chats/jobs/:jobId/retry', (req, res) => {
    try {
      const mode = req.body?.mode === 'all' ? 'all' : 'failed_and_unprocessed';
      const job = retrySortChatsJob(req.params.jobId, mode, getCurrentProfileId());
      if (!job) {
        res.status(404).json({ error: 'Sorting job not found for this archive profile.' });
        return;
      }
      res.json({ job });
    } catch (err) {
      res.status(400).json({
        error: sanitizeSecretFromText(
          err instanceof Error ? err.message : 'Failed to retry sorting job.'
        ),
      });
    }
  });

  router.post('/sort-chats/apply', (req, res) => {
    try {
      const decisions = Array.isArray(req.body?.decisions) ? req.body.decisions : [];
      const result = applySortChatsDecisions(decisions);
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to apply sorting changes.',
      });
    }
  });

  // --- AI Assistant (Direct Instructions, Error Correction, Preview Approval & Undo) ---
  function getSavedOpenAiKey(): string[] {
    try {
      const db = getDb();
      const savedKey = (
        db.prepare("SELECT value FROM settings WHERE key = 'ai_openai_api_key'").get() as
          | { value?: string }
          | undefined
      )?.value;
      return savedKey ? [savedKey] : [];
    } catch {
      return [];
    }
  }

  function formatAssistantRouteError(err: unknown, fallback: string): { status: number; message: string } {
    const raw = err instanceof Error ? err.message : fallback;
    const message = sanitizeSecretFromText(raw, getSavedOpenAiKey());
    if (/permission level is set to/i.test(message)) {
      return { status: 403, message };
    }
    if (/not found/i.test(message)) {
      return { status: 404, message };
    }
    return { status: 400, message };
  }

  router.get('/assistant/sessions', (_req, res) => {
    try {
      const sessions = listAssistantSessions();
      res.json({ sessions });
    } catch (err) {
      const formatted = formatAssistantRouteError(err, 'Failed to list assistant sessions.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  router.post('/assistant/sessions', (req, res) => {
    try {
      const rawPerm = req.body?.permission_level;
      const permission_level: AssistantPermissionLevel | undefined =
        rawPerm === 'read' || rawPerm === 'suggest' || rawPerm === 'edit' ? rawPerm : undefined;
      const rawProv = req.body?.provider;
      const provider: AiProviderType | undefined =
        rawProv === 'ollama' || rawProv === 'openai_compatible' || rawProv === 'gemini'
          ? rawProv
          : rawProv === 'custom_openai'
          ? 'openai_compatible'
          : undefined;

      const session = createAssistantSession({
        title: typeof req.body?.title === 'string' ? req.body.title : undefined,
        permission_level,
        provider,
        scoped_project_ids: Array.isArray(req.body?.scoped_project_ids)
          ? req.body.scoped_project_ids
          : undefined,
        scoped_conversation_ids: Array.isArray(req.body?.scoped_conversation_ids)
          ? req.body.scoped_conversation_ids
          : undefined,
      });
      res.status(201).json({ session });
    } catch (err) {
      const formatted = formatAssistantRouteError(err, 'Failed to create assistant session.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  router.get('/assistant/sessions/:id', (req, res) => {
    try {
      const detail = getAssistantSessionDetail(req.params.id);
      if (!detail) {
        res.status(404).json({ error: 'Assistant session not found.' });
        return;
      }
      res.json(detail);
    } catch (err) {
      const formatted = formatAssistantRouteError(err, 'Failed to load assistant session.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  router.patch('/assistant/sessions/:id', (req, res) => {
    try {
      const rawPerm = req.body?.permission_level;
      const permission_level: AssistantPermissionLevel | undefined =
        rawPerm === 'read' || rawPerm === 'suggest' || rawPerm === 'edit' ? rawPerm : undefined;
      const rawProv = req.body?.provider;
      const provider: AiProviderType | 'custom_openai' | undefined =
        rawProv === 'ollama' ||
        rawProv === 'openai_compatible' ||
        rawProv === 'custom_openai' ||
        rawProv === 'gemini'
          ? rawProv
          : undefined;

      const updated = updateAssistantSession(req.params.id, {
        title: typeof req.body?.title === 'string' ? req.body.title : undefined,
        permission_level,
        provider,
        scoped_project_ids: Array.isArray(req.body?.scoped_project_ids)
          ? req.body.scoped_project_ids
          : undefined,
        scoped_conversation_ids: Array.isArray(req.body?.scoped_conversation_ids)
          ? req.body.scoped_conversation_ids
          : undefined,
      });
      if (!updated) {
        res.status(404).json({ error: 'Assistant session not found.' });
        return;
      }
      res.json({ session: updated });
    } catch (err) {
      const formatted = formatAssistantRouteError(err, 'Failed to update assistant session.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  router.delete('/assistant/sessions/:id', (req, res) => {
    try {
      const deleted = deleteAssistantSession(req.params.id);
      if (!deleted) {
        res.status(404).json({ error: 'Assistant session not found.' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      const formatted = formatAssistantRouteError(err, 'Failed to delete assistant session.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  router.post('/assistant/sessions/:id/instruct', async (req, res) => {
    try {
      const rawPerm = req.body?.permission_level;
      const permission_level: AssistantPermissionLevel | undefined =
        rawPerm === 'read' || rawPerm === 'suggest' || rawPerm === 'edit' ? rawPerm : undefined;
      const rawProv = req.body?.provider;
      const provider: AiProviderType | 'custom_openai' | undefined =
        rawProv === 'ollama' ||
        rawProv === 'openai_compatible' ||
        rawProv === 'custom_openai' ||
        rawProv === 'gemini'
          ? rawProv
          : undefined;

      const result = await submitAssistantInstruction({
        session_id: req.params.id,
        instruction: typeof req.body?.instruction === 'string' ? req.body.instruction : '',
        permission_level,
        provider,
        user_confirmed_external_send: Boolean(req.body?.user_confirmed_external_send),
        request_id: typeof req.body?.request_id === 'string' ? req.body.request_id : undefined,
      });
      res.json(result);
    } catch (err) {
      const formatted = formatAssistantRouteError(err, 'AI Assistant instruction failed.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  router.post('/assistant/cancel', (req, res) => {
    const requestId = typeof req.body?.request_id === 'string' ? req.body.request_id : '';
    const cancelled = requestId ? cancelAssistantRequest(requestId, getCurrentProfileId()) : false;
    res.json({ cancelled });
  });

  router.get('/assistant/activities', (req, res) => {
    try {
      const sessionId =
        typeof req.query.sessionId === 'string' && req.query.sessionId.trim()
          ? req.query.sessionId.trim()
          : undefined;
      const rawLimit = Number(req.query.limit);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, Math.floor(rawLimit)) : 100;
      const activities = listAssistantActivities(sessionId, limit);
      res.json({ activities });
    } catch (err) {
      const formatted = formatAssistantRouteError(err, 'Failed to list AI activities.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  router.post('/assistant/activities/:id/approve', (req, res) => {
    try {
      const result = approveAssistantActivity(req.params.id, {
        confirm_destructive: Boolean(req.body?.confirm_destructive),
      });
      res.json(result);
    } catch (err) {
      const formatted = formatAssistantRouteError(err, 'Failed to approve proposed action.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  router.post('/assistant/activities/:id/reject', (req, res) => {
    try {
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
      const result = rejectAssistantActivity(req.params.id, reason);
      res.json(result);
    } catch (err) {
      const formatted = formatAssistantRouteError(err, 'Failed to reject proposed action.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  router.post('/assistant/activities/:id/undo', (req, res) => {
    try {
      const result = undoAssistantActivity(req.params.id);
      res.json(result);
    } catch (err) {
      const formatted = formatAssistantRouteError(err, 'Failed to undo AI change.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  router.post('/assistant/undo-latest', (req, res) => {
    try {
      const sessionId =
        typeof req.body?.session_id === 'string' && req.body.session_id.trim()
          ? req.body.session_id.trim()
          : undefined;
      const result = undoLatestAssistantActivity(sessionId);
      res.json(result);
    } catch (err) {
      const formatted = formatAssistantRouteError(err, 'Failed to undo latest AI change.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  // --- Import Flow (Two-step: Inspect -> Commit) ---
  router.post('/import/inspect', upload.single('file'), async (req, res) => {
    try {
      if (!req.file) {
        res.status(400).json({ error: 'No file uploaded.' });
        return;
      }
      const inspection = await inspectUploadedFile(req.file.buffer, req.file.originalname);
      res.json(inspection);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to parse uploaded file.' });
    }
  });

  router.post('/import/inspect-batch', upload.array('files', 100), async (req, res) => {
    try {
      const uploaded = Array.isArray(req.files) ? req.files : [];
      if (uploaded.length === 0) {
        res.status(400).json({ error: 'No files uploaded.' });
        return;
      }
      const inspection = await inspectUploadedFiles(
        uploaded.map((f) => ({
          buffer: f.buffer,
          originalname: f.originalname,
          size: f.size,
          mimetype: f.mimetype,
        }))
      );
      res.json(inspection);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to inspect uploaded files.' });
    }
  });

  router.post('/import/commit', (req, res) => {
    try {
      const result = commitImportSession({
        session_id: String(req.body.session_id || ''),
        decisions: Array.isArray(req.body.decisions) ? req.body.decisions : [],
        project_id: req.body.project_id || null,
        folder_id: req.body.folder_id || null,
        tag_names: Array.isArray(req.body.tag_names) ? req.body.tag_names : [],
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Commit failed.' });
    }
  });

  router.get('/import/logs', (_req, res) => {
    const db = getDb();
    const logs = db.prepare('SELECT * FROM import_logs ORDER BY created_at DESC LIMIT 50').all();
    res.json({ logs });
  });

  // --- Export & Backup/Restore ---
  router.post('/export', async (req, res) => {
    try {
      const { buffer, filename, contentType } = await generateExport({
        scope: req.body.scope || 'archive',
        format: req.body.format || 'json',
        id: req.body.id,
        selectedIds: req.body.selectedIds,
      });
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(buffer);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Export failed.' });
    }
  });

  router.get('/backup/download', async (_req, res) => {
    try {
      const { buffer, filename, contentType } = await generateExport({
        scope: 'archive',
        format: 'backup_zip',
      });
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(buffer);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Backup generation failed.' });
    }
  });

  router.post('/backup/restore', upload.single('file'), async (req, res) => {
    try {
      if (!req.file) {
        res.status(400).json({ error: 'No backup ZIP file uploaded.' });
        return;
      }
      if (req.body.confirm !== 'true') {
        res.status(400).json({ error: 'Backup restoration requires explicit confirmation.' });
        return;
      }
      const result = await restoreFromBackupZip(req.file.buffer);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Backup restore failed.' });
    }
  });

  // --- Scan & Relink/Restore Attachments for Already-Imported Conversations ---
  router.get('/attachments/scan', (req, res) => {
    try {
      const db = getDb();
      const conversationId =
        typeof req.query.conversationId === 'string' && req.query.conversationId.trim()
          ? req.query.conversationId.trim()
          : undefined;
      const report = scanExistingConversationImages(db, conversationId);
      res.json(report);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to scan conversation attachments.',
      });
    }
  });

  router.post('/attachments/relink', upload.array('files', 200), async (req, res) => {
    try {
      const db = getDb();
      const uploaded = Array.isArray(req.files) ? req.files : [];
      const conversationId =
        typeof req.body?.conversation_id === 'string' && req.body.conversation_id.trim()
          ? req.body.conversation_id.trim()
          : undefined;
      const result = await relinkAndRestoreExistingImages(db, {
        uploadedFiles: uploaded.map((f) => ({
          buffer: f.buffer,
          originalname: f.originalname,
          size: f.size,
          mimetype: f.mimetype,
        })),
        conversationId,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to relink conversation attachments.',
      });
    }
  });

  // --- Serve Extracted Attachments (strictly scoped to active profile, signature MIME, sanitized SVG) ---
  router.get('/attachments/*', (req, res) => {
    const rawRel = String((req.params as Record<string, string>)[0] || '');
    let rel = rawRel;
    try {
      rel = decodeURIComponent(rawRel);
    } catch {
      res.status(400).json({ error: 'Invalid attachment path.' });
      return;
    }
    const attachmentsDir = path.resolve(getCurrentAttachmentsDir());
    const full = path.resolve(attachmentsDir, rel);
    if (!full.startsWith(attachmentsDir + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      res.status(404).json({ error: 'Attachment file not found.' });
      return;
    }

    const stat = fs.statSync(full);
    const headLen = Math.min(stat.size, 65536);
    const headBuf = Buffer.allocUnsafe(headLen);
    const fd = fs.openSync(full, 'r');
    try {
      fs.readSync(fd, headBuf, 0, headLen, 0);
    } finally {
      fs.closeSync(fd);
    }

    const inspected = inspectImageBuffer(headBuf, full);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');

    if (inspected.isImage && inspected.mimeType === 'image/svg+xml') {
      const fullSvg = fs.readFileSync(full);
      const sanitized = sanitizeSvgBuffer(fullSvg);
      res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
      res.setHeader(
        'Content-Security-Policy',
        "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:"
      );
      res.send(sanitized);
      return;
    }

    if (inspected.mimeType && inspected.mimeType !== 'application/octet-stream') {
      res.setHeader('Content-Type', inspected.mimeType);
      res.setHeader('Content-Length', String(stat.size));
      fs.createReadStream(full).pipe(res);
      return;
    }

    res.sendFile(full);
  });

  // Storage path documentation endpoint
  router.get('/storage-info', (_req, res) => {
    const activeId = getCurrentProfileId();
    res.json({
      profile_id: activeId,
      data_root_dir: USER_DATA_ROOT_DIR,
      data_root_source: DATA_DIR_RESOLUTION.source,
      runtime_environment: DATA_DIR_RESOLUTION.environment,
      data_dir: getCurrentProfileDir(activeId),
      database_file: getCurrentDbPath(activeId),
      attachments_dir: getCurrentAttachmentsDir(activeId),
      sqlite_mode: 'WAL (local filesystem)',
    });
  });

  // --- Non-Destructive Message Ordering Inspection, Preview, Apply & Undo ---
  router.get('/ordering-repair/scan', (req, res) => {
    try {
      const db = getDb();
      const onlyProblems = req.query.onlyProblems === '1' || req.query.onlyProblems === 'true';
      const rawLimit = Number(req.query.limit);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(2000, Math.floor(rawLimit)) : 500;
      const result = scanArchiveOrderingIssues(db, { limit, onlyProblems });
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to scan message ordering.',
      });
    }
  });

  router.post('/ordering-repair/preview', async (req, res) => {
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableFinished) {
        controller.abort();
      }
    };
    res.on('close', onClose);
    try {
      const db = getDb();
      const conversationId = String(req.body?.conversation_id || '').trim();
      if (!conversationId) {
        res.status(400).json({ error: 'conversation_id is required.' });
        return;
      }
      const allowAiFallback = Boolean(req.body?.allow_ai_fallback);
      const preview = await previewConversationOrderingRepair(db, conversationId, {
        allowAiFallback,
        signal: controller.signal,
      });
      res.json(preview);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        if (!res.headersSent) {
          res.status(499).json({ error: 'Ordering analysis cancelled by user.' });
        }
        return;
      }
      const msg = err instanceof Error ? err.message : 'Failed to preview message ordering.';
      res.status(/not found/i.test(msg) ? 404 : 400).json({ error: msg });
    } finally {
      res.off('close', onClose);
    }
  });

  router.post('/ordering-repair/apply', (req, res) => {
    try {
      if (req.body?.confirm !== true && req.body?.confirm !== 'true') {
        res.status(400).json({ error: 'Applying message ordering changes requires explicit user confirmation.' });
        return;
      }
      const db = getDb();
      const conversationId = String(req.body?.conversation_id || '').trim();
      if (!conversationId) {
        res.status(400).json({ error: 'conversation_id is required.' });
        return;
      }
      const proposedOrder = Array.isArray(req.body?.proposed_order)
        ? (req.body.proposed_order as ProposedMessageOrderEntry[])
        : undefined;
      const result = applyConversationOrderingRepair(db, {
        conversationId,
        proposedOrder,
        sourceNote: typeof req.body?.source_note === 'string' ? req.body.source_note : undefined,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to apply message ordering repair.',
      });
    }
  });

  router.post('/ordering-repair/apply-batch', async (req, res) => {
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableFinished) {
        controller.abort();
      }
    };
    res.on('close', onClose);
    try {
      if (req.body?.confirm !== true && req.body?.confirm !== 'true') {
        res.status(400).json({ error: 'Batch ordering repair requires explicit user confirmation.' });
        return;
      }
      const db = getDb();
      const conversationIds = Array.isArray(req.body?.conversation_ids)
        ? (req.body.conversation_ids as unknown[]).map((x) => String(x || '')).filter(Boolean)
        : [];
      if (conversationIds.length === 0) {
        res.status(400).json({ error: 'Select at least one conversation to repair.' });
        return;
      }
      const result = await applyBatchOrderingRepair(db, {
        conversationIds,
        allowAiFallback: Boolean(req.body?.allow_ai_fallback),
        signal: controller.signal,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        if (!res.headersSent) {
          res.status(499).json({ error: 'Batch ordering repair cancelled by user.' });
        }
        return;
      }
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to apply batch ordering repair.',
      });
    } finally {
      res.off('close', onClose);
    }
  });

  router.get('/ordering-repair/snapshots', (req, res) => {
    try {
      const db = getDb();
      const conversationId =
        typeof req.query.conversationId === 'string' && req.query.conversationId.trim()
          ? req.query.conversationId.trim()
          : undefined;
      const snapshots = listOrderingSnapshots(db, conversationId);
      res.json({ snapshots });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to load ordering repair snapshots.',
      });
    }
  });

  router.post('/ordering-repair/undo', (req, res) => {
    try {
      if (req.body?.confirm !== true && req.body?.confirm !== 'true') {
        res.status(400).json({ error: 'Undoing ordering repair requires explicit user confirmation.' });
        return;
      }
      const db = getDb();
      const result = undoOrderingRepair(db, {
        snapshotId: typeof req.body?.snapshot_id === 'string' ? req.body.snapshot_id : undefined,
        batchId: typeof req.body?.batch_id === 'string' ? req.body.batch_id : undefined,
        conversationId:
          typeof req.body?.conversation_id === 'string' ? req.body.conversation_id : undefined,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to undo ordering repair.',
      });
    }
  });

  return router;
}
