import fs from 'node:fs';
import path from 'node:path';
import {
  APP_ROOT_DIR,
  compareSemver,
  normalizeSemverString,
  parseSemver,
  tryCompareSemver,
  UPDATER_DATA_DIR,
} from './appPaths.ts';
import {
  clearGitHubToken,
  getGitHubCredentialStatus,
  GITHUB_DEFAULT_BRANCH,
  GITHUB_DEFAULT_REPO,
  loadGitHubToken,
  sanitizeSecretFromText,
  saveGitHubToken,
  updateGitHubMetadata,
} from './credentials.ts';
import {
  getRuntimeBuildInfo,
  type BuildVerificationStatus,
} from './buildInfo.ts';
import { writeJsonAtomicSync } from './fsRetry.ts';

export type UpdateAvailabilityReason =
  | 'new_version'
  | 'new_commit'
  | 'up_to_date'
  | 'ahead_of_remote';

export type UpdateStatusCategory =
  | 'up_to_date'
  | 'update_available'
  | 'local_unverified'
  | 'github_unavailable';

export interface InstalledAppState {
  version: string;
  commit_sha: string | null;
  branch: string;
  repo: string;
  updated_at: number;
  source: 'initial_baseline' | 'github_check_baseline' | 'self_update' | 'rollback';
  source_hash?: string | null;
  build_id?: string | null;
  build_date?: string | null;
}

export interface ObservedRemoteBaseline {
  version: string;
  repo: string;
  branch: string;
  observed_commit_sha: string;
  observed_at: number;
}

export interface GitHubUpdateCheckResult {
  ok: boolean;
  repo: string;
  branch: string;
  current_version: string;
  latest_version: string | null;
  current_commit_sha: string | null;
  latest_commit_sha: string | null;
  observed_remote_commit_sha?: string | null;
  baseline_unverified?: boolean;
  status_category?: UpdateStatusCategory;
  git_branch?: string | null;
  is_dirty?: boolean;
  verification_status?: BuildVerificationStatus;
  build_id?: string;
  build_date?: string;
  update_available: boolean;
  update_reason?: UpdateAvailabilityReason;
  release_notes: string | null;
  published_at: string | null;
  checked_at: number;
  connected: boolean;
  error_code?:
    | 'no_credentials'
    | 'auth_failed'
    | 'access_denied'
    | 'offline'
    | 'rate_limited'
    | 'invalid_version'
    | 'unknown';
  error?: string;
}

function resolveGitHubApiBaseUrl(): string {
  const custom = String(process.env.GITHUB_API_BASE_URL || '').trim();
  if (custom) {
    const parsed = new URL(custom);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('Invalid GitHub API base URL protocol.');
    }
    return parsed.toString().replace(/\/+$/, '');
  }
  return 'https://api.github.com';
}

function validateRepoAndBranch(
  repoRaw?: string,
  branchRaw?: string
): { owner: string; repo: string; branch: string } {
  const repoFull = String(repoRaw || GITHUB_DEFAULT_REPO).trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoFull)) {
    throw new Error('Invalid GitHub repository format.');
  }
  const [owner, repo] = repoFull.split('/');
  // Strictly default and anchor updates to the official main branch
  const branch = String(branchRaw || GITHUB_DEFAULT_BRANCH).trim() || GITHUB_DEFAULT_BRANCH;
  if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes('..')) {
    throw new Error('Invalid GitHub branch name.');
  }
  return { owner, repo, branch };
}

