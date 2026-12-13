import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import {
  APP_MANAGED_ENTRIES,
  APP_ROOT_DIR,
  BACKUPS_DIR,
  compareSemver,
  getAppVersion,
  isUserProtectedRelativePath,
  normalizeSemverString,
  parseSemver,
  readAppVersionManifest,
  UPDATER_DATA_DIR,
  USER_DATA_ROOT_DIR,
} from './appPaths.ts';
import {
  getGitHubCredentialStatus,
  GITHUB_DEFAULT_BRANCH,
  GITHUB_DEFAULT_REPO,
  loadGitHubToken,
  sanitizeSecretFromText,
} from './credentials.ts';
import { copyFileSyncWithRetry, writeJsonAtomicSync } from './fsRetry.ts';
import { checkForGitHubUpdates, getInstalledStatePath, readInstalledState } from './githubUpdater.ts';

export type UpdateJobState =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'prepared'
  | 'stopping_server'
  | 'backing_up'
  | 'installing'
  | 'migrating'
  | 'restarting'
  | 'completed'
  | 'rolling_back'
  | 'rolled_back'
  | 'failed';

export interface UpdateStatusRecord {
  job_id: string | null;
  state: UpdateJobState;
  progress_percent: number;
  downloaded_bytes?: number;
  total_bytes?: number | null;
  step_label: string;
  previous_version: string;
  target_version: string | null;
  installed_version?: string | null;
  installed_commit_sha?: string | null;
  target_commit_sha?: string | null;
  error: string | null;
  startup_stdout?: string | null;
  startup_stderr?: string | null;
  startup_stdout_log?: string | null;
  startup_stderr_log?: string | null;
  rollback_startup_stdout?: string | null;
  rollback_startup_stderr?: string | null;
  rollback_startup_stdout_log?: string | null;
  rollback_startup_stderr_log?: string | null;
  recovered?: boolean;
  updated_at: number;
  completed_at?: number;
}

export interface PreparedUpdatePackage {
  jobId: string;
  stagingDir: string;
  zipPath: string;
  extractedDir: string;
  zipSha256: string;
  targetVersion: string;
  previousVersion: string;
  fileCount: number;
}

function getStatusPath(updaterDir = UPDATER_DATA_DIR): string {
  return path.join(updaterDir, 'status.json');
}

export function readUpdateStatus(updaterDir = UPDATER_DATA_DIR, appRoot = APP_ROOT_DIR): UpdateStatusRecord {
  const statusPath = getStatusPath(updaterDir);
  const currentVer = getAppVersion(appRoot);
  const installed = readInstalledState(updaterDir, appRoot);
  if (!fs.existsSync(statusPath)) {
    return {
      job_id: null,
      state: 'idle',
      progress_percent: 0,
      step_label: 'Ready',
      previous_version: currentVer,
      target_version: null,
      installed_version: currentVer,
      installed_commit_sha: installed.commit_sha,
      error: null,
      updated_at: Date.now(),
    };
  }
  try {
    return JSON.parse(fs.readFileSync(statusPath, 'utf8')) as UpdateStatusRecord;
  } catch {
    return {
      job_id: null,
      state: 'idle',
      progress_percent: 0,
      step_label: 'Ready',
      previous_version: currentVer,
      target_version: null,
      installed_version: currentVer,
      installed_commit_sha: installed.commit_sha,
      error: null,
      updated_at: Date.now(),
    };
  }
}

export function writeUpdateStatus(
  patch: Partial<UpdateStatusRecord>,
  updaterDir = UPDATER_DATA_DIR,
  appRoot = APP_ROOT_DIR
): UpdateStatusRecord {
  const prev = readUpdateStatus(updaterDir, appRoot);
  const next: UpdateStatusRecord = {
    ...prev,
    ...patch,
    updated_at: Date.now(),
  };
  writeJsonAtomicSync(getStatusPath(updaterDir), next);
  return next;
}

function resolveGitHubApiBaseUrl(): string {
  const custom = String(process.env.GITHUB_API_BASE_URL || '').trim();
  if (custom) {
    return new URL(custom).toString().replace(/\/+$/, '');
  }
  return 'https://api.github.com';
}

/**
 * Downloads GitHub zipballs safely across redirects without leaking Bearer tokens
 * to third-party or CDN redirect targets (such as codeload.github.com).
 */
async function fetchZipballSafeRedirects(
  initialUrl: string,
  token: string,
  signal: AbortSignal
): Promise<Response> {
  let currentUrl = new URL(initialUrl);
  const initialOrigin = currentUrl.origin;

  for (let hop = 0; hop < 6; hop++) {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'MyGPTArchive-LocalUpdater/1.0',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (currentUrl.origin === initialOrigin) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const resp = await fetch(currentUrl.toString(), {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal,
    });

    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get('location');
      if (!location) {
        return resp;
      }
      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.protocol !== 'https:' && nextUrl.protocol !== 'http:') {
        throw new Error('Refusing redirect to unsupported URL protocol.');
      }
      currentUrl = nextUrl;
      continue;
    }

    return resp;
  }

  throw new Error('Too many redirects while downloading update archive.');
}

