import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getAppVersion, USER_DATA_ROOT_DIR } from './appPaths.ts';
import {
  copyFileSyncWithRetry,
  cpSyncWithRetry,
  rmSyncWithRetry,
  writeJsonAtomicSync,
} from './fsRetry.ts';

export const ROOT_DATA_DIR = USER_DATA_ROOT_DIR;
export const LEGACY_DB_PATH = path.join(ROOT_DATA_DIR, 'archive.sqlite');
export const LEGACY_ATTACHMENTS_DIR = path.join(ROOT_DATA_DIR, 'attachments');
export const PROFILES_DIR = path.join(ROOT_DATA_DIR, 'profiles');
export const BACKUPS_DIR = path.join(ROOT_DATA_DIR, 'backups');
export const APP_SETTINGS_PATH = path.join(ROOT_DATA_DIR, 'application-settings.json');

export const APP_VERSION = getAppVersion();
export const BACKUP_FORMAT_VERSION = 2;

export interface ProfileRecord {
  id: string;
  name: string;
  created_at: number;
  updated_at: number;
}

export interface MigrationRecord {
  status: 'completed' | 'fallback_legacy';
  completed_at: number;
  backup_dir: string;
  source_db_path: string;
  target_profile_id: string;
  verified_conversations: number;
  verified_messages: number;
  verified_non_empty_messages: number;
  verified_content_sha256: string;
  verified_attachments: number;
}

export interface ApplicationSettings {
  version: number;
  default_profile_id: string;
  profiles: ProfileRecord[];
  migration?: MigrationRecord;
}

export interface ProfilePaths {
  profileId: string;
  profileDir: string;
  dbPath: string;
  attachmentsDir: string;
  settingsJsonPath: string;
}

const profileContextStorage = new AsyncLocalStorage<string>();
const profileLocks = new Map<string, Promise<void>>();

export function runWithProfileContext<T>(profileId: string, fn: () => T): T {
  return profileContextStorage.run(profileId, fn);
}

export function getContextProfileId(): string | null {
  return profileContextStorage.getStore() || null;
}

export async function withProfileLock<T>(profileId: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = profileLocks.get(profileId) || Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  profileLocks.set(profileId, prev.then(() => next, () => next));

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (profileLocks.get(profileId) === next) {
      profileLocks.delete(profileId);
    }
  }
}

export function isValidProfileId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{4,80}$/.test(id);
}

export function getProfilePaths(profileId: string): ProfilePaths {
  if (!isValidProfileId(profileId)) {
    throw new Error(`Invalid profile identifier: "${profileId}"`);
  }
  const profileDir = path.resolve(PROFILES_DIR, profileId);
  if (!profileDir.startsWith(PROFILES_DIR + path.sep)) {
    throw new Error('Invalid profile directory path.');
  }
  return {
    profileId,
    profileDir,
    dbPath: path.join(profileDir, 'archive.sqlite'),
    attachmentsDir: path.join(profileDir, 'attachments'),
    settingsJsonPath: path.join(profileDir, 'profile-settings.json'),
  };
}

export function ensureProfileDirectories(profileId: string): ProfilePaths {
  if (!fs.existsSync(ROOT_DATA_DIR)) fs.mkdirSync(ROOT_DATA_DIR, { recursive: true });
  if (!fs.existsSync(PROFILES_DIR)) fs.mkdirSync(PROFILES_DIR, { recursive: true });
  if (!fs.existsSync(BACKUPS_DIR)) fs.mkdirSync(BACKUPS_DIR, { recursive: true });

  const paths = getProfilePaths(profileId);
  if (!fs.existsSync(paths.profileDir)) fs.mkdirSync(paths.profileDir, { recursive: true });
  if (!fs.existsSync(paths.attachmentsDir)) fs.mkdirSync(paths.attachmentsDir, { recursive: true });
  return paths;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  writeJsonAtomicSync(filePath, data);
}