function buildGitHubHeaders(token: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'MyGPTArchive-LocalUpdater/1.0',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

async function githubFetch(url: string, token: string | null, timeoutMs = 10000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method: 'GET',
      headers: buildGitHubHeaders(token),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function classifyNetworkFailure(err: unknown): {
  error_code: GitHubUpdateCheckResult['error_code'];
  error: string;
} {
  const msg = sanitizeSecretFromText(err instanceof Error ? err.message : String(err));
  const code = (err as { cause?: { code?: string } } | null)?.cause?.code;
  if (err instanceof Error && err.name === 'AbortError') {
    return {
      error_code: 'offline',
      error: 'Connection to GitHub timed out. Check your internet connection and try again.',
    };
  }
  if (
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'ECONNREFUSED' ||
    code === 'ETIMEDOUT' ||
    /fetch failed|network|ENOTFOUND|EAI_AGAIN|ECONNRESET/i.test(msg)
  ) {
    return {
      error_code: 'offline',
      error:
        'No internet connection or GitHub is currently unreachable. Your local archive continues to work normally offline.',
    };
  }
  return {
    error_code: 'unknown',
    error: `Unable to check GitHub for updates: ${msg}`,
  };
}

export function getInstalledStatePath(updaterDir = UPDATER_DATA_DIR): string {
  return path.join(updaterDir, 'installed-state.json');
}

function getObservedBaselinePath(updaterDir = UPDATER_DATA_DIR): string {
  return path.join(updaterDir, 'observed-remote-baseline.json');
}

function readObservedRemoteBaseline(updaterDir = UPDATER_DATA_DIR): ObservedRemoteBaseline | null {
  const filePath = getObservedBaselinePath(updaterDir);
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<ObservedRemoteBaseline>;
    if (
      parsed &&
      typeof parsed.version === 'string' &&
      typeof parsed.repo === 'string' &&
      typeof parsed.branch === 'string' &&
      typeof parsed.observed_commit_sha === 'string' &&
      parsed.observed_commit_sha.trim()
    ) {
      return {
        version: normalizeSemverString(parsed.version),
        repo: parsed.repo,
        branch: parsed.branch,
        observed_commit_sha: parsed.observed_commit_sha.trim(),
        observed_at: typeof parsed.observed_at === 'number' ? parsed.observed_at : Date.now(),
      };
    }
  } catch {
    // ignore corrupted file
  }
  return null;
}

function writeObservedRemoteBaseline(
  baseline: ObservedRemoteBaseline,
  updaterDir = UPDATER_DATA_DIR
): void {
  writeJsonAtomicSync(getObservedBaselinePath(updaterDir), baseline, { mode: 0o600 });
}

export function readInstalledState(
  updaterDir = UPDATER_DATA_DIR,
  appRoot = APP_ROOT_DIR
): InstalledAppState {
  const buildInfo = getRuntimeBuildInfo({ appRoot, updaterDir });
  const currentVersion = buildInfo.version;
  const statePath = getInstalledStatePath(updaterDir);
  if (fs.existsSync(statePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Partial<InstalledAppState>;
      if (parsed && typeof parsed.version === 'string' && parseSemver(parsed.version)) {
        const normalizedStateVer = normalizeSemverString(parsed.version);
        if (normalizedStateVer === currentVersion) {
          return {
            version: normalizedStateVer,
            commit_sha:
              buildInfo.git_commit_sha ||
              (typeof parsed.commit_sha === 'string' && parsed.commit_sha.trim()
                ? parsed.commit_sha.trim()
                : null),
            branch:
              buildInfo.git_branch ||
              (typeof parsed.branch === 'string' ? parsed.branch : GITHUB_DEFAULT_BRANCH),
            repo: typeof parsed.repo === 'string' ? parsed.repo : GITHUB_DEFAULT_REPO,
            updated_at: typeof parsed.updated_at === 'number' ? parsed.updated_at : Date.now(),
            source: parsed.source || 'initial_baseline',
            source_hash: parsed.source_hash ?? buildInfo.source_hash,
            build_id: parsed.build_id ?? buildInfo.build_id,
            build_date: parsed.build_date ?? buildInfo.build_date,
          };
        }
      }
    } catch {
      // fall through
    }
  }

  return {
    version: currentVersion,
    commit_sha: buildInfo.git_commit_sha,
    branch: buildInfo.git_branch || GITHUB_DEFAULT_BRANCH,
    repo: GITHUB_DEFAULT_REPO,
    updated_at: Date.now(),
    source: 'initial_baseline',
    source_hash: buildInfo.source_hash,
    build_id: buildInfo.build_id,
    build_date: buildInfo.build_date,
  };
}

export function writeInstalledState(
  state: InstalledAppState,
  updaterDir = UPDATER_DATA_DIR
): void {
  writeJsonAtomicSync(getInstalledStatePath(updaterDir), state, { mode: 0o600 });
}

function saveLastCheckRecord(record: GitHubUpdateCheckResult, updaterDir = UPDATER_DATA_DIR): void {
  const filePath = path.join(updaterDir, 'last-update-check.json');
  writeJsonAtomicSync(filePath, record);
}

export function getLastUpdateCheckRecord(updaterDir = UPDATER_DATA_DIR): GitHubUpdateCheckResult | null {
  const filePath = path.join(updaterDir, 'last-update-check.json');
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as GitHubUpdateCheckResult;
  } catch {
    return null;
  }
}

