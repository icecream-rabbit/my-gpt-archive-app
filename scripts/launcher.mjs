import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getNodeServerLaunchArgs, resolveNodeTsLaunchStrategy } from './nodeRuntime.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_ROOT_DIR = path.resolve(__dirname, '..');

export const DEFAULT_LAUNCHER_TIMEOUT_MS = 60000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 2500;

function loadDotEnvInto(targetEnv) {
  const envPath = path.join(APP_ROOT_DIR, '.env');
  if (!fs.existsSync(envPath)) return;
  try {
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (targetEnv[key] === undefined || targetEnv[key] === '') {
        targetEnv[key] = val;
      }
    }
  } catch {
    // ignore malformed .env; server/appPaths handles diagnostics
  }
}

function findCandidateMarkerPaths(env) {
  const override = String(env.MY_GPT_ARCHIVE_DATA_DIR || '').trim();
  const candidates = [];
  if (override) {
    candidates.push(path.resolve(APP_ROOT_DIR, override));
  } else {
    if (process.platform === 'win32') {
      const localBase =
        String(env.LOCALAPPDATA || '').trim() ||
        (env.USERPROFILE ? path.join(env.USERPROFILE, 'AppData', 'Local') : '') ||
        path.join(os.homedir(), 'AppData', 'Local');
      if (localBase) candidates.push(path.join(localBase, 'MyGPTArchive'));
    }
    candidates.push(path.join(APP_ROOT_DIR, 'data'));
  }

  return candidates
    .map((dir) => path.join(dir, 'updater', 'active-update.json'))
    .filter((markerPath) => fs.existsSync(markerPath));
}

function recoverInterruptedUpdateBeforeBoot(env) {
  const markers = findCandidateMarkerPaths(env);
  if (markers.length === 0) return;

  const updaterScript = path.join(APP_ROOT_DIR, 'scripts', 'updater.mjs');
  for (const markerPath of markers) {
    const runnerCopy = path.join(path.dirname(markerPath), 'runner', 'updater.mjs');
    const scriptToRun = fs.existsSync(runnerCopy) ? runnerCopy : updaterScript;
    if (!fs.existsSync(scriptToRun)) continue;
    try {
      execFileSync(process.execPath, [scriptToRun, '--recover', markerPath], {
        cwd: APP_ROOT_DIR,
        stdio: 'inherit',
        timeout: 30000,
      });
    } catch (err) {
      console.error('Pre-boot interrupted update recovery failed:', err.message);
    }
  }
}

function openBrowser(targetUrl) {
  if (process.env.MY_GPT_ARCHIVE_NO_BROWSER === '1') return;
  const platform = process.platform;
  if (platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', targetUrl], { detached: true, stdio: 'ignore' }).unref();
  } else if (platform === 'darwin') {
    spawn('open', [targetUrl], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [targetUrl], { detached: true, stdio: 'ignore' }).unref();
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function probeEndpoint(targetUrl, requestTimeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let parsedUrl;
    try {
      parsedUrl = new URL(targetUrl);
    } catch (err) {
      finish({ ok: false, reason: err?.message || 'Invalid health check URL' });
      return;
    }

    const expectsHealthJson = parsedUrl.pathname.endsWith('/api/health');
    const req = http.get(targetUrl, { timeout: requestTimeoutMs }, (res) => {
      const status = Number(res.statusCode || 0);
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (expectsHealthJson && body.length < 32768) {
          body += chunk;
        }
      });
      res.on('end', () => {
        if (status < 200 || status >= 300) {
          finish({ ok: false, status, reason: `HTTP ${status}` });
          return;
        }
        if (expectsHealthJson) {
          try {
            const parsed = JSON.parse(body);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.ok !== true) {
              finish({ ok: false, status, reason: 'Health payload did not confirm ok: true' });
              return;
            }
          } catch {
            finish({ ok: false, status, reason: 'Invalid JSON response from /api/health' });
            return;
          }
        }
        finish({ ok: true, status });
      });
    });

    req.on('error', (err) => {
      finish({ ok: false, reason: err?.message || 'Connection failed' });
    });
    req.on('timeout', () => {
      req.destroy();
      finish({ ok: false, reason: `Request timed out after ${requestTimeoutMs}ms` });
    });
  });
}