export async function downloadAndVerifyUpdatePackage(params?: {
  appRoot?: string;
  updaterDir?: string;
  allowSameVersion?: boolean;
  targetCommitSha?: string | null;
}): Promise<PreparedUpdatePackage> {
  const appRoot = params?.appRoot || APP_ROOT_DIR;
  const updaterDir = params?.updaterDir || UPDATER_DATA_DIR;
  const currentVersion = getAppVersion(appRoot);
  const credStatus = getGitHubCredentialStatus(updaterDir);
  const { token } = loadGitHubToken(updaterDir);

  if (!token) {
    throw new Error(
      'GitHub credentials are not configured. Connect your read-only Personal Access Token first.'
    );
  }

  const jobId = `upd-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const stagingDir = path.join(updaterDir, 'staging', jobId);
  const extractedDir = path.join(stagingDir, 'extracted');
  const zipPath = path.join(stagingDir, 'update.zip');
  fs.mkdirSync(extractedDir, { recursive: true });

  writeUpdateStatus(
    {
      job_id: jobId,
      state: 'downloading',
      progress_percent: 5,
      downloaded_bytes: 0,
      total_bytes: null,
      step_label: 'Connecting to GitHub to download update package...',
      previous_version: currentVersion,
      target_version: null,
      error: null,
      recovered: false,
      completed_at: undefined,
    },
    updaterDir,
    appRoot
  );

  try {
    const repo = credStatus.repo || GITHUB_DEFAULT_REPO;
    const branch = credStatus.branch || GITHUB_DEFAULT_BRANCH;
    const baseUrl = resolveGitHubApiBaseUrl();
    const targetCommitSha = String(params?.targetCommitSha || '').trim();
    if (targetCommitSha && !/^[0-9a-f]{40}$/i.test(targetCommitSha)) {
      throw new Error('The target Git commit SHA is invalid. Update aborted before downloading.');
    }
    // Pin the archive to the exact commit verified by the update check. Using
    // zipball/main here could download a different commit if main moves mid-update.
    const downloadRef = targetCommitSha || branch;
    const downloadUrl = `${baseUrl}/repos/${repo}/zipball/${encodeURIComponent(downloadRef)}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120000);
    let resp: Response;
    try {
      resp = await fetchZipballSafeRedirects(downloadUrl, token, controller.signal);
    } finally {
      clearTimeout(timer);
    }

    if (resp.status === 401) {
      throw new Error('GitHub authentication failed while downloading the update.');
    }
    if (resp.status === 403 || resp.status === 404) {
      throw new Error(`Access denied or update archive not found on "${repo}" (${branch}).`);
    }
    if (!resp.ok || !resp.body) {
      throw new Error(`Failed to download update archive (HTTP ${resp.status}).`);
    }

    const totalBytesHeader = resp.headers.get('content-length');
    const totalBytes = totalBytesHeader ? Number(totalBytesHeader) : null;

    const writeStream = fs.createWriteStream(zipPath);
    const reader = resp.body.getReader();
    let downloadedBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          downloadedBytes += value.byteLength;
          writeStream.write(Buffer.from(value));
          const pct =
            totalBytes && totalBytes > 0
              ? Math.min(28, 5 + Math.round((downloadedBytes / totalBytes) * 23))
              : 18;
          writeUpdateStatus(
            {
              state: 'downloading',
              progress_percent: pct,
              downloaded_bytes: downloadedBytes,
              total_bytes: totalBytes,
              step_label: `Downloading update archive (${Math.round(downloadedBytes / 1024)} KB)...`,
            },
            updaterDir,
            appRoot
          );
        }
      }
      await new Promise<void>((resolve, reject) => {
        writeStream.on('finish', resolve);
        writeStream.on('error', reject);
        writeStream.end();
      });
    } catch {
      writeStream.destroy();
      throw new Error(
        `Download was interrupted before completion (${downloadedBytes} bytes received). No files were changed.`
      );
    }

    if (totalBytes && totalBytes > 0 && downloadedBytes < totalBytes) {
      throw new Error(
        `Downloaded archive is incomplete (${downloadedBytes} of ${totalBytes} bytes). Update aborted safely.`
      );
    }

    // Verify ZIP integrity & safely extract only application files
    writeUpdateStatus(
      {
        state: 'verifying',
        progress_percent: 32,
        step_label: 'Verifying archive integrity and package structure...',
      },
      updaterDir,
      appRoot
    );

    const zipBuf = fs.readFileSync(zipPath);
    if (zipBuf.byteLength < 128) {
      throw new Error('Downloaded update archive is empty or truncated.');
    }
    const zipSha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');

    let zip: JSZip;
    try {
      zip = await JSZip.loadAsync(zipBuf);
    } catch {
      throw new Error('Downloaded update package is not a valid ZIP archive. Update aborted safely.');
    }

    const entryNames = Object.keys(zip.files).filter((n) => n && !n.endsWith('/'));
    if (entryNames.length === 0) {
      throw new Error('Downloaded update archive contains no files.');
    }

    // Detect single top-level directory produced by GitHub zipballs (<owner>-<repo>-<sha>/)
    const topSegments = new Set(
      entryNames.map((n) => n.replace(/\\/g, '/').split('/')[0]).filter(Boolean)
    );
    const hasSingleRootFolder = topSegments.size === 1 && entryNames.every((n) => n.includes('/'));
    const rootPrefix = hasSingleRootFolder ? `${Array.from(topSegments)[0]}/` : '';

    let extractedCount = 0;
    const resolvedExtractedBase = path.resolve(extractedDir);

    for (const fullName of entryNames) {
      const normalized = fullName.replace(/\\/g, '/');
      const rel =
        rootPrefix && normalized.startsWith(rootPrefix)
          ? normalized.slice(rootPrefix.length)
          : normalized;
      if (!rel || rel.includes('..') || path.isAbsolute(rel)) {
        throw new Error(`Refusing unsafe path inside update archive: ${rel}`);
      }
      // Strictly never extract user-protected paths (data/, .env*, node_modules/)
      if (isUserProtectedRelativePath(rel)) {
        continue;
      }

      const targetPath = path.resolve(resolvedExtractedBase, rel);
      if (!targetPath.startsWith(resolvedExtractedBase + path.sep)) {
        throw new Error(`Path traversal detected inside update archive: ${rel}`);
      }
      const parent = path.dirname(targetPath);
      if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true });
      const content = await zip.files[fullName].async('nodebuffer');
      fs.writeFileSync(targetPath, content);
      extractedCount++;
    }

    // Verify essential application files exist in extracted package
    const hasServerTs = fs.existsSync(path.join(resolvedExtractedBase, 'server.ts'));
    const hasPackageJson = fs.existsSync(path.join(resolvedExtractedBase, 'package.json'));
    if (!hasServerTs || !hasPackageJson) {
      throw new Error(
        'Downloaded update archive is missing required application entry files (server.ts / package.json). Update aborted safely.'
      );
    }

    // Strictly validate extracted version manifest (reject missing/non-semver version.json/package.json)
    const extractedVersionJsonPath = path.join(resolvedExtractedBase, 'version.json');
    const extractedPkgPath = path.join(resolvedExtractedBase, 'package.json');
    let rawPackageVer: string | null = null;
    if (fs.existsSync(extractedVersionJsonPath)) {
      const parsed = JSON.parse(fs.readFileSync(extractedVersionJsonPath, 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string') rawPackageVer = parsed.version;
    } else if (fs.existsSync(extractedPkgPath)) {
      const parsed = JSON.parse(fs.readFileSync(extractedPkgPath, 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string') rawPackageVer = parsed.version;
    }

    if (!rawPackageVer || !parseSemver(rawPackageVer) || normalizeSemverString(rawPackageVer) === '0.0.0') {
      throw new Error('Downloaded update package does not contain a valid semantic version.');
    }

    const extractedManifest = readAppVersionManifest(resolvedExtractedBase);
    const targetVersion = normalizeSemverString(extractedManifest.version);
    const cmp = compareSemver(targetVersion, currentVersion);
    if (cmp < 0 && !params?.allowSameVersion) {
      throw new Error(
        `Downloaded archive version (v${targetVersion}) is older than the installed version (v${currentVersion}). Automatic downgrade blocked.`
      );
    }
    if (cmp === 0 && !params?.allowSameVersion) {
      throw new Error(
        `Downloaded archive version (v${targetVersion}) matches installed version without a newer commit.`
      );
    }

    writeUpdateStatus(
      {
        state: 'prepared',
        progress_percent: 38,
        target_version: targetVersion,
        step_label: `Verified v${targetVersion} (${extractedCount} application files ready).`,
      },
      updaterDir,
      appRoot
    );

    return {
      jobId,
      stagingDir,
      zipPath,
      extractedDir: resolvedExtractedBase,
      zipSha256,
      targetVersion,
      previousVersion: currentVersion,
      fileCount: extractedCount,
    };
  } catch (err) {
    const cleanMsg = sanitizeSecretFromText(err instanceof Error ? err.message : String(err));
    writeUpdateStatus(
      {
        state: 'failed',
        progress_percent: 0,
        step_label: 'Update preparation failed',
        error: cleanMsg,
        completed_at: Date.now(),
      },
      updaterDir,
      appRoot
    );
    throw new Error(cleanMsg);
  }
}

export async function startSelfUpdateInstallation(params: {
  port: number;
  onTriggerShutdown?: () => void;
  appRoot?: string;
  dataDir?: string;
  updaterDir?: string;
  allowSameVersion?: boolean;
  skipBuild?: boolean;
}): Promise<{
  job_id: string;
  target_version: string;
  previous_version: string;
  target_commit_sha: string | null;
}> {
  const appRoot = params.appRoot || APP_ROOT_DIR;
  const dataDir = params.dataDir || USER_DATA_ROOT_DIR;
  const updaterDir = params.updaterDir || UPDATER_DATA_DIR;
  const backupsDir = params.dataDir ? path.join(params.dataDir, 'backups') : BACKUPS_DIR;

  // Step 1: Check GitHub & verify latest version / commit SHA
  const check = await checkForGitHubUpdates({ appRoot, updaterDir });
  if (!check.ok) {
    throw new Error(check.error || 'Failed to check GitHub for updates.');
  }
  if (!check.update_available && !params.allowSameVersion) {
    throw new Error(`Application is already up to date (v${check.current_version}).`);
  }

  const allowSameForCommit = check.update_reason === 'new_commit';

  // Step 2 & 3: Download + verify integrity + stage extracted files
  const prepared = await downloadAndVerifyUpdatePackage({
    appRoot,
    updaterDir,
    allowSameVersion: Boolean(params.allowSameVersion || allowSameForCommit),
    targetCommitSha: check.latest_commit_sha,
  });

  // Step 4: Copy independent updater runner OUTSIDE appRoot so it never replaces itself
  const runnerDir = path.join(updaterDir, 'runner');
  fs.mkdirSync(runnerDir, { recursive: true });
  const sourceUpdaterPath = path.join(appRoot, 'scripts', 'updater.mjs');
  if (!fs.existsSync(sourceUpdaterPath)) {
    throw new Error('Independent updater script (scripts/updater.mjs) is missing.');
  }
  const isolatedRunnerPath = path.join(runnerDir, 'updater.mjs');
  copyFileSyncWithRetry(sourceUpdaterPath, isolatedRunnerPath);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupAppDir = path.join(updaterDir, 'backups', `app-v${prepared.previousVersion}-${stamp}`);
  const backupDataDir = path.join(backupsDir, `pre-update-v${prepared.previousVersion}-${stamp}`);
  const jobsDir = path.join(updaterDir, 'jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const jobPath = path.join(jobsDir, `${prepared.jobId}.json`);
  const logPath = path.join(updaterDir, 'updater.log');
  const activeMarkerPath = path.join(updaterDir, 'active-update.json');
  const installedStatePath = getInstalledStatePath(updaterDir);

  const runningWithTsx =
    process.argv.some((a) => a.includes('tsx')) ||
    process.execArgv.some((a) => a.includes('tsx'));

  writeUpdateStatus(
    {
      target_version: prepared.targetVersion,
      target_commit_sha: check.latest_commit_sha || null,
    },
    updaterDir,
    appRoot
  );

  const jobSpec = {
    jobId: prepared.jobId,
    appRoot,
    dataDir,
    updaterDir,
    extractedDir: prepared.extractedDir,
    backupAppDir,
    backupDataDir,
    statusPath: getStatusPath(updaterDir),
    activeMarkerPath,
    installedStatePath,
    logPath,
    oldPid: process.pid,
    port: params.port,
    previousVersion: prepared.previousVersion,
    targetVersion: prepared.targetVersion,
    previousCommitSha: check.current_commit_sha || null,
    targetCommitSha: check.latest_commit_sha || null,
    repo: check.repo,
    branch: check.branch,
    useTsx: runningWithTsx,
    skipBuild: Boolean(params.skipBuild),
    appManagedEntries: [...APP_MANAGED_ENTRIES],
  };

  writeJsonAtomicSync(jobPath, jobSpec);

  // Spawn independent updater detached from the current process
  const child = spawn(process.execPath, [isolatedRunnerPath, '--job', jobPath], {
    cwd: runnerDir,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: process.env,
  });
  child.unref();

  // Trigger clean shutdown of running Express + SQLite server after response flushes
  if (params.onTriggerShutdown) {
    setTimeout(() => {
      params.onTriggerShutdown?.();
    }, 350);
  }

  return {
    job_id: prepared.jobId,
    target_version: prepared.targetVersion,
    previous_version: prepared.previousVersion,
    target_commit_sha: check.latest_commit_sha || null,
  };
}