export async function connectAndVerifyGitHubToken(params: {
  token: string;
  updaterDir?: string;
}): Promise<{
  status: ReturnType<typeof getGitHubCredentialStatus>;
  permission_warning?: string;
}> {
  const updaterDir = params.updaterDir || UPDATER_DATA_DIR;
  const cleanToken = String(params.token || '').trim();
  if (!cleanToken) {
    throw new Error('Please enter a GitHub Personal Access Token.');
  }

  const { owner, repo, branch } = validateRepoAndBranch();
  const baseUrl = resolveGitHubApiBaseUrl();

  let repoResp: Response;
  try {
    repoResp = await githubFetch(`${baseUrl}/repos/${owner}/${repo}`, cleanToken);
  } catch (err) {
    const net = classifyNetworkFailure(err);
    throw new Error(net.error);
  }

  if (repoResp.status === 401) {
    throw new Error(
      'GitHub authentication failed. Please check that your Personal Access Token is valid and not expired.'
    );
  }
  if (repoResp.status === 403 || repoResp.status === 404) {
    throw new Error(
      `Access denied to private repository "${owner}/${repo}". Confirm that your fine-grained token has "Contents: Read-only" permission on "${owner}/${repo}".`
    );
  }
  if (!repoResp.ok) {
    throw new Error(`GitHub returned HTTP ${repoResp.status} while verifying repository access.`);
  }

  const repoData = (await repoResp.json()) as {
    private?: boolean;
    default_branch?: string;
    permissions?: { pull?: boolean; push?: boolean; admin?: boolean };
    owner?: { login?: string };
  };

  let username: string | undefined;
  try {
    const userResp = await githubFetch(`${baseUrl}/user`, cleanToken, 5000);
    if (userResp.ok) {
      const userData = (await userResp.json()) as { login?: string };
      if (userData.login) username = String(userData.login);
    }
  } catch {
    // Fine-grained PATs scoped only to repository contents may omit /user
  }

  let permissionWarning: string | undefined;
  let permissionNote = 'Read-only repository access verified';
  if (repoData.permissions?.push || repoData.permissions?.admin) {
    permissionNote = 'Read access verified (token also has write permission; read-only recommended)';
    permissionWarning =
      'Connected successfully, but this token appears to have write permissions. For best security, a read-only fine-grained token (Contents: Read-only) is recommended.';
  }

  const saved = saveGitHubToken({
    token: cleanToken,
    repo: `${owner}/${repo}`,
    branch,
    username,
    permission_note: permissionNote,
    updaterDir,
  });

  return { status: saved, permission_warning: permissionWarning };
}

export function disconnectGitHubCredentials(updaterDir = UPDATER_DATA_DIR) {
  return clearGitHubToken(updaterDir);
}

async function fetchRepoFileJson(
  baseUrl: string,
  owner: string,
  repo: string,
  filePath: string,
  branch: string,
  token: string | null
): Promise<{ ok: boolean; status: number; rateLimited?: boolean; json?: Record<string, unknown> }> {
  const resp = await githubFetch(
    `${baseUrl}/repos/${owner}/${repo}/contents/${encodeURIComponent(filePath)}?ref=${encodeURIComponent(branch)}`,
    token
  );
  if (!resp.ok) {
    const rateLimited =
      resp.status === 429 ||
      (resp.status === 403 && resp.headers.get('x-ratelimit-remaining') === '0');
    return { ok: false, status: resp.status, rateLimited };
  }
  const data = (await resp.json()) as { content?: string; encoding?: string };
  if (typeof data.content === 'string') {
    const decoded =
      data.encoding === 'base64'
        ? Buffer.from(data.content.replace(/\n/g, ''), 'base64').toString('utf8')
        : data.content;
    return { ok: true, status: 200, json: JSON.parse(decoded) as Record<string, unknown> };
  }
  return { ok: true, status: 200, json: data as unknown as Record<string, unknown> };
}

