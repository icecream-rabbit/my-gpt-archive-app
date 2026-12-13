/**
 * My GPT Archive — Shared Authoritative Version & Build Metadata Resolver
 *
 * Uses built-in Node.js modules only so it can execute identically during:
 * - Vite production builds (`vite.config.ts`)
 * - Server runtime (`server/buildInfo.ts`, `/api/health`, `/api/updates/*`)
 * - Windows / Linux CLI startup and test suites
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_REPO = 'icecream-rabbit/my-gpt-archive';
const DEFAULT_CHANNEL = 'main';

const FINGERPRINT_DIRS = ['server', 'src', 'scripts', 'public'];
const FINGERPRINT_FILES = [
  'index.html',
  'package.json',
  'version.json',
  'vite.config.ts',
  'tsconfig.json',
  'metadata.json',
  'server.ts',
];

const IGNORED_PATH_SEGMENTS = new Set([
  'node_modules',
  'dist',
  'data',
  '.git',
  'backups',
  '.DS_Store',
]);

function normalizeSemver(raw) {
  const cleaned = String(raw || '').trim().replace(/^v/i, '');
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const pre = match[4] || '';
  if (pre && pre.split('.').some((p) => !p.length)) return null;
  return `${major}.${minor}.${patch}${pre ? `-${pre}` : ''}`;
}

function normalizeCommitSha(raw) {
  const s = String(raw || '').trim();
  if (/^[0-9a-f]{40}$/i.test(s)) return s.toLowerCase();
  if (/^[0-9a-f]{7,40}$/i.test(s)) return s.toLowerCase();
  return null;
}

export function readSchemaVersionFromSource(appRoot, fallback = 5) {
  try {
    const migPath = path.join(appRoot, 'server', 'migrations.ts');
    if (fs.existsSync(migPath)) {
      const content = fs.readFileSync(migPath, 'utf8');
      const m = content.match(/export\s+const\s+LATEST_SCHEMA_VERSION\s*=\s*(\d+)\s*;/);
      if (m) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n > 0) return n;
      }
    }
  } catch {
    // ignore read failure
  }
  return fallback;
}

export function readVersionManifestSafe(appRoot) {
  const versionPath = path.join(appRoot, 'version.json');
  const pkgPath = path.join(appRoot, 'package.json');

  let manifestVersion = null;
  let manifestSchema = null;
  let releaseDate = null;
  let channel = DEFAULT_CHANNEL;
  let notes = null;

  if (fs.existsSync(versionPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(versionPath, 'utf8'));
      if (parsed && typeof parsed.version === 'string') {
        manifestVersion = normalizeSemver(parsed.version);
      }
      if (typeof parsed?.schema_version === 'number' && Number.isFinite(parsed.schema_version)) {
        manifestSchema = parsed.schema_version;
      }
      if (typeof parsed?.release_date === 'string' && parsed.release_date.trim()) {
        releaseDate = parsed.release_date.trim();
      }
      if (typeof parsed?.channel === 'string' && parsed.channel.trim()) {
        channel = parsed.channel.trim();
      }
      if (typeof parsed?.notes === 'string' && parsed.notes.trim()) {
        notes = parsed.notes.trim();
      }
    } catch {
      // fall through
    }
  }

  let pkgVersion = null;
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg && typeof pkg.version === 'string' && pkg.version !== '0.0.0') {
        pkgVersion = normalizeSemver(pkg.version);
      }
    } catch {
      // ignore
    }
  }

  const version = manifestVersion || pkgVersion || '1.0.0';
  const schemaVersion = readSchemaVersionFromSource(appRoot, manifestSchema || 5);

  return {
    version,
    package_version: pkgVersion,
    version_consistent: !pkgVersion || pkgVersion === version,
    schema_version: schemaVersion,
    release_date: releaseDate,
    channel,
    notes,
  };
}

function collectFilesRecursive(rootDir, relBase, outFiles) {
  if (!fs.existsSync(rootDir)) return;
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (IGNORED_PATH_SEGMENTS.has(entry.name)) continue;
    if (entry.name.startsWith('.env') && entry.name !== '.env.example') continue;
    if (/\.sqlite(-wal|-shm)?$/i.test(entry.name)) continue;

    const abs = path.join(rootDir, entry.name);
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      collectFilesRecursive(abs, rel, outFiles);
    } else if (entry.isFile()) {
      outFiles.push({ abs, rel });
    }
  }
}

export function computeAppSourceFingerprint(appRoot) {
  const files = [];
  for (const dirName of FINGERPRINT_DIRS) {
    collectFilesRecursive(path.join(appRoot, dirName), dirName, files);
  }
  for (const fileName of FINGERPRINT_FILES) {
    const abs = path.join(appRoot, fileName);
    if (fs.existsSync(abs)) {
      try {
        if (fs.statSync(abs).isFile()) {
          files.push({ abs, rel: fileName });
        }
      } catch {
        // ignore
      }
    }
  }

  files.sort((a, b) => a.rel.localeCompare(b.rel));

  const hash = crypto.createHash('sha256');
  let maxMtimeMs = 0;

  for (const f of files) {
    try {
      const stat = fs.statSync(f.abs);
      if (stat.mtimeMs > maxMtimeMs) maxMtimeMs = stat.mtimeMs;
      const content = fs.readFileSync(f.abs);
      const fileDigest = crypto.createHash('sha256').update(content).digest('hex');
      hash.update(`${f.rel}\0${stat.size}\0${fileDigest}\n`);
    } catch {
      // ignore transient unreadable file
    }
  }

  const fullHash = hash.digest('hex');
  return {
    source_hash: fullHash,
    short_hash: fullHash.slice(0, 8),
    file_count: files.length,
    max_mtime_ms: maxMtimeMs,
  };
}

function readGitHeadFileFallback(appRoot) {
  try {
    const headPath = path.join(appRoot, '.git', 'HEAD');
    if (!fs.existsSync(headPath)) return { commit_sha: null, branch: null };
    const head = fs.readFileSync(headPath, 'utf8').trim();
    if (/^[0-9a-f]{40}$/i.test(head)) {
      return { commit_sha: head.toLowerCase(), branch: 'detached' };
    }
    if (head.startsWith('ref:')) {
      const refRel = head.slice(4).trim();
      const branch = refRel.startsWith('refs/heads/')
        ? refRel.slice('refs/heads/'.length)
        : refRel;
      const refFile = path.join(appRoot, '.git', refRel);
      if (fs.existsSync(refFile)) {
        const sha = fs.readFileSync(refFile, 'utf8').trim();
        if (/^[0-9a-f]{40}$/i.test(sha)) {
          return { commit_sha: sha.toLowerCase(), branch };
        }
      }
      const packedRefsPath = path.join(appRoot, '.git', 'packed-refs');
      if (fs.existsSync(packedRefsPath)) {
        const lines = fs.readFileSync(packedRefsPath, 'utf8').split(/\r?\n/);
        for (const line of lines) {
          if (!line || line.startsWith('#') || line.startsWith('^')) continue;
          const [sha, ref] = line.split(/\s+/);
          if (ref === refRel && /^[0-9a-f]{40}$/i.test(sha)) {
            return { commit_sha: sha.toLowerCase(), branch };
          }
        }
      }
      return { commit_sha: null, branch };
    }
  } catch {
    // ignore
  }
  return { commit_sha: null, branch: null };
}

function runGitCmd(appRoot, args) {
  return execFileSync('git', args, {
    cwd: appRoot,
    encoding: 'utf8',
    timeout: 2500,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export function readGitRepositoryInfo(appRoot) {
  const gitEntry = path.join(appRoot, '.git');
  if (!fs.existsSync(gitEntry)) {
    return {
      has_git: false,
      branch: null,
      commit_sha: null,
      is_dirty: false,
      dirty_files_count: 0,
    };
  }

  const headFallback = readGitHeadFileFallback(appRoot);
  let commitSha = headFallback.commit_sha;
  let branch = headFallback.branch;
  let isDirty = false;
  let dirtyFilesCount = 0;

  try {
    const revSha = runGitCmd(appRoot, ['rev-parse', 'HEAD']);
    if (/^[0-9a-f]{40}$/i.test(revSha)) {
      commitSha = revSha.toLowerCase();
    }
  } catch {
    // Keep HEAD file fallback if git CLI unavailable or synthetic .git
  }

  try {
    const revBranch = runGitCmd(appRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (revBranch === 'HEAD') {
      try {
        branch = runGitCmd(appRoot, ['symbolic-ref', '--short', 'HEAD']) || 'detached';
      } catch {
        branch = 'detached';
      }
    } else if (revBranch) {
      branch = revBranch;
    }
  } catch {
    // Keep HEAD file fallback
  }

  try {
    const porcelain = runGitCmd(appRoot, ['status', '--porcelain', '--untracked-files=normal']);
    if (porcelain) {
      const lines = porcelain
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter(Boolean);
      dirtyFilesCount = lines.length;
      isDirty = dirtyFilesCount > 0;
    }
  } catch {
    // Keep false if git CLI unavailable or synthetic .git
  }

  return {
    has_git: true,
    branch,
    commit_sha: commitSha,
    is_dirty: isDirty,
    dirty_files_count: dirtyFilesCount,
  };
}

export function readDistBuildInfo(appRoot) {
  const distMetaPath = path.join(appRoot, 'dist', 'build-info.json');
  if (!fs.existsSync(distMetaPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(distMetaPath, 'utf8'));
    if (parsed && typeof parsed.version === 'string') {
      return parsed;
    }
  } catch {
    // ignore malformed build-info.json
  }
  return null;
}

function findInstalledStateCandidate(appRoot, updaterDir, env = process.env) {
  const candidates = [];
  if (updaterDir) {
    candidates.push(path.join(updaterDir, 'installed-state.json'));
  } else {
    const envOverride = String(env.MY_GPT_ARCHIVE_DATA_DIR || '').trim();
    if (envOverride) {
      candidates.push(path.join(path.resolve(appRoot, envOverride), 'updater', 'installed-state.json'));
    } else {
      if (process.platform === 'win32') {
        const localBase =
          String(env.LOCALAPPDATA || '').trim() ||
          (env.USERPROFILE ? path.join(env.USERPROFILE, 'AppData', 'Local') : '') ||
          path.join(os.homedir(), 'AppData', 'Local');
        if (localBase) {
          candidates.push(path.join(localBase, 'MyGPTArchive', 'updater', 'installed-state.json'));
        }
      }
      candidates.push(path.join(appRoot, 'data', 'updater', 'installed-state.json'));
    }
  }

  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed.version === 'string') {
        return parsed;
      }
    } catch {
      // ignore corrupted file
    }
  }
  return null;
}

export function resolveCurrentBuildMetadata(options = {}) {
  const appRoot = path.resolve(options.appRoot || process.cwd());
  const env = options.env || process.env;
  const manifest = readVersionManifestSafe(appRoot);
  const fingerprint = computeAppSourceFingerprint(appRoot);
  const gitInfo = readGitRepositoryInfo(appRoot);
  const distInfo = readDistBuildInfo(appRoot);

  const rawInstalled = findInstalledStateCandidate(appRoot, options.updaterDir, env);
  const installedVersion = rawInstalled?.version ? normalizeSemver(rawInstalled.version) : null;
  const matchingInstalled =
    rawInstalled && installedVersion === manifest.version ? rawInstalled : null;

  const envCommitSha = normalizeCommitSha(env.MY_GPT_ARCHIVE_BUILD_COMMIT_SHA);
  const envBranch = String(env.MY_GPT_ARCHIVE_BUILD_BRANCH || '').trim() || null;

  let commitSha = null;
  let buildSource = 'source_snapshot';

  if (gitInfo.has_git && gitInfo.commit_sha) {
    commitSha = gitInfo.commit_sha;
    buildSource = 'git';
  } else if (envCommitSha) {
    commitSha = envCommitSha;
    buildSource = 'self_update';
  } else if (matchingInstalled && normalizeCommitSha(matchingInstalled.commit_sha)) {
    commitSha = normalizeCommitSha(matchingInstalled.commit_sha);
    buildSource = matchingInstalled.source === 'self_update' ? 'self_update' : 'source_snapshot';
  } else if (
    distInfo &&
    normalizeSemver(distInfo.version) === manifest.version &&
    normalizeCommitSha(distInfo.git_commit_sha)
  ) {
    commitSha = normalizeCommitSha(distInfo.git_commit_sha);
    buildSource = distInfo.build_source || 'vite_build';
  } else if (distInfo && normalizeSemver(distInfo.version) === manifest.version) {
    buildSource = distInfo.build_source || 'vite_build';
  }

  const branch =
    gitInfo.branch ||
    envBranch ||
    (typeof matchingInstalled?.branch === 'string' && matchingInstalled.branch.trim()
      ? matchingInstalled.branch.trim()
      : null) ||
    (typeof distInfo?.git_branch === 'string' && distInfo.git_branch.trim()
      ? distInfo.git_branch.trim()
      : null) ||
    manifest.channel ||
    DEFAULT_CHANNEL;

  const distHasMatchingVersion = Boolean(
    distInfo && normalizeSemver(distInfo.version) === manifest.version
  );
  const distStale = Boolean(
    distInfo &&
      (!distHasMatchingVersion ||
        (distInfo.source_hash && distInfo.source_hash !== fingerprint.source_hash))
  );
  const installHashMismatch = Boolean(
    !gitInfo.has_git &&
      matchingInstalled?.source_hash &&
      matchingInstalled.source_hash !== fingerprint.source_hash
  );
  const isDirty = gitInfo.has_git ? Boolean(gitInfo.is_dirty) : installHashMismatch;

  let verificationStatus = 'unverified';
  if (commitSha) {
    verificationStatus = isDirty ? 'modified_local' : 'verified';
  }

  const shortCommit = commitSha ? commitSha.slice(0, 7) : null;
  const buildId = shortCommit
    ? `b-${shortCommit}-${fingerprint.short_hash}${isDirty ? '-dirty' : ''}`
    : `b-src-${fingerprint.short_hash}`;

  let buildDate;
  if (options.forceBuildDate) {
    buildDate = options.forceBuildDate;
  } else if (
    distInfo &&
    distHasMatchingVersion &&
    distInfo.source_hash === fingerprint.source_hash &&
    typeof distInfo.build_date === 'string' &&
    distInfo.build_date
  ) {
    buildDate = distInfo.build_date;
  } else if (
    matchingInstalled &&
    matchingInstalled.source_hash === fingerprint.source_hash &&
    typeof matchingInstalled.build_date === 'string' &&
    matchingInstalled.build_date
  ) {
    buildDate = matchingInstalled.build_date;
  } else if (fingerprint.max_mtime_ms > 0) {
    buildDate = new Date(fingerprint.max_mtime_ms).toISOString();
  } else if (manifest.release_date) {
    buildDate = `${manifest.release_date}T00:00:00.000Z`;
  } else {
    buildDate = new Date(0).toISOString();
  }

  return {
    version: manifest.version,
    package_version: manifest.package_version,
    version_consistent: manifest.version_consistent,
    schema_version: manifest.schema_version,
    channel: manifest.channel,
    release_date: manifest.release_date,
    repo:
      typeof matchingInstalled?.repo === 'string' && matchingInstalled.repo.trim()
        ? matchingInstalled.repo.trim()
        : DEFAULT_REPO,
    git_branch: branch,
    git_commit_sha: commitSha,
    git_commit_short: shortCommit,
    has_git: gitInfo.has_git,
    is_dirty: isDirty,
    dirty_files_count: gitInfo.dirty_files_count,
    dist_stale: distStale,
    verification_status: verificationStatus,
    source_hash: fingerprint.source_hash,
    build_id: buildId,
    build_date: buildDate,
    build_source: buildSource,
  };
}

export function createViteBuildMetadata(options = {}) {
  const buildDate = new Date().toISOString();
  const resolved = resolveCurrentBuildMetadata({
    ...options,
    forceBuildDate: buildDate,
  });
  return {
    ...resolved,
    dist_stale: false,
    build_source:
      resolved.build_source === 'source_snapshot' ? 'vite_build' : resolved.build_source,
  };
}

export function writeDistBuildInfo(outDir, buildMeta) {
  if (!outDir || !buildMeta) return;
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }
  const target = path.join(outDir, 'build-info.json');
  fs.writeFileSync(target, JSON.stringify(buildMeta, null, 2), 'utf8');
}
