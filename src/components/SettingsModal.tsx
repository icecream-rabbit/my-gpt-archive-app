import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownUp,
  Database,
  Download,
  FileText,
  HardDrive,
  LayoutList,
  MessageSquare,
  Power,
  RotateCcw,
  Terminal,
  Upload,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatBytes, formatDate } from '../lib/format';
import type { ArchiveStats, ReaderDisplayMode, UpdatesOverviewResponse } from '../types/archive';
import { AiConnectionSettings } from './AiConnectionSettings';
import { MessageOrderingRepairModal } from './MessageOrderingRepairModal';
import { UpdateSettingsTab } from './UpdateSettingsTab';

export type SettingsModalTab = 'display' | 'storage' | 'backup' | 'ai' | 'updates' | 'desktop';

interface SettingsModalProps {
  open: boolean;
  initialTab?: SettingsModalTab;
  stats: ArchiveStats | null;
  settings: Record<string, string>;
  activeProfileId?: string;
  activeProfileName?: string;
  onClose: () => void;
  onSaveSettings: (next: Record<string, string>) => Promise<void>;
  onRestored: () => Promise<void>;
  onOpenProfileRestore?: () => void;
  onUpdateOverviewChange?: (overview: UpdatesOverviewResponse) => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  initialTab,
  stats,
  settings,
  activeProfileId,
  activeProfileName,
  onClose,
  onSaveSettings,
  onRestored,
  onOpenProfileRestore,
  onUpdateOverviewChange,
}) => {
  const [tab, setTab] = useState<SettingsModalTab>(initialTab || 'display');
  const [defaultDisplayMode, setDefaultDisplayMode] = useState<ReaderDisplayMode>(
    (settings.default_display_mode as ReaderDisplayMode) || 'chat'
  );
  const [showSystemMessages, setShowSystemMessages] = useState(
    settings.show_system_messages === '1'
  );
  const [showDeveloperMessages, setShowDeveloperMessages] = useState(
    settings.show_developer_messages === '1'
  );
  const [logs, setLogs] = useState<
    Array<{
      id: string;
      filename: string;
      format: string;
      total_found: number;
      imported_count: number;
      skipped_count: number;
      overwritten_count: number;
      created_at: number;
    }>
  >([]);
  const [restoreFile, setRestoreFile] = useState<File | null>(null);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [batchOrderingOpen, setBatchOrderingOpen] = useState(false);

  useEffect(() => {
    if (open) {
      if (initialTab) setTab(initialTab);
      const m = settings.default_display_mode;
      setDefaultDisplayMode(
        m === 'document' || m === 'compact' || m === 'chat' ? m : 'chat'
      );
      setShowSystemMessages(settings.show_system_messages === '1');
      setShowDeveloperMessages(settings.show_developer_messages === '1');
      setStatusMsg(null);
      setErrorMsg(null);
      api.getImportLogs().then((r) => setLogs(r.logs)).catch(() => {});
    }
  }, [open, initialTab, settings]);

  if (!open) return null;

  const handleRestore = async () => {
    if (!restoreFile || !confirmRestore) return;
    setRestoring(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await api.restoreBackup(restoreFile);
      setStatusMsg(
        `Backup restored: ${res.restored_conversations} conversations and ${res.restored_attachments} attachment files.`
      );
      setRestoreFile(null);
      setConfirmRestore(false);
      await onRestored();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Backup restore failed.');
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="w-full max-w-3xl max-h-[88vh] flex flex-col rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] text-zinc-900 dark:text-zinc-100 shadow-xl">
        <div className="flex items-center justify-between px-5 py-4 border-b border-zinc-200 dark:border-zinc-800">
          <div>
            <h2 className="text-base font-semibold">Archive Settings, Backup & Local Launcher</h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              Local-first SQLite storage details, full ZIP backup/restore, optional local AI, and Windows startup
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex items-center gap-1 px-5 pt-3 border-b border-zinc-200 dark:border-zinc-800 text-xs overflow-x-auto">
          {[
            { id: 'display', label: 'Display & Reader' },
            { id: 'storage', label: 'Storage & Import Logs' },
            { id: 'backup', label: 'Backup & Restore' },
            { id: 'ai', label: 'Optional AI Engine' },
            { id: 'updates', label: 'Updates' },
            { id: 'desktop', label: 'Windows Desktop Launch' },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id as typeof tab)}
              className={`px-3 py-2 border-b-2 font-medium transition-colors whitespace-nowrap shrink-0 ${
                tab === t.id
                  ? 'border-blue-600 text-blue-600 dark:text-blue-400'
                  : 'border-transparent text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          {statusMsg && (
            <div className="p-3 rounded border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-200">
              {statusMsg}
            </div>
          )}
          {errorMsg && (
            <div className="p-3 rounded border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-300">
              {errorMsg}
            </div>
          )}

          {tab === 'display' && (
            <div className="space-y-4">
              <div className="p-4 rounded-md border border-zinc-200 dark:border-zinc-800 space-y-3">
                <div>
                  <h3 className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">
                    Default Conversation Display Mode
                  </h3>
                  <p className="text-zinc-500 dark:text-zinc-400 mt-1">
                    Choose how conversations open by default across the archive. You can also override the display mode per individual conversation directly from the reader toolbar without altering any stored data.
                  </p>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-1">
                  {[
                    {
                      id: 'chat' as ReaderDisplayMode,
                      title: 'Chat App Mode',
                      subtitle: 'Default messaging layout',
                      desc: 'User messages aligned right, assistant messages aligned left with distinct bubbles and role avatars.',
                      icon: MessageSquare,
                    },
                    {
                      id: 'document' as ReaderDisplayMode,
                      title: 'Document Mode',
                      subtitle: 'Continuous article reading',
                      desc: 'Full-width editorial blocks with generous whitespace, timestamps, and optional serif prose typography.',
                      icon: FileText,
                    },
                    {
                      id: 'compact' as ReaderDisplayMode,
                      title: 'Compact Mode',
                      subtitle: 'High-density scanning',
                      desc: 'Tighter spacing and streamlined message headers for rapidly scanning long conversations.',
                      icon: LayoutList,
                    },
                  ].map((opt) => {
                    const Icon = opt.icon;
                    const active = defaultDisplayMode === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={async () => {
                          setDefaultDisplayMode(opt.id);
                          await onSaveSettings({ default_display_mode: opt.id });
                          setStatusMsg(`Global default display mode set to ${opt.title}.`);
                        }}
                        className={`text-left p-3.5 rounded-md border transition-colors space-y-1.5 ${
                          active
                            ? 'border-blue-600 bg-blue-50/70 dark:bg-blue-950/30'
                            : 'border-zinc-200 dark:border-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-700'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 font-semibold text-zinc-900 dark:text-zinc-100">
                            <Icon className={`w-4 h-4 ${active ? 'text-blue-600 dark:text-blue-400' : 'text-zinc-400'}`} />
                            {opt.title}
                          </span>
                          {active && (
                            <span className="text-[11px] font-medium text-blue-600 dark:text-blue-400">
                              Active
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-zinc-500 dark:text-zinc-400 font-medium">
                          {opt.subtitle}
                        </div>
                        <p className="text-[11px] text-zinc-600 dark:text-zinc-300 leading-relaxed">
                          {opt.desc}
                        </p>
                      </button>
                    );
                  })}
                </div>

                {settings.reader_mode_overrides && settings.reader_mode_overrides !== '{}' && (
                  <div className="pt-2 flex items-center justify-between border-t border-zinc-200 dark:border-zinc-800">
                    <span className="text-zinc-500 dark:text-zinc-400">
                      Per-conversation display mode overrides are currently saved for{' '}
                      <span className="tabular-nums font-medium text-zinc-800 dark:text-zinc-200">
                        {Object.keys(JSON.parse(settings.reader_mode_overrides || '{}')).length}
                      </span>{' '}
                      conversation(s).
                    </span>
                    <button
                      type="button"
                      onClick={async () => {
                        await onSaveSettings({ reader_mode_overrides: '{}' });
                        setStatusMsg('Cleared all per-conversation display mode overrides.');
                      }}
                      className="px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 font-medium"
                    >
                      Reset Individual Overrides
                    </button>
                  </div>
                )}
              </div>

              <div className="p-4 rounded-md border border-zinc-200 dark:border-zinc-800 space-y-3">
                <div>
                  <h3 className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">
                    Special Role Visibility
                  </h3>
                  <p className="text-zinc-500 dark:text-zinc-400 mt-1">
                    System and Developer instructions are preserved intact in your database and hidden by default so conversations stay clean. Enable either toggle below to inspect them inline in the Conversation Reader.
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                  <label className="flex items-start gap-2.5 p-3 rounded-md border border-zinc-200 dark:border-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={showSystemMessages}
                      onChange={async (e) => {
                        const next = e.target.checked;
                        setShowSystemMessages(next);
                        await onSaveSettings({ show_system_messages: next ? '1' : '0' });
                        setStatusMsg(
                          next
                            ? 'System messages are now visible in the Conversation Reader.'
                            : 'System messages are now hidden by default.'
                        );
                      }}
                      className="mt-0.5 rounded border-zinc-400"
                    />
                    <div>
                      <div className="font-medium text-zinc-900 dark:text-zinc-100">
                        Show System Messages
                      </div>
                      <div className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                        Display <code className="font-mono">system</code> role messages separately from User/Assistant bubbles.
                      </div>
                    </div>
                  </label>

                  <label className="flex items-start gap-2.5 p-3 rounded-md border border-zinc-200 dark:border-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={showDeveloperMessages}
                      onChange={async (e) => {
                        const next = e.target.checked;
                        setShowDeveloperMessages(next);
                        await onSaveSettings({ show_developer_messages: next ? '1' : '0' });
                        setStatusMsg(
                          next
                            ? 'Developer messages are now visible in the Conversation Reader.'
                            : 'Developer messages are now hidden by default.'
                        );
                      }}
                      className="mt-0.5 rounded border-zinc-400"
                    />
                    <div>
                      <div className="font-medium text-zinc-900 dark:text-zinc-100">
                        Show Developer Messages
                      </div>
                      <div className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                        Display <code className="font-mono">developer</code> role prompts separately from User/Assistant bubbles.
                      </div>
                    </div>
                  </label>
                </div>
              </div>
            </div>
          )}

          {tab === 'storage' && (
            <div className="space-y-4">
              <div className="p-4 rounded-md border border-zinc-200 dark:border-zinc-800 space-y-2.5">
                <div className="flex items-center gap-2 font-semibold text-sm">
                  <HardDrive className="w-4 h-4 text-blue-600" />
                  <span>Local SQLite Storage Locations</span>
                </div>
                <div className="space-y-1.5 font-mono text-[11px] text-zinc-600 dark:text-zinc-300 break-all">
                  {activeProfileName && (
                    <div>
                      <span className="text-zinc-400">Active Profile: </span>
                      {activeProfileName} ({activeProfileId})
                    </div>
                  )}
                  <div>
                    <span className="text-zinc-400">SQLite Database: </span>
                    {stats?.db_path || './data/profiles/<profileId>/archive.sqlite'}
                  </div>
                  <div>
                    <span className="text-zinc-400">Attachments Directory: </span>
                    {stats?.attachments_path || './data/profiles/<profileId>/attachments'}
                  </div>
                  <div className="tabular-nums">
                    <span className="text-zinc-400">Database File Size: </span>
                    {formatBytes(stats?.db_size_bytes || 0)} · {stats?.total_conversations || 0}{' '}
                    conversations · {stats?.total_messages || 0} messages
                  </div>
                </div>
                <p className="text-zinc-500 pt-1">
                  All imported conversations, raw JSON payloads, edits, version histories, notes, and attachments are stored persistently in this local SQLite database with WAL journaling enabled.
                </p>
              </div>

              <div className="p-4 rounded-md border border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-3 flex-wrap">
                <div>
                  <div className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">
                    Message Ordering Diagnostics &amp; Repair
                  </div>
                  <p className="text-zinc-500 dark:text-zinc-400 mt-0.5">
                    Scan existing conversations for misordered messages, preview chronological repairs, apply with confirmation, or undo from snapshots.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setBatchOrderingOpen(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 font-medium shrink-0"
                >
                  <ArrowDownUp className="w-3.5 h-3.5" />
                  <span>Scan &amp; Repair Message Ordering</span>
                </button>
              </div>

              <div className="space-y-2">
                <h3 className="font-semibold text-sm">Recent Import History</h3>
                {logs.length === 0 ? (
                  <p className="text-zinc-500">No imports recorded yet.</p>
                ) : (
                  <div className="border border-zinc-200 dark:border-zinc-800 rounded-md overflow-hidden">
                    <table className="w-full text-left">
                      <thead className="bg-zinc-50 dark:bg-zinc-900/60 border-b border-zinc-200 dark:border-zinc-800 text-zinc-500">
                        <tr>
                          <th className="py-2 px-3">File</th>
                          <th className="py-2 px-3">Format</th>
                          <th className="py-2 px-3">Result</th>
                          <th className="py-2 px-3">Date</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800 tabular-nums">
                        {logs.map((l) => (
                          <tr key={l.id}>
                            <td className="py-2 px-3 font-medium truncate max-w-[180px]">
                              {l.filename}
                            </td>
                            <td className="py-2 px-3 text-zinc-500">{l.format}</td>
                            <td className="py-2 px-3">
                              +{l.imported_count} new · {l.overwritten_count} updated ·{' '}
                              {l.skipped_count} skipped
                            </td>
                            <td className="py-2 px-3 text-zinc-500">{formatDate(l.created_at, true)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'backup' && (
            <div className="space-y-5">
              <div className="p-4 rounded-md border border-zinc-200 dark:border-zinc-800 space-y-2.5">
                <div className="flex items-center gap-2 font-semibold text-sm">
                  <Database className="w-4 h-4 text-blue-600" />
                  <span>
                    Full Profile Backup (.zip){activeProfileName ? ` — ${activeProfileName}` : ''}
                  </span>
                </div>
                <p className="text-zinc-500 dark:text-zinc-400">
                  Downloads a complete portable backup ZIP for this profile containing the SQLite database, human-readable JSON export, profile settings, manifest with integrity hashes, and every attachment file.
                </p>
                <button
                  type="button"
                  onClick={() =>
                    activeProfileId
                      ? api.downloadProfileBackup(activeProfileId)
                      : api.downloadBackup()
                  }
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-md bg-blue-600 text-white hover:bg-blue-700 font-medium"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download Full Profile Backup ZIP</span>
                </button>
              </div>

              <div className="p-4 rounded-md border border-zinc-200 dark:border-zinc-800 space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2 font-semibold text-sm">
                    <RotateCcw className="w-4 h-4 text-amber-600" />
                    <span>Restore Profile from Backup ZIP</span>
                  </div>
                  {onOpenProfileRestore && (
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onOpenProfileRestore();
                      }}
                      className="px-3 py-1 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 font-medium"
                    >
                      Open Profile Restore Wizard (New / Existing Profile)
                    </button>
                  )}
                </div>
                <p className="text-zinc-500 dark:text-zinc-400">
                  Quickly restores a validated My GPT Archive backup ZIP into the current profile after creating an automatic pre-restore backup, or use the Profile Restore Wizard above to restore as a brand-new profile.
                </p>
                <div className="flex items-center gap-2">
                  <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-800">
                    <Upload className="w-3.5 h-3.5" />
                    <span>{restoreFile ? restoreFile.name : 'Select Backup .zip'}</span>
                    <input
                      type="file"
                      accept=".zip"
                      onChange={(e) => setRestoreFile(e.target.files?.[0] || null)}
                      className="hidden"
                    />
                  </label>
                </div>

                {restoreFile && (
                  <label className="flex items-start gap-2 p-2.5 rounded border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={confirmRestore}
                      onChange={(e) => setConfirmRestore(e.target.checked)}
                      className="mt-0.5"
                    />
                    <span>
                      <AlertTriangle className="w-3.5 h-3.5 inline mr-1" />
                      Confirm replacing current archive database with "{restoreFile.name}" (safety copy will be kept in data/).
                    </span>
                  </label>
                )}

                <button
                  type="button"
                  disabled={!restoreFile || !confirmRestore || restoring}
                  onClick={handleRestore}
                  className="px-4 py-2 rounded-md bg-amber-600 text-white hover:bg-amber-700 font-medium disabled:opacity-40"
                >
                  {restoring ? 'Restoring...' : 'Restore Backup Archive'}
                </button>
              </div>
            </div>
          )}

          {tab === 'ai' && (
            <AiConnectionSettings
              settings={settings}
              stats={stats}
              onSaveSettings={onSaveSettings}
            />
          )}

          {tab === 'updates' && (
            <UpdateSettingsTab
              onUpdated={onRestored}
              onOverviewChange={onUpdateOverviewChange}
            />
          )}

          {tab === 'desktop' && (
            <div className="space-y-4">
              <div className="p-4 rounded-md border border-zinc-200 dark:border-zinc-800 space-y-2.5">
                <div className="flex items-center gap-2 font-semibold text-sm">
                  <Terminal className="w-4 h-4 text-blue-600" />
                  <span>Windows Desktop Shortcut & One-Click Launch</span>
                </div>
                <p className="text-zinc-600 dark:text-zinc-300">
                  When running locally on Windows, the repository includes a double-click launcher and shortcut generator:
                </p>
                <ol className="list-decimal pl-5 space-y-1.5 text-zinc-600 dark:text-zinc-300">
                  <li>
                    Double-click <code className="font-mono">start-my-gpt-archive.bat</code> to install dependencies (first run), start the local SQLite server on port 3000, and open your browser automatically.
                  </li>
                  <li>
                    Right-click <code className="font-mono">create-desktop-shortcut.ps1</code> → <strong>Run with PowerShell</strong> to place a permanent <strong>My GPT Archive</strong> shortcut on your Windows Desktop.
                  </li>
                  <li>
                    To cleanly flush SQLite WAL logs and stop the local server, click the button below or close the launcher terminal window.
                  </li>
                </ol>
                <div className="pt-2">
                  <button
                    type="button"
                    onClick={async () => {
                      await api.shutdownServer();
                      setStatusMsg('Shutdown signal sent to local server.');
                    }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md border border-red-300 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 font-medium"
                  >
                    <Power className="w-3.5 h-3.5" />
                    <span>Stop Local Server</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      <MessageOrderingRepairModal
        open={batchOrderingOpen}
        mode="batch"
        onClose={() => setBatchOrderingOpen(false)}
        onAppliedOrUndone={onRestored}
      />
    </div>
  );
};
