import fs from 'node:fs';
import path from 'node:path';
import {
  APP_MANAGED_ENTRIES,
  APP_ROOT_DIR,
  isUserProtectedRelativePath,
  UPDATER_DATA_DIR,
  USER_DATA_ROOT_DIR,
} from './appPaths.ts';
import {
  copyFileSyncWithRetry,
  cpSyncWithRetry,
  rmSyncWithRetry,
  unlinkSyncWithRetry,
  writeJsonAtomicSync,
} from './fsRetry.ts';
import { restoreSqliteFromBackup, verifySqliteQuickCheck } from './migrations.ts';

export interface ActiveUpdateDbEntry {
  id: string;
  src: string;
  backup: string;
}

export interface ActiveUpdateCfgEntry {
  src: string;
  backup: string;
}

export interface ActiveUpdateMarker {
  jobId: string;
  phase: 'mutating_app' | 'mutating_db' | 'restarting';
  updaterPid: number;
  appRoot: string;
  dataDir: string;
  updaterDir: string;
  backupAppDir: string;
  backupDataDir: string;
  statusPath: string;
  logPath: string;
  installedStatePath?: string;
  previousVersion: string;
  targetVersion: string;
  previousCommitSha?: string | null;
  targetCommitSha?: string | null;
  appManagedEntries: string[];
  dbBackupManifest?: {
    databases: ActiveUpdateDbEntry[];
    configs: ActiveUpdateCfgEntry[];
  };
  startedAt: number;
}

export interface RecoveryCheckResult {
  recovered: boolean;
  activeUpdaterRunning?: boolean;
  reason?: string;
  restoredAppEntries?: number;
  restoredDatabases?: number;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    return code === 'EPERM';
  }
}

function appendRecoveryLog(logPath: string, message: string): void {
  try {
    const dir = path.dirname(logPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] [startup-recovery] ${message}\n`, 'utf8');
  } catch {
    // ignore log write failures during recovery
  }
}

function restoreEntrySafe(src: string, dest: string): void {
  const stat = fs.lstatSync(src);
  if (stat.isDirectory()) {
    cpSyncWithRetry(src, dest);
  } else {
    copyFileSyncWithRetry(src, dest);
  }
}

export function getActiveUpdateMarkerPath(updaterDir = UPDATER_DATA_DIR): string {
  return path.join(updaterDir, 'active-update.json');
}

export function recoverInterruptedUpdateIfNeeded(options?: {
  updaterDir?: string;
  appRoot?: string;
  dataDir?: string;
}): RecoveryCheckResult {
  const updaterDir = options?.updaterDir || UPDATER_DATA_DIR;
  const markerPath = getActiveUpdateMarkerPath(updaterDir);
  if (!fs.existsSync(markerPath)) {
    return { recovered: false };
  }

  let marker: ActiveUpdateMarker;
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as ActiveUpdateMarker;
  } catch (err) {
    return {
      recovered: false,
      reason: `Interrupted update marker is unreadable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // If the independent updater process is still alive (e.g., waiting for /api/health
  // while the newly started server boots), do NOT interfere with the live update.
  if (marker.updaterPid && isProcessAlive(marker.updaterPid)) {
    return { recovered: false, activeUpdaterRunning: true };
  }

  const appRoot = marker.appRoot || options?.appRoot || APP_ROOT_DIR;
  const dataDir = marker.dataDir || options?.dataDir || USER_DATA_ROOT_DIR;
  const entries = Array.isArray(marker.appManagedEntries) && marker.appManagedEntries.length > 0
    ? marker.appManagedEntries
    : [...APP_MANAGED_ENTRIES];

  let restoredAppEntries = 0;
  let restoredDatabases = 0;

  if (marker.backupAppDir && fs.existsSync(marker.backupAppDir)) {
    for (const entry of entries) {
      if (isUserProtectedRelativePath(entry)) continue;
      const backupItem = path.join(marker.backupAppDir, entry);
      const targetItem = path.join(appRoot, entry);
      if (fs.existsSync(backupItem)) {
        rmSyncWithRetry(targetItem);
        restoreEntrySafe(backupItem, targetItem);
        restoredAppEntries++;
      } else if (fs.existsSync(targetItem)) {
        rmSyncWithRetry(targetItem);
      }
    }
  }

  if (marker.dbBackupManifest) {
    for (const dbEntry of marker.dbBackupManifest.databases || []) {
      if (fs.existsSync(dbEntry.backup)) {
        restoreSqliteFromBackup(dbEntry.backup, dbEntry.src);
        verifySqliteQuickCheck(dbEntry.src);
        restoredDatabases++;
      }
    }
    for (const cfgEntry of marker.dbBackupManifest.configs || []) {
      if (fs.existsSync(cfgEntry.backup)) {
        copyFileSyncWithRetry(cfgEntry.backup, cfgEntry.src);
      }
    }
  }

  const installedStatePath = marker.installedStatePath || path.join(updaterDir, 'installed-state.json');
  if (marker.previousVersion) {
    writeJsonAtomicSync(installedStatePath, {
      version: marker.previousVersion,
      commit_sha: marker.previousCommitSha ?? null,
      branch: 'main',
      repo: 'icecream-rabbit/my-gpt-archive',
      updated_at: Date.now(),
      source: 'rollback',
    });
  }

  const statusPath = marker.statusPath || path.join(updaterDir, 'status.json');
  const recoveryMessage =
    `Detected an interrupted update from v${marker.previousVersion} to v${marker.targetVersion} ` +
    `(phase: ${marker.phase}). Automatically restored v${marker.previousVersion} and verified database backups in ${dataDir}.`;

  writeJsonAtomicSync(statusPath, {
    job_id: marker.jobId || null,
    state: 'rolled_back',
    progress_percent: 100,
    step_label: 'Recovered automatically from an interrupted update',
    previous_version: marker.previousVersion,
    target_version: marker.targetVersion,
    installed_version: marker.previousVersion,
    installed_commit_sha: marker.previousCommitSha ?? null,
    error: recoveryMessage,
    recovered: true,
    updated_at: Date.now(),
    completed_at: Date.now(),
  });

  if (marker.logPath) {
    appendRecoveryLog(marker.logPath, recoveryMessage);
  }

  unlinkSyncWithRetry(markerPath);

  return {
    recovered: true,
    reason: recoveryMessage,
    restoredAppEntries,
    restoredDatabases,
  };
}
