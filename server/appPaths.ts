import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Anchored deterministically to the repository/application installation directory,
 * never to process.cwd().
 */
export const APP_ROOT_DIR = path.resolve(__dirname, '..');

// Load .env from APP_ROOT_DIR immediately before any data directory resolution runs
// (prevents ESM import-hoisting from evaluating USER_DATA_ROOT_DIR prior to dotenv).
if (process.env.MY_GPT_ARCHIVE_DATA_DIR === '') {
  delete process.env.MY_GPT_ARCHIVE_DATA_DIR;
}
const APP_ENV_PATH = path.join(APP_ROOT_DIR, '.env');
if (fs.existsSync(APP_ENV_PATH)) {
  dotenv.config({ path: APP_ENV_PATH, quiet: true });
}

export interface AppVersionManifest {
  version: string;
  schema_version: number;
  release_date?: string;
  channel?: string;
  notes?: string;
}

export type DataDirSource =
  | 'env_override'
  | 'existing_detected'
  | 'windows_local_default'
  | 'app_root_default';

export type RuntimeEnvironmentMode = 'windows_local' | 'dev_local';

export interface DataDirectoryResolution {
  dataRootDir: string;
  source: DataDirSource;
  environment: RuntimeEnvironmentMode;
  explicitOverride: string | null;
  candidatesChecked: string[];
  existingDetected: string[];
}

export function hasExistingArchiveData(candidateDir: string): boolean {
  if (!candidateDir || !fs.existsSync(candidateDir)) return false;

  if (fs.existsSync(path.join(candidateDir, 'archive.sqlite'))) {
    return true;
  }

  const profilesDir = path.join(candidateDir, 'profiles');
  if (fs.existsSync(profilesDir)) {
    try {
      for (const entry of fs.readdirSync(profilesDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (fs.existsSync(path.join(profilesDir, entry.name, 'archive.sqlite'))) {
          return true;
        }
      }
    } catch {
      // ignore unreadable subdirectories
    }
  }

  if (
    fs.existsSync(path.join(candidateDir, 'application-settings.json')) &&
    (fs.existsSync(profilesDir) || fs.existsSync(path.join(candidateDir, 'backups')))
  ) {
    return true;
  }

  return false;
}

function getWindowsLocalAppDataBase(env: NodeJS.ProcessEnv, homeDir: string): string | null {
  const localAppData = String(env.LOCALAPPDATA || '').trim();
  if (localAppData) {
    return path.win32.isAbsolute(localAppData) ? localAppData : path.resolve(localAppData);
  }
  const userProfile = String(env.USERPROFILE || '').trim();
  if (userProfile) {
    return path.join(userProfile, 'AppData', 'Local');
  }
  if (homeDir) {
    return path.join(homeDir, 'AppData', 'Local');
  }
  return null;
}

function dedupePaths(paths: string[], platform: NodeJS.Platform): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    const resolved = path.resolve(raw);
    const key = platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(resolved);
    }
  }
  return out;
}

export function resolveDataDirectoryStrategy(options?: {
  appRootDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
}): DataDirectoryResolution {
  const appRootDir = path.resolve(options?.appRootDir || APP_ROOT_DIR);
  const platform = options?.platform || process.platform;
  const env = options?.env || process.env;
  const homedir = options?.homedir ?? os.homedir();
  const environment: RuntimeEnvironmentMode = platform === 'win32' ? 'windows_local' : 'dev_local';

  const override = String(env.MY_GPT_ARCHIVE_DATA_DIR || '').trim();
  if (override) {
    const resolvedOverride = path.resolve(appRootDir, override);
    const existingDetected = hasExistingArchiveData(resolvedOverride) ? [resolvedOverride] : [];
    return {
      dataRootDir: resolvedOverride,
      source: 'env_override',
      environment,
      explicitOverride: override,
      candidatesChecked: [resolvedOverride],
      existingDetected,
    };
  }

  const appRootDataDir = path.join(appRootDir, 'data');
  const rawCandidates: string[] = [];

  let windowsDefaultDir: string | null = null;
  if (platform === 'win32') {
    const localBase = getWindowsLocalAppDataBase(env, homedir);
    if (localBase) {
      windowsDefaultDir = path.join(localBase, 'MyGPTArchive');
      rawCandidates.push(windowsDefaultDir);
    }
  }
  rawCandidates.push(appRootDataDir);

  const candidatesChecked = dedupePaths(rawCandidates, platform);
  const existingDetected = candidatesChecked.filter((dir) => hasExistingArchiveData(dir));

  if (existingDetected.length > 1) {
    throw new Error(
      [
        'Data Directory Conflict: Multiple existing My GPT Archive data directories were detected:',
        ...existingDetected.map((dir) => `  - ${dir}`),
        'Refusing to silently select one or create another database to avoid hiding conversations.',
        'Set MY_GPT_ARCHIVE_DATA_DIR in your .env file to the exact archive directory you want to use.',
      ].join('\n')
    );
  }

  if (existingDetected.length === 1) {
    return {
      dataRootDir: existingDetected[0],
      source: 'existing_detected',
      environment,
      explicitOverride: null,
      candidatesChecked,
      existingDetected,
    };
  }

  if (platform === 'win32' && windowsDefaultDir) {
    const resolvedWinDefault = path.resolve(windowsDefaultDir);
    return {
      dataRootDir: resolvedWinDefault,
      source: 'windows_local_default',
      environment,
      explicitOverride: null,
      candidatesChecked,
      existingDetected: [],
    };
  }

  const resolvedAppDefault = path.resolve(appRootDataDir);
  return {
    dataRootDir: resolvedAppDefault,
    source: 'app_root_default',
    environment,
    explicitOverride: null,
    candidatesChecked,
    existingDetected: [],
  };
}

