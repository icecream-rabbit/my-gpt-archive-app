import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { UPDATER_DATA_DIR } from './appPaths.ts';

export const GITHUB_REPO_OWNER = 'icecream-rabbit';
export const GITHUB_REPO_NAME = 'my-gpt-archive';
export const GITHUB_DEFAULT_REPO = `${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}`;
export const GITHUB_DEFAULT_BRANCH = 'main';

const KEYCHAIN_SERVICE = 'MyGPTArchive.GitHubUpdater';
const KEYCHAIN_ACCOUNT = 'github_read_token';

export interface GitHubCredentialMetadata {
  repo: string;
  branch: string;
  username?: string;
  permission_note?: string;
  verified_at?: number;
  storage_backend?: string;
}

export interface GitHubCredentialStatus {
  connected: boolean;
  source: 'env' | 'os_credential_store' | 'encrypted_local_store' | 'none';
  storage_backend: string;
  repo: string;
  branch: string;
  username: string | null;
  permission_note: string | null;
  verified_at: number | null;
}

function getUpdaterPaths(updaterDir = UPDATER_DATA_DIR) {
  return {
    dir: updaterDir,
    metaPath: path.join(updaterDir, 'github-connection.json'),
    dpapiPath: path.join(updaterDir, 'github-token.dpapi'),
    encPath: path.join(updaterDir, 'github-token.enc.json'),
    keyPath: path.join(updaterDir, '.cred.key'),
  };
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

export function sanitizeSecretFromText(text: string, extraSecrets: string[] = []): string {
  let out = String(text || '')
    .replace(/github_pat_[A-Za-z0-9_]+/g, '[redacted-token]')
    .replace(/gh[pousr]_[A-Za-z0-9_]+/g, '[redacted-token]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted-api-key]')
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted-token]');
  for (const secret of extraSecrets) {
    const clean = String(secret || '').trim();
    if (clean.length >= 4) {
      out = out.split(clean).join('[redacted-secret]');
    }
  }
  return out;
}

function readMetadata(updaterDir = UPDATER_DATA_DIR): GitHubCredentialMetadata {
  const { metaPath } = getUpdaterPaths(updaterDir);
  if (!fs.existsSync(metaPath)) {
    return { repo: GITHUB_DEFAULT_REPO, branch: GITHUB_DEFAULT_BRANCH };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Partial<GitHubCredentialMetadata>;
    return {
      repo:
        typeof parsed.repo === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(parsed.repo)
          ? parsed.repo
          : GITHUB_DEFAULT_REPO,
      branch:
        typeof parsed.branch === 'string' &&
        /^[A-Za-z0-9._/-]+$/.test(parsed.branch) &&
        !parsed.branch.includes('..')
          ? parsed.branch
          : GITHUB_DEFAULT_BRANCH,
      username: typeof parsed.username === 'string' ? parsed.username : undefined,
      permission_note: typeof parsed.permission_note === 'string' ? parsed.permission_note : undefined,
      verified_at: typeof parsed.verified_at === 'number' ? parsed.verified_at : undefined,
      storage_backend: typeof parsed.storage_backend === 'string' ? parsed.storage_backend : undefined,
    };
  } catch {
    return { repo: GITHUB_DEFAULT_REPO, branch: GITHUB_DEFAULT_BRANCH };
  }
}

