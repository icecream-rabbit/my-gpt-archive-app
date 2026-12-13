import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  FolderLock,
  Github,
  KeyRound,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { api } from '../lib/api';
import { CLIENT_BUILD_INFO } from '../lib/buildInfo';
import { formatDate } from '../lib/format';
import type {
  GitHubUpdateCheckResult,
  UpdateJobState,
  UpdatesOverviewResponse,
} from '../types/archive';

interface UpdateSettingsTabProps {
  onUpdated?: () => Promise<void>;
  onOverviewChange?: (overview: UpdatesOverviewResponse) => void;
}

const ACTIVE_STATES = new Set<UpdateJobState>([
  'checking',
  'downloading',
  'verifying',
  'prepared',
  'stopping_server',
  'backing_up',
  'installing',
  'migrating',
  'restarting',
  'rolling_back',
]);

export const UpdateSettingsTab: React.FC<UpdateSettingsTabProps> = ({
  onUpdated,
  onOverviewChange,
}) => {
  const [overview, setOverview] = useState<UpdatesOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [confirmInstall, setConfirmInstall] = useState(false);

  const [tokenInput, setTokenInput] = useState('');
  const [showTokenEditor, setShowTokenEditor] = useState(false);
  const [savingToken, setSavingToken] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const [warningMsg, setWarningMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [serverReconnecting, setServerReconnecting] = useState(false);
  const pollTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const onOverviewChangeRef = useRef(onOverviewChange);
  onOverviewChangeRef.current = onOverviewChange;

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const loadOverview = useCallback(async () => {
    try {
      const data = await api.getUpdatesStatus();
      if (!mountedRef.current) return null;
      setOverview(data);
      onOverviewChangeRef.current?.(data);
      setServerReconnecting(false);
      return data;
    } catch (err) {
      if (!mountedRef.current) return null;
      if (!installing) {
        setErrorMsg(err instanceof Error ? err.message : 'Unable to load update status.');
      }
      return null;
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [installing]);

  const startPollingUpdateProgress = useCallback(
    (expectedTargetVersion?: string, expectedJobId?: string, expectedCommitSha?: string | null) => {
      stopPolling();
      const startedAt = Date.now();
      pollTimerRef.current = window.setInterval(async () => {
        if (!mountedRef.current) return;
        try {
          const data = await api.getUpdatesStatus();
          if (!mountedRef.current) return;
          setOverview(data);
          onOverviewChangeRef.current?.(data);
          setServerReconnecting(false);

          const st = data.update_status;
          const matchesJob = !expectedJobId || st.job_id === expectedJobId;
          const isVersionUpdated =
            expectedTargetVersion &&
            data.current_version === expectedTargetVersion &&
            (!expectedCommitSha || data.installed_commit_sha === expectedCommitSha);

          if (matchesJob && (st.state === 'completed' || (isVersionUpdated && !ACTIVE_STATES.has(st.state)))) {
            stopPolling();
            setInstalling(false);
            setConfirmInstall(false);
            const shaSuffix = data.installed_commit_sha
              ? ` (${data.installed_commit_sha.slice(0, 7)})`
              : '';
            setNoticeMsg(
              `My GPT Archive updated to v${data.current_version}${shaSuffix} successfully. All personal conversations, attachments, and local settings were preserved.`
            );
            setErrorMsg(null);
            await onUpdated?.();
          } else if (matchesJob && st.state === 'rolled_back') {
            stopPolling();
            setInstalling(false);
            setConfirmInstall(false);
            setErrorMsg(
              st.error ||
                `Update could not be completed and was safely rolled back to v${data.current_version}. Your personal data is intact.`
            );
            await onUpdated?.();
          } else if (matchesJob && st.state === 'failed') {
            stopPolling();
            setInstalling(false);
            setConfirmInstall(false);
            setErrorMsg(st.error || 'Update failed before completion.');
          }
        } catch {
          // Server is restarting as part of the independent updater cycle
          if (mountedRef.current) {
            setServerReconnecting(true);
          }
          if (Date.now() - startedAt > 90000) {
            stopPolling();
            if (mountedRef.current) {
              setInstalling(false);
              setErrorMsg(
                'Timed out waiting for My GPT Archive to restart. If the app stopped, relaunch it normally from your computer.'
              );
            }
          }
        }
      }, 1200);
    },
    [onUpdated, stopPolling]
  );

  useEffect(() => {
    mountedRef.current = true;
    loadOverview().then((data) => {
      if (data && ACTIVE_STATES.has(data.update_status.state)) {
        const ageMs = Date.now() - Number(data.update_status.updated_at || 0);
        if (ageMs < 90000) {
          setInstalling(true);
          startPollingUpdateProgress(
            data.update_status.target_version || undefined,
            data.update_status.job_id || undefined,
            data.update_status.target_commit_sha || null
          );
        }
      }
    });
    return () => {
      mountedRef.current = false;
      stopPolling();
    };
  }, [loadOverview, startPollingUpdateProgress, stopPolling]);

  const handleCheckForUpdates = async () => {
    setChecking(true);
    setNoticeMsg(null);
    setWarningMsg(null);
    setErrorMsg(null);
    setConfirmInstall(false);
    try {
      const check: GitHubUpdateCheckResult = await api.checkForUpdates();
      await loadOverview();
      if (!check.ok) {
        setErrorMsg(check.error || 'GitHub version information is currently unavailable.');
      } else if (check.update_available && check.latest_version) {
        if (check.update_reason === 'new_commit' && check.latest_commit_sha) {
          setNoticeMsg(
            `Update available on ${check.branch}: v${check.latest_version} (${check.latest_commit_sha.slice(0, 7)}).`
          );
        } else {
          setNoticeMsg(`Update available: v${check.latest_version} is ready to install.`);
        }
      } else if (check.status_category === 'local_unverified' || check.baseline_unverified) {
        setWarningMsg(
          `GitHub ${check.branch} is at v${check.latest_version}${check.latest_commit_sha ? ` (${check.latest_commit_sha.slice(0, 7)})` : ''}, but this local build cannot be verified against a commit SHA. Future commits pushed to ${check.branch} will still be detected.`
        );
      } else if (check.is_dirty) {
        setNoticeMsg(
          `Up to date with ${check.branch} (v${check.current_version}${check.current_commit_sha ? ` @ ${check.current_commit_sha.slice(0, 7)}` : ''}; local uncommitted modifications present).`
        );
      } else {
        setNoticeMsg(
          `You are up to date (v${check.current_version}${check.current_commit_sha ? ` @ ${check.current_commit_sha.slice(0, 7)}` : ''}).`
        );
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to check for updates.');
    } finally {
      setChecking(false);
    }
  };

  const handleInstallUpdate = async () => {
    setInstalling(true);
    setNoticeMsg(null);
    setWarningMsg(null);
    setErrorMsg(null);
    try {
      const started = await api.installUpdate(true);
      setConfirmInstall(false);
      startPollingUpdateProgress(started.target_version, started.job_id, started.target_commit_sha || null);
    } catch (err) {
      setInstalling(false);
      setErrorMsg(err instanceof Error ? err.message : 'Failed to start update.');
    }
  };

  const handleConnectToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tokenInput.trim()) return;
    setSavingToken(true);
    setNoticeMsg(null);
    setWarningMsg(null);
    setErrorMsg(null);
    try {
      const res = await api.connectGitHubToken(tokenInput.trim());
      setTokenInput('');
      setShowTokenEditor(false);
      if (res.permission_warning) {
        setWarningMsg(res.permission_warning);
      } else {
        setNoticeMsg('Private GitHub repository connected and verified.');
      }
      await loadOverview();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to verify GitHub token.');
    } finally {
      setSavingToken(false);
    }
  };

  const handleDisconnectToken = async () => {
    setDisconnecting(true);
    setNoticeMsg(null);
    setWarningMsg(null);
    setErrorMsg(null);
    try {
      await api.disconnectGitHubToken();
      setNoticeMsg('Stored GitHub access token removed from local credential storage.');
      await loadOverview();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to remove GitHub token.');
    } finally {
      setDisconnecting(false);
    }
  };

  if (loading && !overview) {
    return (
      <div className="py-10 text-center text-zinc-500 dark:text-zinc-400">
        Loading update status...
      </div>
    );
  }

  const cred = overview?.credential_status;
  const lastCheck = overview?.last_check;
  const upd = overview?.update_status;
  const currentVersion = overview?.current_version || CLIENT_BUILD_INFO.version;
  const gitBranch = overview?.git_branch || CLIENT_BUILD_INFO.git_branch || overview?.channel || 'main';
  const currentCommitSha = overview?.installed_commit_sha ?? CLIENT_BUILD_INFO.git_commit_sha ?? null;
  const shortCommitSha = overview?.git_commit_short || (currentCommitSha ? currentCommitSha.slice(0, 7) : null);
  const verificationStatus = overview?.verification_status || CLIENT_BUILD_INFO.verification_status;
  const isDirty = Boolean(overview?.is_dirty ?? CLIENT_BUILD_INFO.is_dirty);
  const buildId = overview?.build_id || CLIENT_BUILD_INFO.build_id;
  const buildDate = overview?.build_date || CLIENT_BUILD_INFO.build_date;
  const schemaVersion = overview?.schema_version || CLIENT_BUILD_INFO.schema_version;
  const bundleOutOfSync = Boolean(
    overview?.build_id &&
      CLIENT_BUILD_INFO.build_id &&
      CLIENT_BUILD_INFO.build_id !== 'dev-unbuilt' &&
      overview.build_id !== CLIENT_BUILD_INFO.build_id
  );

  const latestVersion = lastCheck?.ok && lastCheck.latest_version ? lastCheck.latest_version : null;
  const updateAvailable = Boolean(lastCheck?.ok && lastCheck.update_available && latestVersion);
  const isActivelyUpdating = installing || (upd ? ACTIVE_STATES.has(upd.state) && Date.now() - upd.updated_at < 90000 : false);

  const statusCategory = !lastCheck
    ? 'not_checked'
    : !lastCheck.ok
    ? 'github_unavailable'
    : updateAvailable
    ? 'update_available'
    : lastCheck.status_category === 'local_unverified' || lastCheck.baseline_unverified
    ? 'local_unverified'
    : 'up_to_date';

  const verificationLabel =
    verificationStatus === 'verified'
      ? 'Verified'
      : verificationStatus === 'modified_local'
      ? 'Local Modifications'
      : 'Unverified';

  const verificationBadgeClass =
    verificationStatus === 'verified'
      ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300'
      : verificationStatus === 'modified_local'
      ? 'border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300'
      : 'border-zinc-300 dark:border-zinc-700 bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300';

  return (
    <div className="space-y-4">
      {noticeMsg && (
        <div className="flex items-start gap-2 p-3 rounded-md border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-200">
          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{noticeMsg}</span>
        </div>
      )}

      {warningMsg && (
        <div className="flex items-start gap-2 p-3 rounded-md border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-200">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{warningMsg}</span>
        </div>
      )}

      {errorMsg && (
        <div className="flex items-start gap-2 p-3 rounded-md border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-300">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Application Version & Update Card */}
      <div className="p-4 rounded-md border border-zinc-200 dark:border-zinc-800 space-y-4">
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div>
            <div className="flex items-center gap-2 font-semibold text-sm text-zinc-900 dark:text-zinc-100">
              <ArrowUpCircle className="w-4 h-4 text-blue-600 dark:text-blue-400" />
              <span>Application Updates</span>
            </div>
            <p className="text-zinc-500 dark:text-zinc-400 mt-1">
              Check for new versions of My GPT Archive from the official <code className="font-mono">main</code> branch and apply updates without touching your personal archive data.
            </p>
          </div>

          <span
            className={`px-2.5 py-1 rounded text-[11px] font-medium border ${
              isActivelyUpdating
                ? 'border-blue-300 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300'
                : upd?.state === 'rolled_back'
                ? 'border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300'
                : statusCategory === 'update_available'
                ? 'border-blue-300 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300'
                : statusCategory === 'up_to_date'
                ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300'
                : statusCategory === 'local_unverified' || statusCategory === 'github_unavailable'
                ? 'border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300'
                : 'border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-zinc-600 dark:text-zinc-300'
            }`}
          >
            {isActivelyUpdating
              ? 'Updating...'
              : upd?.state === 'rolled_back'
              ? upd.recovered
                ? 'Recovered Safely'
                : 'Rolled Back Safely'
              : statusCategory === 'update_available'
              ? lastCheck?.update_reason === 'new_commit' && lastCheck.latest_commit_sha
                ? `Update Available (${lastCheck.latest_commit_sha.slice(0, 7)})`
                : `Update Available (v${latestVersion})`
              : statusCategory === 'local_unverified'
              ? 'Local Build Unverified'
              : statusCategory === 'github_unavailable'
              ? 'GitHub Unavailable'
              : statusCategory === 'up_to_date'
              ? lastCheck?.update_reason === 'ahead_of_remote'
                ? 'Up to Date (Local Ahead)'
                : 'Up to Date'
              : 'Not Checked Yet'}
          </span>
        </div>

        {/* Authoritative Version, Git & Build Metadata Grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="p-3 rounded border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/40">
            <div className="text-[11px] text-zinc-500 dark:text-zinc-400">Application Version</div>
            <div className="flex items-center gap-1.5 flex-wrap mt-0.5">
              <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 tabular-nums">
                v{currentVersion}
              </span>
              <span
                className={`px-1.5 py-0.5 rounded text-[10px] font-medium border ${verificationBadgeClass}`}
                title={
                  verificationStatus === 'verified'
                    ? 'Build matches a verified Git commit or self-update baseline.'
                    : verificationStatus === 'modified_local'
                    ? 'Base commit is known, with uncommitted local modifications present.'
                    : 'This installation has no .git repository or verified self-update commit SHA.'
                }
              >
                {verificationLabel}
              </span>
            </div>
            <div className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-1 tabular-nums">
              Schema v{schemaVersion}
            </div>
          </div>

          <div className="p-3 rounded border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/40">
            <div className="text-[11px] text-zinc-500 dark:text-zinc-400">Git Branch &amp; Commit</div>
            <div className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 mt-1 flex items-center gap-1.5 flex-wrap">
              <span className="font-mono">{gitBranch}</span>
              <span className="text-zinc-400">·</span>
              {shortCommitSha ? (
                <span className="font-mono" title={currentCommitSha || undefined}>
                  {shortCommitSha}
                </span>
              ) : (
                <span className="font-normal text-zinc-500 dark:text-zinc-400">
                  no commit SHA
                </span>
              )}
            </div>
            <div className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-1">
              {isDirty
                ? 'Working tree modified locally'
                : currentCommitSha
                ? 'Clean commit match'
                : 'Unverified source copy'}
            </div>
          </div>

          <div className="p-3 rounded border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/40">
            <div className="text-[11px] text-zinc-500 dark:text-zinc-400">Build Identifier</div>
            <div
              className="text-xs font-mono font-medium text-zinc-900 dark:text-zinc-100 mt-1 truncate"
              title={buildId}
            >
              {buildId}
            </div>
            <div className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-1 tabular-nums">
              {(() => {
                if (!buildDate) return 'Unbuilt dev runtime';
                const ms = Date.parse(buildDate);
                return Number.isFinite(ms) ? formatDate(ms, true) : buildDate;
              })()}
            </div>
          </div>

          <div className="p-3 rounded border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/40">
            <div className="text-[11px] text-zinc-500 dark:text-zinc-400">Latest on GitHub ({overview?.channel || 'main'})</div>
            <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 mt-0.5 tabular-nums">
              {statusCategory === 'github_unavailable' ? (
                <span className="text-xs font-medium text-amber-700 dark:text-amber-300">Unavailable</span>
              ) : latestVersion ? (
                <>
                  v{latestVersion}
                  {lastCheck?.latest_commit_sha && (
                    <span
                      className="ml-1.5 text-[11px] font-mono font-normal text-zinc-500 dark:text-zinc-400"
                      title={lastCheck.latest_commit_sha}
                    >
                      ({lastCheck.latest_commit_sha.slice(0, 7)})
                    </span>
                  )}
                </>
              ) : (
                '—'
              )}
            </div>
            <div className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-1 tabular-nums">
              {lastCheck?.checked_at ? `Checked ${formatDate(lastCheck.checked_at, true)}` : 'Never checked'} · Backups: {overview?.pre_update_backup_count || 0}
            </div>
          </div>
        </div>

        {/* Distinct Status Context Banners */}
        {!isActivelyUpdating && statusCategory === 'github_unavailable' && lastCheck?.error && (
          <div className="p-3 rounded border border-amber-300 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/30 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <div>
              <div className="font-semibold">GitHub version information unavailable</div>
              <p className="text-[11px] mt-0.5 leading-relaxed">{lastCheck.error}</p>
            </div>
          </div>
        )}

        {!isActivelyUpdating && statusCategory === 'local_unverified' && (
          <div className="p-3 rounded border border-amber-300 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/30 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <div>
              <div className="font-semibold">Local build commit cannot be verified</div>
              <p className="text-[11px] mt-0.5 leading-relaxed">
                This local installation matches SemVer v{currentVersion} on <code className="font-mono">{lastCheck?.branch || 'main'}</code>, but has no Git commit SHA (typical for manual ZIP downloads). Build fingerprint <code className="font-mono">{buildId}</code> identifies your current files, and future commits pushed to <code className="font-mono">{lastCheck?.branch || 'main'}</code> will still trigger update notifications.
              </p>
            </div>
          </div>
        )}

        {!isActivelyUpdating && statusCategory === 'up_to_date' && isDirty && (
          <div className="p-2.5 rounded border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/40 text-[11px] text-zinc-600 dark:text-zinc-300">
            Local uncommitted modifications are present, while your base commit ({shortCommitSha || 'current'}) matches GitHub <code className="font-mono">{gitBranch}</code>. Local changes do not mark the application as outdated.
          </div>
        )}

        {(overview?.dist_stale || bundleOutOfSync) && (
          <div className="p-2.5 rounded border border-blue-200 dark:border-blue-900 bg-blue-50/60 dark:bg-blue-950/20 text-[11px] text-blue-800 dark:text-blue-200">
            {bundleOutOfSync
              ? `Running server build (${overview?.build_id}) differs from the loaded browser bundle (${CLIENT_BUILD_INFO.build_id}). Reload the page after rebuilding to sync the UI.`
              : 'Source files have changed since dist/ was last built. Run npm run build to refresh the production frontend bundle.'}
          </div>
        )}

        {/* Release Notes Box */}
        {lastCheck?.ok && (lastCheck.release_notes || lastCheck.published_at) && (
          <div className="p-3 rounded border border-zinc-200 dark:border-zinc-800 bg-zinc-50/60 dark:bg-zinc-900/30 space-y-1.5">
            <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-zinc-600 dark:text-zinc-300">
              <span>Update Information {latestVersion ? `(v${latestVersion})` : ''}</span>
              {lastCheck.published_at && (
                <span className="text-zinc-400 tabular-nums">{lastCheck.published_at}</span>
              )}
            </div>
            {lastCheck.release_notes && (
              <p className="text-xs text-zinc-700 dark:text-zinc-200 whitespace-pre-wrap leading-relaxed">
                {lastCheck.release_notes}
              </p>
            )}
          </div>
        )}

        {/* Active Update Progress / Restart Indicator */}
        {isActivelyUpdating && upd && (
          <div className="p-3.5 rounded-md border border-blue-200 dark:border-blue-900 bg-blue-50/70 dark:bg-blue-950/30 space-y-2">
            <div className="flex items-center justify-between gap-2 text-xs font-medium text-blue-900 dark:text-blue-200">
              <span className="inline-flex items-center gap-1.5">
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                {serverReconnecting
                  ? 'Restarting My GPT Archive and waiting for the updated server...'
                  : upd.step_label}
              </span>
              <span className="tabular-nums">{upd.progress_percent}%</span>
            </div>
            <div className="w-full h-2 rounded-full bg-blue-100 dark:bg-blue-950 overflow-hidden">
              <div
                className="h-full bg-blue-600 transition-all duration-300"
                style={{ width: `${Math.min(100, Math.max(5, upd.progress_percent))}%` }}
              />
            </div>
          </div>
        )}

        {/* Last Rollback Information Banner */}
        {!isActivelyUpdating && upd?.state === 'rolled_back' && (
          <div className="p-3 rounded-md border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200 flex items-start gap-2">
            <RotateCcw className="w-4 h-4 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <div className="font-semibold">Automatic Rollback Completed</div>
              <p className="text-[11px] leading-relaxed">
                {upd.error || `Restored v${currentVersion} safely with all archive data preserved.`}
              </p>
            </div>
          </div>
        )}

        {/* Explicit Confirmation Prompt before Installing */}
        {confirmInstall && updateAvailable && !isActivelyUpdating && (
          <div className="p-3.5 rounded-md border border-blue-300 dark:border-blue-800 bg-blue-50/70 dark:bg-blue-950/30 space-y-2.5">
            <div className="font-semibold text-zinc-900 dark:text-zinc-100">
              Install Update v{latestVersion}?
            </div>
            <p className="text-[11px] text-zinc-600 dark:text-zinc-300 leading-relaxed">
              My GPT Archive will download and verify v{latestVersion}, automatically create a full backup of your current app files and SQLite databases, apply any needed schema updates, and restart cleanly. Your <code className="font-mono">data/</code> folder, attachments, and local AI settings will not be modified.
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleInstallUpdate}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-blue-600 text-white hover:bg-blue-700 font-medium"
              >
                <ArrowUpCircle className="w-3.5 h-3.5" />
                <span>Confirm & Update Now</span>
              </button>
              <button
                type="button"
                onClick={() => setConfirmInstall(false)}
                className="px-3 py-1.5 rounded-md border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 font-medium"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        <div className="flex items-center gap-2.5 flex-wrap">
          <button
            type="button"
            disabled={checking || isActivelyUpdating}
            onClick={handleCheckForUpdates}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800 font-medium disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${checking ? 'animate-spin' : ''}`} />
            <span>{checking ? 'Checking...' : 'Check for Updates'}</span>
          </button>

          {updateAvailable && !confirmInstall && !isActivelyUpdating && (
            <button
              type="button"
              onClick={() => setConfirmInstall(true)}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-md bg-blue-600 text-white hover:bg-blue-700 font-medium"
            >
              <ArrowUpCircle className="w-3.5 h-3.5" />
              <span>Update Now (v{latestVersion})</span>
            </button>
          )}
        </div>
      </div>

      {/* Private GitHub Repository Connection Card */}
      <div className="p-4 rounded-md border border-zinc-200 dark:border-zinc-800 space-y-3.5">
        <div className="flex items-start justify-between gap-2 flex-wrap">
          <div>
            <div className="flex items-center gap-2 font-semibold text-sm text-zinc-900 dark:text-zinc-100">
              <Github className="w-4 h-4 text-zinc-700 dark:text-zinc-300" />
              <span>Private Repository Connection</span>
            </div>
            <p className="text-zinc-500 dark:text-zinc-400 mt-1">
              Connect safely to private repository <code className="font-mono">{cred?.repo || 'icecream-rabbit/my-gpt-archive'}</code> (<code className="font-mono">{cred?.branch || 'main'}</code> branch) without installing GitHub Desktop or Git CLI.
            </p>
          </div>

          <span
            className={`px-2.5 py-1 rounded text-[11px] font-medium border ${
              cred?.connected
                ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300'
                : 'border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-zinc-600 dark:text-zinc-300'
            }`}
          >
            {cred?.connected ? 'Connected' : 'Not Connected'}
          </span>
        </div>

        {cred?.connected && !showTokenEditor ? (
          <div className="p-3 rounded border border-zinc-200 dark:border-zinc-800 bg-zinc-50/60 dark:bg-zinc-900/30 space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="space-y-0.5">
                <div className="font-medium text-zinc-900 dark:text-zinc-100 inline-flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                  <span>
                    Stored securely via {cred.storage_backend}
                    {cred.username ? ` · @${cred.username}` : ''}
                  </span>
                </div>
                {cred.permission_note && (
                  <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                    {cred.permission_note}
                  </div>
                )}
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowTokenEditor(true)}
                  className="px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 font-medium"
                >
                  Replace Token
                </button>
                {cred.source !== 'env' && (
                  <button
                    type="button"
                    disabled={disconnecting}
                    onClick={handleDisconnectToken}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-red-300 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 font-medium disabled:opacity-50"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>{disconnecting ? 'Removing...' : 'Disconnect'}</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : (
          <form onSubmit={handleConnectToken} className="space-y-3">
            <div className="p-3 rounded border border-zinc-200 dark:border-zinc-800 bg-zinc-50/60 dark:bg-zinc-900/30 space-y-1.5 text-[11px] text-zinc-600 dark:text-zinc-300">
              <div className="font-semibold text-zinc-800 dark:text-zinc-200">
                How to create a safe Read-Only Access Token:
              </div>
              <ol className="list-decimal pl-4 space-y-1">
                <li>
                  Open GitHub → <strong>Settings → Developer settings → Fine-grained tokens</strong> and click <strong>Generate new token</strong>.
                </li>
                <li>
                  Under <strong>Repository access</strong>, select <strong>Only select repositories</strong> and choose <code className="font-mono">my-gpt-archive</code>.
                </li>
                <li>
                  Under <strong>Repository permissions</strong>, set <strong>Contents</strong> to <strong>Read-only</strong> (no write permissions needed).
                </li>
              </ol>
            </div>

            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <KeyRound className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="password"
                  value={tokenInput}
                  onChange={(e) => setTokenInput(e.target.value)}
                  placeholder="Paste GitHub Fine-Grained Personal Access Token..."
                  autoComplete="off"
                  className="w-full pl-8 pr-3 py-2 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 font-mono text-xs"
                />
              </div>
              <button
                type="submit"
                disabled={savingToken || !tokenInput.trim()}
                className="px-4 py-2 rounded-md bg-blue-600 text-white hover:bg-blue-700 font-medium disabled:opacity-50 whitespace-nowrap"
              >
                {savingToken ? 'Verifying...' : 'Save & Connect'}
              </button>
              {cred?.connected && (
                <button
                  type="button"
                  onClick={() => {
                    setShowTokenEditor(false);
                    setTokenInput('');
                  }}
                  className="px-3 py-2 rounded-md border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 font-medium"
                >
                  Cancel
                </button>
              )}
            </div>
          </form>
        )}
      </div>

      {/* Data Protection Guarantee */}
      <div className="p-3.5 rounded-md border border-zinc-200 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-900/20 flex items-start gap-2.5">
        <FolderLock className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
        <div className="space-y-1 text-[11px] text-zinc-600 dark:text-zinc-300">
          <div className="font-semibold text-zinc-800 dark:text-zinc-200">
            Your Personal Data Is Strictly Separated from Updates
          </div>
          <p className="leading-relaxed">
            Updates only replace application code and never delete or overwrite your SQLite databases, attachments folder, profiles, local AI endpoints, or pre-update backups stored inside{' '}
            <code className="font-mono break-all">{overview?.data_root_dir || './data'}</code>.
          </p>
        </div>
      </div>
    </div>
  );
};