export function readProfileSettingsJson(profileId: string): Record<string, unknown> {
  const paths = getProfilePaths(profileId);
  if (!fs.existsSync(paths.settingsJsonPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(paths.settingsJsonPath, 'utf8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function writeProfileSettingsJson(
  profile: ProfileRecord,
  dbSettings?: Record<string, string>
): void {
  const paths = ensureProfileDirectories(profile.id);
  const existing = readProfileSettingsJson(profile.id);
  const existingSettings =
    existing.settings && typeof existing.settings === 'object'
      ? (existing.settings as Record<string, string>)
      : {};
  const mergedSettings = dbSettings ? { ...existingSettings, ...dbSettings } : { ...existingSettings };
  delete mergedSettings.ai_openai_api_key;
  delete mergedSettings.clear_ai_openai_api_key;
  delete mergedSettings.ai_openai_api_key_configured;

  writeJsonAtomic(paths.settingsJsonPath, {
    id: profile.id,
    name: profile.name,
    created_at: profile.created_at,
    updated_at: profile.updated_at,
    settings: mergedSettings,
  });
}

export function countFilesRecursive(dir: string): { count: number; bytes: number } {
  if (!fs.existsSync(dir)) return { count: 0, bytes: 0 };
  let count = 0;
  let bytes = 0;
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        count++;
        try {
          bytes += fs.statSync(full).size;
        } catch {
          // ignore
        }
      }
    }
  };
  walk(dir);
  return { count, bytes };
}

export interface DbVerificationDigest {
  conversations: number;
  messages: number;
  non_empty_messages: number;
  content_sha256: string;
}

export function computeDatabaseVerificationDigest(dbPath: string): DbVerificationDigest {
  if (!fs.existsSync(dbPath)) {
    return {
      conversations: 0,
      messages: 0,
      non_empty_messages: 0,
      content_sha256: crypto.createHash('sha256').update('').digest('hex'),
    };
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const hasConvTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='conversations'")
      .get();
    const hasMsgTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='messages'")
      .get();
    if (!hasConvTable || !hasMsgTable) {
      throw new Error('Database is missing required conversations/messages tables.');
    }

    const convCount = Number((db.prepare('SELECT COUNT(*) as c FROM conversations').get() as { c: number }).c || 0);
    const msgCount = Number((db.prepare('SELECT COUNT(*) as c FROM messages').get() as { c: number }).c || 0);
    const nonEmptyCount = Number(
      (
        db
          .prepare('SELECT COUNT(*) as c FROM messages WHERE LENGTH(TRIM(COALESCE(content, \'\'))) > 0')
          .get() as { c: number }
      ).c || 0
    );

    const hash = crypto.createHash('sha256');
    const stmt = db.prepare(
      'SELECT id, conversation_id, role, content FROM messages ORDER BY conversation_id ASC, sequence_order ASC, id ASC'
    );
    for (const row of stmt.iterate() as Iterable<{
      id: string;
      conversation_id: string;
      role: string;
      content: string;
    }>) {
      hash.update(`${row.id}\0${row.conversation_id}\0${row.role}\0${row.content}\n`);
    }

    return {
      conversations: convCount,
      messages: msgCount,
      non_empty_messages: nonEmptyCount,
      content_sha256: hash.digest('hex'),
    };
  } finally {
    db.close();
  }
}

let cachedAppSettings: ApplicationSettings | null = null;
let fallbackToLegacyMode = false;

export function isLegacyFallbackActive(): boolean {
  return fallbackToLegacyMode;
}

function copyLegacyArchiveIntoBackup(backupDir: string): void {
  fs.mkdirSync(backupDir, { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) {
    const src = LEGACY_DB_PATH + suffix;
    if (fs.existsSync(src)) {
      copyFileSyncWithRetry(src, path.join(backupDir, `archive.sqlite${suffix}`));
    }
  }
  if (fs.existsSync(LEGACY_ATTACHMENTS_DIR)) {
    cpSyncWithRetry(LEGACY_ATTACHMENTS_DIR, path.join(backupDir, 'attachments'));
  }
}

function readLegacySettingsSnapshot(dbPath: string): Record<string, string> {
  if (!fs.existsSync(dbPath)) return {};
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const hasSettings = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='settings'")
      .get();
    if (!hasSettings) return {};
    const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>;
    const out: Record<string, string> = {};
    for (const r of rows) out[r.key] = r.value;
    return out;
  } catch {
    return {};
  } finally {
    db.close();
  }
}