export function resolveUserDataRootDir(options?: {
  appRootDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
}): string {
  return resolveDataDirectoryStrategy(options).dataRootDir;
}

export const DATA_DIR_RESOLUTION = resolveDataDirectoryStrategy();
export const USER_DATA_ROOT_DIR = DATA_DIR_RESOLUTION.dataRootDir;
export const UPDATER_DATA_DIR = path.join(USER_DATA_ROOT_DIR, 'updater');
export const BACKUPS_DIR = path.join(USER_DATA_ROOT_DIR, 'backups');
export const VERSION_MANIFEST_PATH = path.join(APP_ROOT_DIR, 'version.json');

/**
 * Explicit allowlist of application-managed entries inside APP_ROOT_DIR.
 * The self-updater ONLY replaces these entries and NEVER deletes or overwrites
 * user data directories, databases, attachments, local configs, or backups.
 */
export const APP_MANAGED_ENTRIES = [
  'server',
  'src',
  'scripts',
  'public',
  'dist',
  'tests',
  'index.html',
  'package.json',
  'package-lock.json',
  'bun.lock',
  'tsconfig.json',
  'vite.config.ts',
  'version.json',
  'metadata.json',
  'README.md',
  'start-my-gpt-archive.bat',
  'create-desktop-shortcut.ps1',
  '.env.example',
  '.gitignore',
  'server.ts',
] as const;

/**
 * Entries that belong strictly to the user and must NEVER be modified,
 * replaced, or deleted by an application update package.
 */
export const USER_PROTECTED_PREFIXES = [
  'data',
  '.env',
  '.env.local',
  '.env.production',
  '.env.development',
  'node_modules',
] as const;

export function isUserProtectedRelativePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return true;
  const topSegment = normalized.split('/')[0];
  if (USER_PROTECTED_PREFIXES.includes(topSegment as (typeof USER_PROTECTED_PREFIXES)[number])) {
    return true;
  }
  if (topSegment.startsWith('.env') && topSegment !== '.env.example') {
    return true;
  }
  return false;
}

export function readAppVersionManifest(appRoot = APP_ROOT_DIR): AppVersionManifest {
  const versionPath = path.join(appRoot, 'version.json');
  if (fs.existsSync(versionPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(versionPath, 'utf8')) as Partial<AppVersionManifest>;
      if (parsed && typeof parsed.version === 'string' && parseSemver(parsed.version)) {
        return {
          version: normalizeSemverString(parsed.version),
          schema_version:
            typeof parsed.schema_version === 'number' && Number.isFinite(parsed.schema_version)
              ? parsed.schema_version
              : 2,
          release_date: typeof parsed.release_date === 'string' ? parsed.release_date : undefined,
          channel: typeof parsed.channel === 'string' ? parsed.channel : 'main',
          notes: typeof parsed.notes === 'string' ? parsed.notes : undefined,
        };
      }
    } catch {
      // fall through to package.json
    }
  }

  const pkgPath = path.join(appRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
      if (pkg?.version && pkg.version !== '0.0.0' && parseSemver(pkg.version)) {
        return {
          version: normalizeSemverString(pkg.version),
          schema_version: 2,
          channel: 'main',
        };
      }
    } catch {
      // ignore
    }
  }

  return {
    version: '1.0.0',
    schema_version: 2,
    channel: 'main',
  };
}

export function getAppVersion(appRoot = APP_ROOT_DIR): string {
  return readAppVersionManifest(appRoot).version;
}

export function isValidSemver(raw: string): boolean {
  return parseSemver(raw) !== null;
}

export function normalizeSemverString(raw: string): string {
  const parsed = parseSemver(raw);
  if (!parsed) {
    throw new Error(`Invalid semantic version string: "${raw}"`);
  }
  return `${parsed.major}.${parsed.minor}.${parsed.patch}${parsed.prerelease ? `-${parsed.prerelease}` : ''}`;
}

export function parseSemver(raw: string): {
  major: number;
  minor: number;
  patch: number;
  prerelease: string;
} | null {
  const cleaned = String(raw || '').trim().replace(/^v/i, '');
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4] || '';
  if (prerelease) {
    const parts = prerelease.split('.');
    if (parts.some((p) => !p.length)) return null;
  }
  return { major, minor, patch, prerelease };
}

function comparePrerelease(a: string, b: string): number {
  const aParts = a.split('.');
  const bParts = b.split('.');
  const maxLen = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < maxLen; i++) {
    const pa = aParts[i];
    const pb = bParts[i];
    if (pa === undefined) return -1;
    if (pb === undefined) return 1;
    const aNum = /^\d+$/.test(pa);
    const bNum = /^\d+$/.test(pb);
    if (aNum && bNum) {
      const diff = Number(pa) - Number(pb);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (pa !== pb) {
      return pa < pb ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Strictly validates and compares two semantic versions.
 * Throws if either string is not valid SemVer (never falls back to alphabetical comparison).
 * Returns > 0 if a > b, < 0 if a < b, 0 if equal.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    throw new Error(`Invalid semantic version comparison: "${a}" vs "${b}"`);
  }
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  if (!pa.prerelease && !pb.prerelease) return 0;
  return comparePrerelease(pa.prerelease, pb.prerelease);
}

export function tryCompareSemver(
  a: string,
  b: string
): { valid: true; result: number } | { valid: false; error: string } {
  try {
    return { valid: true, result: compareSemver(a, b) };
  } catch (err) {
    return { valid: false, error: err instanceof Error ? err.message : 'Invalid semantic version.' };
  }
}