export async function checkForGitHubUpdates(options?: {
  appRoot?: string;
  updaterDir?: string;
}): Promise<GitHubUpdateCheckResult> {
  const appRoot = options?.appRoot || APP_ROOT_DIR;
  const updaterDir = options?.updaterDir || UPDATER_DATA_DIR;
  const buildInfo = getRuntimeBuildInfo({ appRoot, updaterDir });
  const currentVersion = buildInfo.version;
  const installedState = readInstalledState(updaterDir, appRoot);
  const credStatus = getGitHubCredentialStatus(updaterDir);
  const { owner, repo, branch } = validateRepoAndBranch(credStatus.repo, GITHUB_DEFAULT_BRANCH);
  const baseUrl = resolveGitHubApiBaseUrl();
  const { token } = loadGitHubToken(updaterDir);
  const now = Date.now();

  const buildError = (
    error_code: GitHubUpdateCheckResult['error_code'],
    error: string
  ): GitHubUpdateCheckResult => {
    const res: GitHubUpdateCheckResult = {
      ok: false,
      repo: `${owner}/${repo}`,
      branch,
      current_version: currentVersion,
      latest_version: null,
      current_commit_sha: installedState.commit_sha,
      latest_commit_sha: null,
      baseline_unverified: !installedState.commit_sha,
      status_category: 'github_unavailable',
      git_branch: buildInfo.git_branch,
      is_dirty: buildInfo.is_dirty,
      verification_status: buildInfo.verification_status,
      build_id: buildInfo.build_id,
      build_date: buildInfo.build_date,
      update_available: false,
      release_notes: null,
      published_at: null,
      checked_at: now,
      connected: Boolean(token),
      error_code,
      error: sanitizeSecretFromText(error),
    };
    saveLastCheckRecord(res, updaterDir);
    return res;
  };

  if (!token) {
    return buildError(
      'no_credentials',
      `Connect your GitHub Private Repository (${owner}/${repo}) with a read-only Personal Access Token before checking for updates.`
    );
  }

  try {
    // 1. Read version.json on main branch (fallback to package.json if version.json doesn't exist yet)
    let fileRes = await fetchRepoFileJson(baseUrl, owner, repo, 'version.json', branch, token);
    if (!fileRes.ok && fileRes.status === 404) {
      fileRes = await fetchRepoFileJson(baseUrl, owner, repo, 'package.json', branch, token);
    }

    if (fileRes.status === 401) {
      return buildError(
        'auth_failed',
        'GitHub rejected your token. Please reconnect with a valid read-only Personal Access Token.'
      );
    }
    if (fileRes.rateLimited) {
      return buildError(
        'rate_limited',
        'GitHub API rate limit reached. Please wait a few minutes before checking again.'
      );
    }
    if (fileRes.status === 403) {
      return buildError(
        'access_denied',
        `Access denied for "${owner}/${repo}". Verify that your token includes "Contents: Read-only" on "${owner}/${repo}".`
      );
    }
    if (fileRes.status === 404) {
      return buildError(
        'access_denied',
        `Could not read version metadata from "${owner}/${repo}" (${branch} branch). Verify repository access or ensure version.json / package.json exists on "${branch}".`
      );
    }
    if (!fileRes.ok || !fileRes.json) {
      return buildError('unknown', `GitHub update check failed (HTTP ${fileRes.status}).`);
    }

    const rawVer = fileRes.json.version;
    if (
      typeof rawVer !== 'string' ||
      !rawVer.trim() ||
      !parseSemver(rawVer) ||
      normalizeSemverString(rawVer) === '0.0.0'
    ) {
      return buildError(
        'invalid_version',
        `The remote repository (${branch}) defines an invalid semantic version (${String(rawVer || 'empty')}).`
      );
    }

    const latestVersion = normalizeSemverString(rawVer);
    const verCmp = tryCompareSemver(latestVersion, currentVersion);
    if (!verCmp.valid) {
      return buildError('invalid_version', verCmp.error);
    }

    let releaseNotes =
      typeof fileRes.json.notes === 'string' && fileRes.json.notes.trim()
        ? fileRes.json.notes.trim()
        : null;
    let publishedAt =
      typeof fileRes.json.release_date === 'string' && fileRes.json.release_date.trim()
        ? fileRes.json.release_date.trim()
        : null;

    // 2. Always query latest commit on main so same-version/new-commit pushes are detected reliably
    let latestCommitSha: string | null = null;
    try {
      const commitResp = await githubFetch(
        `${baseUrl}/repos/${owner}/${repo}/commits/${encodeURIComponent(branch)}`,
        token,
        6000
      );
      if (commitResp.ok) {
        const commitData = (await commitResp.json()) as {
          sha?: string;
          commit?: { message?: string; author?: { date?: string } };
        };
        if (typeof commitData.sha === 'string' && commitData.sha.trim()) {
          latestCommitSha = commitData.sha.trim();
        }
        if (!releaseNotes && commitData.commit?.message) {
          releaseNotes = commitData.commit.message.split('\n')[0].trim();
        }
        if (!publishedAt && commitData.commit?.author?.date) {
          publishedAt = commitData.commit.author.date;
        }
      }
    } catch {
      // Optional commit metadata enrichment if unavailable
    }

    // 3. Optional GitHub Release notes enrichment (strictly ignoring non-semver tags)
    try {
      const relResp = await githubFetch(`${baseUrl}/repos/${owner}/${repo}/releases/latest`, token, 5000);
      if (relResp.ok) {
        const rel = (await relResp.json()) as {
          tag_name?: string;
          body?: string;
          published_at?: string;
        };
        const relTagValid = rel.tag_name && parseSemver(rel.tag_name);
        const matchesLatest = relTagValid
          ? compareSemver(normalizeSemverString(rel.tag_name!), latestVersion) === 0
          : false;
        if (matchesLatest) {
          if (rel.body && rel.body.trim()) releaseNotes = rel.body.trim();
          if (!publishedAt && rel.published_at) publishedAt = rel.published_at;
        }
      }
    } catch {
      // Optional enrichment
    }

    const currentCommitSha = installedState.commit_sha;
    let observedRemoteCommitSha: string | null = null;
    let baselineUnverified = !currentCommitSha;
    let updateAvailable = false;
    let updateReason: UpdateAvailabilityReason = 'up_to_date';
    let statusCategory: UpdateStatusCategory = 'up_to_date';

    if (verCmp.result > 0) {
      updateAvailable = true;
      updateReason = 'new_version';
      statusCategory = 'update_available';
    } else if (verCmp.result < 0) {
      updateAvailable = false;
      updateReason = 'ahead_of_remote';
      statusCategory = 'up_to_date';
    } else if (!latestCommitSha) {
      return buildError(
        'unknown',
        `Connected to GitHub (${owner}/${repo}), but commit information for "${branch}" is currently unavailable to verify whether newer commits exist.`
      );
    } else {
      if (currentCommitSha) {
        baselineUnverified = false;
        // Compare against base commit SHA only — uncommitted local changes (`is_dirty`)
        // must NOT cause false update-available reports when the base commit matches remote main.
        if (currentCommitSha !== latestCommitSha) {
          updateAvailable = true;
          updateReason = 'new_commit';
          statusCategory = 'update_available';
        } else {
          updateAvailable = false;
          updateReason = 'up_to_date';
          statusCategory = 'up_to_date';
        }
      } else {
        // Non-Git archive without installed-state commit SHA: keep local commit_sha unknown (null)
        // instead of claiming it matches remote, and compare future checks against observed_remote_commit_sha.
        baselineUnverified = true;
        const repoKey = `${owner}/${repo}`;
        const prevObserved = readObservedRemoteBaseline(updaterDir);
        const matchesSameScope =
          prevObserved &&
          prevObserved.version === currentVersion &&
          prevObserved.repo === repoKey &&
          prevObserved.branch === branch;

        if (!matchesSameScope) {
          writeObservedRemoteBaseline(
            {
              version: currentVersion,
              repo: repoKey,
              branch,
              observed_commit_sha: latestCommitSha,
              observed_at: now,
            },
            updaterDir
          );
          observedRemoteCommitSha = latestCommitSha;
          updateAvailable = false;
          updateReason = 'up_to_date';
          statusCategory = 'local_unverified';
        } else {
          observedRemoteCommitSha = prevObserved.observed_commit_sha;
          if (prevObserved.observed_commit_sha !== latestCommitSha) {
            updateAvailable = true;
            updateReason = 'new_commit';
            statusCategory = 'update_available';
          } else {
            updateAvailable = false;
            updateReason = 'up_to_date';
            statusCategory = 'local_unverified';
          }
        }
      }
    }

    updateGitHubMetadata({ verified_at: now }, updaterDir);

    const result: GitHubUpdateCheckResult = {
      ok: true,
      repo: `${owner}/${repo}`,
      branch,
      current_version: currentVersion,
      latest_version: latestVersion,
      current_commit_sha: currentCommitSha,
      latest_commit_sha: latestCommitSha,
      observed_remote_commit_sha: observedRemoteCommitSha,
      baseline_unverified: baselineUnverified,
      status_category: statusCategory,
      git_branch: buildInfo.git_branch,
      is_dirty: buildInfo.is_dirty,
      verification_status: buildInfo.verification_status,
      build_id: buildInfo.build_id,
      build_date: buildInfo.build_date,
      update_available: updateAvailable,
      update_reason: updateReason,
      release_notes: releaseNotes,
      published_at: publishedAt,
      checked_at: now,
      connected: true,
    };
    saveLastCheckRecord(result, updaterDir);
    return result;
  } catch (err) {
    const net = classifyNetworkFailure(err);
    return buildError(net.error_code, net.error);
  }
}