export function initializeProfilesAndMigrateIfNeeded(): ApplicationSettings {
  if (cachedAppSettings) return cachedAppSettings;

  if (!fs.existsSync(ROOT_DATA_DIR)) fs.mkdirSync(ROOT_DATA_DIR, { recursive: true });
  if (!fs.existsSync(PROFILES_DIR)) fs.mkdirSync(PROFILES_DIR, { recursive: true });
  if (!fs.existsSync(BACKUPS_DIR)) fs.mkdirSync(BACKUPS_DIR, { recursive: true });

  if (fs.existsSync(APP_SETTINGS_PATH)) {
    const loaded = JSON.parse(fs.readFileSync(APP_SETTINGS_PATH, 'utf8')) as ApplicationSettings;
    if (Array.isArray(loaded.profiles) && loaded.profiles.length > 0) {
      if (!loaded.profiles.some((p) => p.id === loaded.default_profile_id)) {
        loaded.default_profile_id = loaded.profiles[0].id;
      }
      for (const p of loaded.profiles) {
        ensureProfileDirectories(p.id);
      }
      cachedAppSettings = loaded;
      return loaded;
    }
  }

  const now = Date.now();
  const hasLegacyDb = fs.existsSync(LEGACY_DB_PATH);

  if (hasLegacyDb) {
    // Stage safe non-destructive migration preserving the original DB and attachments untouched
    const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
    const backupDir = path.join(BACKUPS_DIR, `pre-migration-${stamp}`);
    const defaultProfileId = crypto.randomUUID();
    const targetPaths = ensureProfileDirectories(defaultProfileId);

    try {
      // 1. Complete pre-migration backup of original files (never touching original DB)
      copyLegacyArchiveIntoBackup(backupDir);

      // 2. Compute verification digest directly from original DB (read-only)
      const sourceDigest = computeDatabaseVerificationDigest(LEGACY_DB_PATH);
      const sourceAttachments = countFilesRecursive(LEGACY_ATTACHMENTS_DIR);

      // 3. Copy database + WAL/SHM + attachments into isolated profile directory
      for (const suffix of ['', '-wal', '-shm']) {
        const src = LEGACY_DB_PATH + suffix;
        if (fs.existsSync(src)) {
          copyFileSyncWithRetry(src, targetPaths.dbPath + suffix);
        }
      }
      if (fs.existsSync(LEGACY_ATTACHMENTS_DIR)) {
        cpSyncWithRetry(LEGACY_ATTACHMENTS_DIR, targetPaths.attachmentsDir);
      }

      // 4. Checkpoint WAL inside the MIGRATED copy (never the original)
      const migratedDb = new DatabaseSync(targetPaths.dbPath);
      try {
        migratedDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } finally {
        migratedDb.close();
      }

      // 5. Verify actual message records, message content checksum, and attachments
      const targetDigest = computeDatabaseVerificationDigest(targetPaths.dbPath);
      const targetAttachments = countFilesRecursive(targetPaths.attachmentsDir);

      if (
        targetDigest.conversations !== sourceDigest.conversations ||
        targetDigest.messages !== sourceDigest.messages ||
        targetDigest.non_empty_messages !== sourceDigest.non_empty_messages ||
        targetDigest.content_sha256 !== sourceDigest.content_sha256 ||
        targetAttachments.count !== sourceAttachments.count
      ) {
        throw new Error(
          `Migration verification mismatch (convs ${targetDigest.conversations}/${sourceDigest.conversations}, msgs ${targetDigest.messages}/${sourceDigest.messages}, attachments ${targetAttachments.count}/${sourceAttachments.count}).`
        );
      }

      const defaultProfile: ProfileRecord = {
        id: defaultProfileId,
        name: 'Default Archive',
        created_at: now,
        updated_at: now,
      };
      const dbSettings = readLegacySettingsSnapshot(targetPaths.dbPath);
      writeProfileSettingsJson(defaultProfile, dbSettings);

      const appSettings: ApplicationSettings = {
        version: 1,
        default_profile_id: defaultProfileId,
        profiles: [defaultProfile],
        migration: {
          status: 'completed',
          completed_at: Date.now(),
          backup_dir: backupDir,
          source_db_path: LEGACY_DB_PATH,
          target_profile_id: defaultProfileId,
          verified_conversations: targetDigest.conversations,
          verified_messages: targetDigest.messages,
          verified_non_empty_messages: targetDigest.non_empty_messages,
          verified_content_sha256: targetDigest.content_sha256,
          verified_attachments: targetAttachments.count,
        },
      };
      writeJsonAtomic(APP_SETTINGS_PATH, appSettings);
      cachedAppSettings = appSettings;
      return appSettings;
    } catch (err) {
      // Migration failed: clean up incomplete target directory, preserve original DB, and allow fallback
      console.error('[My GPT Archive] Profile migration error; falling back safely to original database:', err);
      try {
        rmSyncWithRetry(targetPaths.profileDir);
      } catch {
        // ignore cleanup errors
      }
      fallbackToLegacyMode = true;
      const fallbackProfile: ProfileRecord = {
        id: 'legacy-default',
        name: 'Default Archive (Legacy)',
        created_at: now,
        updated_at: now,
      };
      const fallbackSettings: ApplicationSettings = {
        version: 1,
        default_profile_id: fallbackProfile.id,
        profiles: [fallbackProfile],
      };
      return fallbackSettings;
    }
  }

  // Fresh install with no pre-existing legacy DB
  const defaultProfileId = crypto.randomUUID();
  const defaultProfile: ProfileRecord = {
    id: defaultProfileId,
    name: 'Personal',
    created_at: now,
    updated_at: now,
  };
  ensureProfileDirectories(defaultProfileId);
  writeProfileSettingsJson(defaultProfile, {});
  const freshSettings: ApplicationSettings = {
    version: 1,
    default_profile_id: defaultProfileId,
    profiles: [defaultProfile],
  };
  writeJsonAtomic(APP_SETTINGS_PATH, freshSettings);
  cachedAppSettings = freshSettings;
  return freshSettings;
}

