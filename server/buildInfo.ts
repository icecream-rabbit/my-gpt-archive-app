import { resolveCurrentBuildMetadata } from '../scripts/buildMetadata.mjs';
import { APP_ROOT_DIR, UPDATER_DATA_DIR } from './appPaths.ts';

export type BuildVerificationStatus = 'verified' | 'modified_local' | 'unverified';

export interface BuildMetadata {
  version: string;
  package_version: string | null;
  version_consistent: boolean;
  schema_version: number;
  channel: string;
  release_date: string | null;
  repo: string;
  git_branch: string | null;
  git_commit_sha: string | null;
  git_commit_short: string | null;
  has_git: boolean;
  is_dirty: boolean;
  dirty_files_count: number;
  dist_stale: boolean;
  verification_status: BuildVerificationStatus;
  source_hash: string;
  build_id: string;
  build_date: string;
  build_source: 'git' | 'self_update' | 'vite_build' | 'source_snapshot';
}

export function getRuntimeBuildInfo(options?: {
  appRoot?: string;
  updaterDir?: string;
}): BuildMetadata {
  return resolveCurrentBuildMetadata({
    appRoot: options?.appRoot || APP_ROOT_DIR,
    updaterDir: options?.updaterDir || UPDATER_DATA_DIR,
  }) as BuildMetadata;
}