function writeMetadata(meta: GitHubCredentialMetadata, updaterDir = UPDATER_DATA_DIR): void {
  const paths = getUpdaterPaths(updaterDir);
  ensureDir(paths.dir);
  const tmp = `${paths.metaPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, paths.metaPath);
}

// --- OS Credential Store Helpers (no shell interpolation, strictly execFileSync) ---

function trySaveOsCredential(token: string, updaterDir = UPDATER_DATA_DIR): string | null {
  try {
    if (process.platform === 'win32') {
      const paths = getUpdaterPaths(updaterDir);
      ensureDir(paths.dir);
      const b64 = Buffer.from(token, 'utf8').toString('base64');
      // Uses Windows DPAPI CurrentUser scope via stdin without writing plaintext secrets in args
      const psScript = [
        'Add-Type -AssemblyName System.Security',
        '$in = [Console]::In.ReadToEnd().Trim()',
        '$bytes = [Convert]::FromBase64String($in)',
        '$prot = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
        '[Convert]::ToBase64String($prot)',
      ].join('; ');
      const protectedB64 = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { input: b64, encoding: 'utf8', timeout: 5000 }
      ).trim();
      if (protectedB64) {
        fs.writeFileSync(paths.dpapiPath, protectedB64, { encoding: 'utf8', mode: 0o600 });
        return 'Windows Credential Protection (DPAPI CurrentUser)';
      }
    } else if (process.platform === 'darwin') {
      execFileSync(
        'security',
        ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w', token],
        { stdio: 'ignore', timeout: 4000 }
      );
      return 'macOS Keychain';
    } else if (process.platform === 'linux') {
      execFileSync(
        'secret-tool',
        ['store', '--label=My GPT Archive GitHub Token', 'service', KEYCHAIN_SERVICE, 'account', KEYCHAIN_ACCOUNT],
        { input: token, stdio: ['pipe', 'ignore', 'ignore'], timeout: 3000 }
      );
      return 'Linux Secret Service (libsecret)';
    }
  } catch {
    // Fall back gracefully to AES-256-GCM local encrypted store when desktop keychain daemon is unavailable
  }
  return null;
}

function tryLoadOsCredential(updaterDir = UPDATER_DATA_DIR): { token: string; backend: string } | null {
  try {
    if (process.platform === 'win32') {
      const paths = getUpdaterPaths(updaterDir);
      if (!fs.existsSync(paths.dpapiPath)) return null;
      const protectedB64 = fs.readFileSync(paths.dpapiPath, 'utf8').trim();
      if (!protectedB64) return null;
      const psScript = [
        'Add-Type -AssemblyName System.Security',
        '$in = [Console]::In.ReadToEnd().Trim()',
        '$prot = [Convert]::FromBase64String($in)',
        '$bytes = [Security.Cryptography.ProtectedData]::Unprotect($prot, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
        '[Convert]::ToBase64String($bytes)',
      ].join('; ');
      const rawB64 = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { input: protectedB64, encoding: 'utf8', timeout: 5000 }
      ).trim();
      const token = Buffer.from(rawB64, 'base64').toString('utf8').trim();
      return token ? { token, backend: 'Windows Credential Protection (DPAPI CurrentUser)' } : null;
    } else if (process.platform === 'darwin') {
      const token = execFileSync(
        'security',
        ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w'],
        { encoding: 'utf8', timeout: 4000 }
      ).trim();
      return token ? { token, backend: 'macOS Keychain' } : null;
    } else if (process.platform === 'linux') {
      const token = execFileSync(
        'secret-tool',
        ['lookup', 'service', KEYCHAIN_SERVICE, 'account', KEYCHAIN_ACCOUNT],
        { encoding: 'utf8', timeout: 3000 }
      ).trim();
      return token ? { token, backend: 'Linux Secret Service (libsecret)' } : null;
    }
  } catch {
    // ignore and check encrypted local store
  }
  return null;
}

function tryClearOsCredential(updaterDir = UPDATER_DATA_DIR): void {
  try {
    const paths = getUpdaterPaths(updaterDir);
    if (fs.existsSync(paths.dpapiPath)) fs.unlinkSync(paths.dpapiPath);
  } catch {
    // ignore
  }
  try {
    if (process.platform === 'darwin') {
      execFileSync('security', ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT], {
        stdio: 'ignore',
        timeout: 4000,
      });
    } else if (process.platform === 'linux') {
      execFileSync('secret-tool', ['clear', 'service', KEYCHAIN_SERVICE, 'account', KEYCHAIN_ACCOUNT], {
        stdio: 'ignore',
        timeout: 3000,
      });
    }
  } catch {
    // ignore
  }
}

// --- AES-256-GCM Encrypted Local Store (fallback when OS keychain daemon is absent) ---

function getOrCreateLocalMasterKey(keyPath: string): Buffer {
  if (fs.existsSync(keyPath)) {
    const raw = fs.readFileSync(keyPath, 'utf8').trim();
    const buf = Buffer.from(raw, 'hex');
    if (buf.length === 32) return buf;
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyPath, key.toString('hex'), { encoding: 'utf8', mode: 0o600 });
  return key;
}

function saveEncryptedLocalToken(token: string, updaterDir = UPDATER_DATA_DIR): string {
  const paths = getUpdaterPaths(updaterDir);
  ensureDir(paths.dir);
  const key = getOrCreateLocalMasterKey(paths.keyPath);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = {
    alg: 'aes-256-gcm',
    iv: iv.toString('hex'),
    tag: tag.toString('hex'),
    data: ciphertext.toString('hex'),
    updated_at: Date.now(),
  };
  const tmp = `${paths.encPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, paths.encPath);
  return 'Encrypted Local Credential Store (AES-256-GCM)';
}