export function getApplicationSettings(): ApplicationSettings {
  return initializeProfilesAndMigrateIfNeeded();
}

export function saveApplicationSettings(next: ApplicationSettings): void {
  if (fallbackToLegacyMode) {
    throw new Error('Cannot modify profile registry while running in legacy fallback mode.');
  }
  writeJsonAtomic(APP_SETTINGS_PATH, next);
  cachedAppSettings = next;
}

export function getProfileRecord(profileId: string): ProfileRecord | null {
  const settings = getApplicationSettings();
  return settings.profiles.find((p) => p.id === profileId) || null;
}

export function getActiveProfileId(): string {
  const ctxId = getContextProfileId();
  const settings = getApplicationSettings();
  if (ctxId) {
    const match = settings.profiles.find((p) => p.id === ctxId);
    if (match) return match.id;
  }
  return settings.default_profile_id;
}

export function resolveActiveStoragePaths(explicitProfileId?: string): ProfilePaths {
  if (fallbackToLegacyMode) {
    return {
      profileId: 'legacy-default',
      profileDir: ROOT_DATA_DIR,
      dbPath: LEGACY_DB_PATH,
      attachmentsDir: LEGACY_ATTACHMENTS_DIR,
      settingsJsonPath: path.join(ROOT_DATA_DIR, 'profile-settings.json'),
    };
  }
  const id = explicitProfileId || getActiveProfileId();
  return getProfilePaths(id);
}

export function listRegisteredProfiles(): ProfileRecord[] {
  return getApplicationSettings().profiles;
}