export async function waitForServer(optionsOrTimeout = {}) {
  const opts =
    typeof optionsOrTimeout === 'number'
      ? { timeoutMs: optionsOrTimeout }
      : optionsOrTimeout || {};

  const port = Number(opts.port || process.env.PORT || 3000);
  const targetUrl = String(opts.url || `http://127.0.0.1:${port}/api/health`);
  const timeoutMs =
    Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0
      ? Number(opts.timeoutMs)
      : DEFAULT_LAUNCHER_TIMEOUT_MS;
  const requestTimeoutMs =
    Number.isFinite(Number(opts.requestTimeoutMs)) && Number(opts.requestTimeoutMs) > 0
      ? Number(opts.requestTimeoutMs)
      : DEFAULT_REQUEST_TIMEOUT_MS;
  const retryDelayMs =
    Number.isFinite(Number(opts.retryDelayMs)) && Number(opts.retryDelayMs) >= 0
      ? Number(opts.retryDelayMs)
      : 250;
  const isChildExited = typeof opts.isChildExited === 'function' ? opts.isChildExited : null;

  const deadline = Date.now() + timeoutMs;
  let lastReason = 'No response received';

  while (Date.now() < deadline) {
    if (isChildExited && isChildExited()) {
      throw new Error(`My GPT Archive server exited before becoming healthy (${lastReason}).`);
    }

    const probe = await probeEndpoint(targetUrl, requestTimeoutMs);
    if (probe.ok) {
      return probe;
    }
    lastReason = probe.reason || lastReason;

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(retryDelayMs, remaining));
  }

  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for My GPT Archive server (${lastReason}).`
  );
}

function main() {
  const runtimeCheck = resolveNodeTsLaunchStrategy(process.versions.node);
  if (!runtimeCheck.supported) {
    console.error(`[My GPT Archive] ${runtimeCheck.reason}`);
    process.exit(1);
  }

  const env = { ...process.env };
  loadDotEnvInto(env);
  recoverInterruptedUpdateBeforeBoot(env);

  const port = Number(env.PORT || 3000);
  const browserUrl = `http://localhost:${port}`;
  const healthUrl = `http://127.0.0.1:${port}/api/health`;
  const distExists = fs.existsSync(path.resolve(APP_ROOT_DIR, 'dist', 'index.html'));
  const tsxCli = path.join(APP_ROOT_DIR, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  env.PORT = String(port);
  env.NODE_ENV = distExists ? 'production' : env.NODE_ENV || 'development';

  const launchPlan = getNodeServerLaunchArgs({
    versionStr: process.versions.node,
    useTsx: !distExists && fs.existsSync(tsxCli),
    tsxCliPath: tsxCli,
    entryScript: 'server.ts',
  });

  console.log(`Starting My GPT Archive (Node v${process.versions.node}, mode: ${launchPlan.mode})...`);
  let childExited = false;
  const child = spawn(process.execPath, launchPlan.args, {
    cwd: APP_ROOT_DIR,
    stdio: 'inherit',
    env,
  });

  child.on('exit', (code) => {
    childExited = true;
    process.exit(code ?? 0);
  });

  const launcherTimeout = Number(env.MY_GPT_ARCHIVE_LAUNCHER_TIMEOUT_MS || DEFAULT_LAUNCHER_TIMEOUT_MS);
  waitForServer({
    url: healthUrl,
    port,
    timeoutMs: launcherTimeout,
    isChildExited: () => childExited,
  })
    .then(() => {
      console.log(`Server is healthy. Opening ${browserUrl} in your browser...`);
      openBrowser(browserUrl);
    })
    .catch((err) => {
      console.error(err.message);
    });
}

const isMainModule =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMainModule) {
  main();
}

