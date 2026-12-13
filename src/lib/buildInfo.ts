export type ClientBuildVerificationStatus = 'verified' | 'modified_local' | 'unverified';

export interface ClientBuildMetadata {
  version: string;
  package_version?: string | null;
  version_consistent?: boolean;
  schema_version: number;
  channel: string;
  release_date: string | null;
  repo: string;
  git_branch: string | null;
  git_commit_sha: string | null;
  git_commit_short: string | null;
  has_git?: boolean;
  is_dirty: boolean;
  dirty_files_count?: number;
  dist_stale?: boolean;
  verification_status: ClientBuildVerificationStatus;
  source_hash?: string;
  build_id: string;
  build_date: string;
  build_source?: string;
}

declare const __APP_BUILD_INFO__: ClientBuildMetadata | undefined;

export const CLIENT_BUILD_INFO: ClientBuildMetadata =
  typeof __APP_BUILD_INFO__ !== 'undefined' && __APP_BUILD_INFO__
    ? __APP_BUILD_INFO__
    : {
        version: '1.1.0',
        schema_version: 5,
        channel: 'main',
        release_date: null,
        repo: 'icecream-rabbit/my-gpt-archive',
        git_branch: 'main',
        git_commit_sha: null,
        git_commit_short: null,
        is_dirty: false,
        verification_status: 'unverified',
        build_id: 'dev-unbuilt',
        build_date: '',
        build_source: 'source_snapshot',
      };