function loadEncryptedLocalToken(updaterDir = UPDATER_DATA_DIR): string | null {
  const paths = getUpdaterPaths(updaterDir);
  if (!fs.existsSync(paths.encPath) || !fs.existsSync(paths.keyPath)) return null;
  try {
    const key = Buffer.from(fs.readFileSync(paths.keyPath, 'utf8').trim(), 'hex');
    if (key.length !== 32) return null;
    const payload = JSON.parse(fs.readFileSync(paths.encPath, 'utf8')) as {
      iv: string;
      tag: string;
      data: string;
    };
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'hex'));
    decipher.setAuthTag(Buffer.from(payload.tag, 'hex'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(payload.data, 'hex')),
      decipher.final(),
    ]).toString('utf8');
    return plain.trim() || null;
  } catch {
    return null;
  }
}

// --- Public Credential API ---

export function saveGitHubToken(params: {
  token: string;
  repo?: string;
  branch?: string;
  username?: string;
  permission_note?: string;
  updaterDir?: string;
}): GitHubCredentialStatus {
  const updaterDir = params.updaterDir || UPDATER_DATA_DIR;
  const cleanToken = String(params.token || '').trim();
  if (!cleanToken || cleanToken.length < 10) {
    throw new Error('Please enter a valid GitHub Personal Access Token.');
  }

  // Clear previous stored tokens cleanly before saving replacement
  tryClearOsCredential(updaterDir);
  const paths = getUpdaterPaths(updaterDir);
  if (fs.existsSync(paths.encPath)) {
    fs.unlinkSync(paths.encPath);
  }

  const osBackend = trySaveOsCredential(cleanToken, updaterDir);
  const backend = osBackend || saveEncryptedLocalToken(cleanToken, updaterDir);

  const prev = readMetadata(updaterDir);
  writeMetadata(
    {
      repo: params.repo || prev.repo || GITHUB_DEFAULT_REPO,
      branch: params.branch || prev.branch || GITHUB_DEFAULT_BRANCH,
      username: params.username,
      permission_note: params.permission_note,
      verified_at: Date.now(),
      storage_backend: backend,
    },
    updaterDir
  );

  return getGitHubCredentialStatus(updaterDir);
}

export function loadGitHubToken(updaterDir = UPDATER_DATA_DIR): {
  token: string | null;
  source: GitHubCredentialStatus['source'];
  storage_backend: string;
} {
  const envToken = String(process.env.GITHUB_UPDATE_TOKEN || '').trim();
  if (envToken) {
    return {
      token: envToken,
      source: 'env',
      storage_backend: 'Environment variable (GITHUB_UPDATE_TOKEN)',
    };
  }

  const osCred = tryLoadOsCredential(updaterDir);
  if (osCred) {
    return {
      token: osCred.token,
      source: 'os_credential_store',
      storage_backend: osCred.backend,
    };
  }

  const localToken = loadEncryptedLocalToken(updaterDir);
  if (localToken) {
    return {
      token: localToken,
      source: 'encrypted_local_store',
      storage_backend: 'Encrypted Local Credential Store (AES-256-GCM)',
    };
  }

  return {
    token: null,
    source: 'none',
    storage_backend: 'Not connected',
  };
}

export function clearGitHubToken(updaterDir = UPDATER_DATA_DIR): GitHubCredentialStatus {
  tryClearOsCredential(updaterDir);
  const paths = getUpdaterPaths(updaterDir);
  for (const p of [paths.encPath, paths.dpapiPath]) {
    if (fs.existsSync(p)) {
      try {
        fs.unlinkSync(p);
      } catch {
        // ignore
      }
    }
  }
  const prev = readMetadata(updaterDir);
  writeMetadata(
    {
      repo: prev.repo || GITHUB_DEFAULT_REPO,
      branch: prev.branch || GITHUB_DEFAULT_BRANCH,
    },
    updaterDir
  );
  return getGitHubCredentialStatus(updaterDir);
}

export function getGitHubCredentialStatus(updaterDir = UPDATER_DATA_DIR): GitHubCredentialStatus {
  const meta = readMetadata(updaterDir);
  const loaded = loadGitHubToken(updaterDir);
  return {
    connected: Boolean(loaded.token),
    source: loaded.source,
    storage_backend: loaded.storage_backend,
    repo: meta.repo || GITHUB_DEFAULT_REPO,
    branch: meta.branch || GITHUB_DEFAULT_BRANCH,
    username: loaded.token ? meta.username || null : null,
    permission_note: loaded.token ? meta.permission_note || null : null,
    verified_at: loaded.token ? meta.verified_at || null : null,
  };
}

export function updateGitHubMetadata(
  patch: Partial<GitHubCredentialMetadata>,
  updaterDir = UPDATER_DATA_DIR
): void {
  const prev = readMetadata(updaterDir);
  writeMetadata({ ...prev, ...patch }, updaterDir);
}