export function registerNewProfile(name: string, forcedId?: string): ProfileRecord {
  const settings = getApplicationSettings();
  const trimmed = name.trim();
  if (!trimmed) throw new Error('Profile name cannot be empty.');
  if (settings.profiles.some((p) => p.name.toLowerCase() === trimmed.toLowerCase())) {
    throw new Error(`A profile named "${trimmed}" already exists.`);
  }

  let id = forcedId && isValidProfileId(forcedId) ? forcedId : crypto.randomUUID();
  while (settings.profiles.some((p) => p.id === id)) {
    id = crypto.randomUUID();
  }

  const now = Date.now();
  const record: ProfileRecord = {
    id,
    name: trimmed,
    created_at: now,
    updated_at: now,
  };

  ensureProfileDirectories(id);
  writeProfileSettingsJson(record, {});

  const nextSettings: ApplicationSettings = {
    ...settings,
    profiles: [...settings.profiles, record],
  };
  saveApplicationSettings(nextSettings);
  return record;
}

export function renameRegisteredProfile(profileId: string, nextName: string): ProfileRecord {
  const settings = getApplicationSettings();
  const trimmed = nextName.trim();
  if (!trimmed) throw new Error('Profile name cannot be empty.');

  const idx = settings.profiles.findIndex((p) => p.id === profileId);
  if (idx === -1) throw new Error('Profile not found.');

  if (
    settings.profiles.some(
      (p) => p.id !== profileId && p.name.toLowerCase() === trimmed.toLowerCase()
    )
  ) {
    throw new Error(`Another profile named "${trimmed}" already exists.`);
  }

  const updated: ProfileRecord = {
    ...settings.profiles[idx],
    name: trimmed,
    updated_at: Date.now(),
  };
  const nextProfiles = [...settings.profiles];
  nextProfiles[idx] = updated;

  saveApplicationSettings({ ...settings, profiles: nextProfiles });
  writeProfileSettingsJson(updated);
  return updated;
}

export function removeRegisteredProfile(profileId: string): void {
  const settings = getApplicationSettings();
  if (settings.profiles.length <= 1) {
    throw new Error('Cannot delete the last remaining profile.');
  }
  const idx = settings.profiles.findIndex((p) => p.id === profileId);
  if (idx === -1) throw new Error('Profile not found.');

  const remaining = settings.profiles.filter((p) => p.id !== profileId);
  const nextDefault =
    settings.default_profile_id === profileId ? remaining[0].id : settings.default_profile_id;

  saveApplicationSettings({
    ...settings,
    default_profile_id: nextDefault,
    profiles: remaining,
  });

  const paths = getProfilePaths(profileId);
  rmSyncWithRetry(paths.profileDir);
}

export function getProfileStorageStats(profileId: string): {
  db_size_bytes: number;
  attachments_bytes: number;
  attachments_count: number;
  total_size_bytes: number;
  conversation_count: number;
  message_count: number;
} {
  const paths = resolveActiveStoragePaths(profileId);
  let dbSize = 0;
  for (const suffix of ['', '-wal', '-shm']) {
    const f = paths.dbPath + suffix;
    if (fs.existsSync(f)) {
      try {
        dbSize += fs.statSync(f).size;
      } catch {
        // ignore
      }
    }
  }
  const att = countFilesRecursive(paths.attachmentsDir);
  let convCount = 0;
  let msgCount = 0;
  if (fs.existsSync(paths.dbPath)) {
    const db = new DatabaseSync(paths.dbPath, { readOnly: true });
    try {
      const hasConv = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='conversations'")
        .get();
      if (hasConv) {
        convCount = Number(
          (db.prepare('SELECT COUNT(*) as c FROM conversations WHERE is_trashed = 0').get() as { c: number }).c || 0
        );
        msgCount = Number((db.prepare('SELECT COUNT(*) as c FROM messages').get() as { c: number }).c || 0);
      }
    } catch {
      // ignore if empty/initializing
    } finally {
      db.close();
    }
  }
  return {
    db_size_bytes: dbSize,
    attachments_bytes: att.bytes,
    attachments_count: att.count,
    total_size_bytes: dbSize + att.bytes,
    conversation_count: convCount,
    message_count: msgCount,
  };
}
