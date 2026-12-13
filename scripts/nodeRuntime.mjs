/**
 * Node.js runtime compatibility helpers for My GPT Archive.
 * - `node:sqlite` + `--experimental-strip-types` require Node.js >= 22.6.0.
 * - Unflagged TypeScript execution (`node server.ts`) is supported on
 *   Node.js 22.18+, 23.6+, and 24+.
 */

export function parseNodeVersionTuple(versionStr = process.versions.node) {
  const clean = String(versionStr || '').trim().replace(/^v/i, '');
  const match = clean.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) {
    return { major: 0, minor: 0, patch: 0, raw: clean };
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    raw: `${match[1]}.${match[2]}.${match[3]}`,
  };
}

export function resolveNodeTsLaunchStrategy(versionStr = process.versions.node) {
  const { major, minor, patch, raw } = parseNodeVersionTuple(versionStr);
  const supported = major > 22 || (major === 22 && minor >= 6);
  if (!supported) {
    return {
      supported: false,
      version: raw || String(versionStr || 'unknown'),
      supportsUnflaggedTs: false,
      stripTypesFlag: null,
      reason:
        `Node.js 22.6.0 or higher is required for built-in SQLite (node:sqlite) and TypeScript support ` +
        `(recommended: Node.js 22.18+ LTS or 24+). Detected Node.js v${raw || versionStr}.`,
    };
  }

  const supportsUnflaggedTs =
    major >= 24 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18);

  return {
    supported: true,
    version: raw,
    supportsUnflaggedTs,
    stripTypesFlag: supportsUnflaggedTs ? null : '--experimental-strip-types',
    reason: null,
  };
}

export function getNodeServerLaunchArgs({
  versionStr = process.versions.node,
  useTsx = false,
  tsxCliPath = null,
  entryScript = 'server.ts',
} = {}) {
  const strategy = resolveNodeTsLaunchStrategy(versionStr);
  if (!strategy.supported) {
    throw new Error(strategy.reason);
  }
  if (useTsx && tsxCliPath) {
    return {
      args: [tsxCliPath, entryScript],
      mode: 'tsx',
      strategy,
    };
  }
  if (strategy.stripTypesFlag) {
    return {
      args: [strategy.stripTypesFlag, entryScript],
      mode: 'node-strip-types',
      strategy,
    };
  }
  return {
    args: [entryScript],
    mode: 'node-native-ts',
    strategy,
  };
}
