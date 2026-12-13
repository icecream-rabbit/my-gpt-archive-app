import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Download,
  Edit3,
  ExternalLink,
  FolderArchive,
  HardDrive,
  Loader2,
  Plus,
  RotateCcw,
  ShieldCheck,
  Trash2,
  Upload,
  Users,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatBytes, formatDate } from '../lib/format';
import { buildProfileTabUrl } from '../lib/profileSession';
import type { BackupInspectionResult, ProfileInfo } from '../types/archive';

interface ProfileManagerModalProps {
  open: boolean;
  initialTab?: 'profiles' | 'restore';
  activeProfileId: string;
  profiles: ProfileInfo[];
  onClose: () => void;
  onSwitchProfile: (profileId: string) => Promise<void>;
  onRefreshProfiles: () => Promise<{ resolvedId: string; list: ProfileInfo[] } | void>;
}

export const ProfileManagerModal: React.FC<ProfileManagerModalProps> = ({
  open,
  initialTab = 'profiles',
  activeProfileId,
  profiles,
  onClose,
  onSwitchProfile,
  onRefreshProfiles,
}) => {
  const [tab, setTab] = useState<'profiles' | 'restore'>(initialTab);
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [savingRename, setSavingRename] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<ProfileInfo | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [downloadingBackupId, setDownloadingBackupId] = useState<string | null>(null);

  // Restore state
  const [restoreFile, setRestoreFile] = useState<File | null>(null);
  const [inspectingBackup, setInspectingBackup] = useState(false);
  const [inspection, setInspection] = useState<BackupInspectionResult | null>(null);
  const [restoreMode, setRestoreMode] = useState<'new_profile' | 'existing_profile'>('new_profile');
  const [newRestoreName, setNewRestoreName] = useState('');
  const [targetExistingId, setTargetExistingId] = useState(activeProfileId);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [restoring, setRestoring] = useState(false);

  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setTab(initialTab);
      setTargetExistingId(activeProfileId);
      setStatusMsg(null);
      setErrorMsg(null);
      setDeleteTarget(null);
      setEditingId(null);
    }
  }, [open, initialTab, activeProfileId]);

  if (!open) return null;

  const handleCreateProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed) return;
    setCreating(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await api.createProfile(trimmed);
      setNewName('');
      await onRefreshProfiles();
      setStatusMsg(`Created new profile "${res.profile.name}".`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to create profile.');
    } finally {
      setCreating(false);
    }
  };

  const handleSaveRename = async (id: string) => {
    const trimmed = editingName.trim();
    if (!trimmed) return;
    setSavingRename(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await api.renameProfile(id, trimmed);
      setEditingId(null);
      await onRefreshProfiles();
      setStatusMsg(`Renamed profile to "${res.profile.name}".`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to rename profile.');
    } finally {
      setSavingRename(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const deletedId = deleteTarget.id;
      const deletedName = deleteTarget.name;
      await api.deleteProfile(deletedId);
      setDeleteTarget(null);
      const refreshResult = await onRefreshProfiles();
      if (deletedId === activeProfileId) {
        const nextId =
          (refreshResult && 'resolvedId' in refreshResult && refreshResult.resolvedId) ||
          profiles.find((p) => p.id !== deletedId)?.id ||
          '';
        if (nextId) {
          await onSwitchProfile(nextId);
        } else {
          onClose();
        }
      }
      setStatusMsg(`Deleted profile "${deletedName}" and its isolated storage.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to delete profile.');
    } finally {
      setDeleting(false);
    }
  };

  const handleDownloadBackup = async (p: ProfileInfo) => {
    setDownloadingBackupId(p.id);
    setErrorMsg(null);
    try {
      await api.downloadProfileBackup(p.id);
      setStatusMsg(`Downloaded Full Profile Backup ZIP for "${p.name}".`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to generate profile backup.');
    } finally {
      setDownloadingBackupId(null);
    }
  };

  const handleSelectRestoreFile = async (file: File | null) => {
    setRestoreFile(file);
    setInspection(null);
    setConfirmOverwrite(false);
    setErrorMsg(null);
    setStatusMsg(null);
    if (!file) return;

    setInspectingBackup(true);
    try {
      const info = await api.inspectBackupZip(file);
      setInspection(info);
      setNewRestoreName(
        info.has_name_collision ? `${info.profile_name} (Restored)` : info.profile_name
      );
      setRestoreMode('new_profile');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Invalid My GPT Archive backup ZIP.');
    } finally {
      setInspectingBackup(false);
    }
  };

  const handleCommitRestore = async () => {
    if (!restoreFile || !inspection?.valid) return;
    setRestoring(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await api.restoreProfileBackup({
        file: restoreFile,
        mode: restoreMode,
        targetProfileId: restoreMode === 'existing_profile' ? targetExistingId : undefined,
        newProfileName: restoreMode === 'new_profile' ? newRestoreName.trim() : undefined,
        confirm: restoreMode === 'existing_profile' ? confirmOverwrite : true,
      });

      await onRefreshProfiles();
      if (restoreMode === 'new_profile' || res.profile_id === activeProfileId) {
        await onSwitchProfile(res.profile_id);
      }

      setStatusMsg(
        `Restored "${res.profile_name}": ${res.restored_conversations} conversations, ${res.restored_messages} messages, ${res.restored_attachments} attachment files.` +
          (res.pre_restore_backup_path ? ' Automatic pre-restore safety backup was saved.' : '')
      );
      setRestoreFile(null);
      setInspection(null);
      setConfirmOverwrite(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Restore failed.');
    } finally {
      setRestoring(false);
    }
  };

  const newNameCollision =
    Boolean(newRestoreName.trim()) &&
    profiles.some((p) => p.name.toLowerCase() === newRestoreName.trim().toLowerCase());

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="w-full max-w-4xl max-h-[90vh] flex flex-col rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] text-zinc-900 dark:text-zinc-100 shadow-xl">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-zinc-200 dark:border-zinc-800">
          <div className="flex items-center gap-2.5">
            <Users className="w-4 h-4 text-blue-600 dark:text-blue-400" />
            <div>
              <h2 className="text-base font-semibold">Manage Archive Profiles</h2>
              <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                Each profile stores an isolated SQLite database, attachments folder, projects, tags, and settings.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Sub-tabs */}
        <div className="flex items-center gap-1 px-5 pt-3 border-b border-zinc-200 dark:border-zinc-800 text-xs">
          <button
            type="button"
            onClick={() => setTab('profiles')}
            className={`px-3 py-2 border-b-2 font-medium transition-colors ${
              tab === 'profiles'
                ? 'border-blue-600 text-blue-600 dark:text-blue-400'
                : 'border-transparent text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100'
            }`}
          >
            Profiles ({profiles.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('restore')}
            className={`px-3 py-2 border-b-2 font-medium transition-colors ${
              tab === 'restore'
                ? 'border-blue-600 text-blue-600 dark:text-blue-400'
                : 'border-transparent text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100'
            }`}
          >
            Restore Profile Backup (.zip)
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          {statusMsg && (
            <div className="p-3 rounded-md border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-200 flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{statusMsg}</span>
            </div>
          )}
          {errorMsg && (
            <div className="p-3 rounded-md border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-300 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {tab === 'profiles' && (
            <>
              {/* Create New Profile */}
              <form
                onSubmit={handleCreateProfile}
                className="flex flex-wrap items-center gap-2 p-3.5 rounded-md border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/40"
              >
                <input
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="Create a custom profile (e.g. Work, Personal, Creative, Research)..."
                  className="flex-1 min-w-[220px] px-3 py-1.5 text-sm rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 outline-none focus:border-blue-500"
                />
                <button
                  type="submit"
                  disabled={creating || !newName.trim()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-blue-600 text-white hover:bg-blue-700 font-medium disabled:opacity-50"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{creating ? 'Creating...' : 'Create Profile'}</span>
                </button>
              </form>

              {/* Profile List */}
              <div className="space-y-2.5">
                {profiles.map((p) => {
                  const isActive = p.id === activeProfileId;
                  const isEditing = editingId === p.id;
                  return (
                    <div
                      key={p.id}
                      className={`p-4 rounded-md border transition-colors ${
                        isActive
                          ? 'border-blue-500 bg-blue-50/40 dark:bg-blue-950/20'
                          : 'border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F]'
                      }`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 flex-1 space-y-1">
                          {isEditing ? (
                            <form
                              onSubmit={(e) => {
                                e.preventDefault();
                                void handleSaveRename(p.id);
                              }}
                              className="flex items-center gap-2 max-w-md"
                            >
                              <input
                                autoFocus
                                value={editingName}
                                onChange={(e) => setEditingName(e.target.value)}
                                className="flex-1 px-2.5 py-1 text-sm rounded border border-blue-500 bg-white dark:bg-zinc-900 outline-none"
                              />
                              <button
                                type="submit"
                                disabled={savingRename || !editingName.trim()}
                                className="px-2.5 py-1 rounded bg-blue-600 text-white hover:bg-blue-700 font-medium"
                              >
                                Save
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingId(null)}
                                className="px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700"
                              >
                                Cancel
                              </button>
                            </form>
                          ) : (
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                                {p.name}
                              </span>
                              {isActive && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-blue-600 text-white text-[11px] font-medium">
                                  <Check className="w-3 h-3" /> Active in This Tab
                                </span>
                              )}
                              {p.is_default && (
                                <span className="px-2 py-0.5 rounded border border-zinc-300 dark:border-zinc-700 text-zinc-600 dark:text-zinc-400 text-[11px]">
                                  Default
                                </span>
                              )}
                            </div>
                          )}

                          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-zinc-500 dark:text-zinc-400 tabular-nums">
                            <span className="inline-flex items-center gap-1">
                              <HardDrive className="w-3 h-3" />
                              {p.conversation_count} conversations · {p.message_count} messages
                            </span>
                            <span>
                              Storage: {formatBytes(p.total_size_bytes)} (DB {formatBytes(p.db_size_bytes)},{' '}
                              {p.attachments_count} attachments)
                            </span>
                            <span className="font-mono text-zinc-400">ID: {p.id}</span>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                          {!isActive && (
                            <button
                              type="button"
                              onClick={async () => {
                                await onSwitchProfile(p.id);
                                onClose();
                              }}
                              className="px-2.5 py-1.5 rounded border border-blue-600 text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/30 font-medium"
                            >
                              Switch Here
                            </button>
                          )}

                          <a
                            href={buildProfileTabUrl(p.id)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                            title="Open this profile simultaneously in a new browser tab"
                          >
                            <ExternalLink className="w-3 h-3" />
                            <span>New Tab</span>
                          </a>

                          <button
                            type="button"
                            onClick={() => {
                              setEditingId(p.id);
                              setEditingName(p.name);
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                          >
                            <Edit3 className="w-3 h-3" />
                            <span>Rename</span>
                          </button>

                          <button
                            type="button"
                            disabled={downloadingBackupId === p.id}
                            onClick={() => handleDownloadBackup(p)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                            title="Download complete Full Profile Backup ZIP"
                          >
                            <Download className="w-3 h-3" />
                            <span>
                              {downloadingBackupId === p.id ? 'Exporting...' : 'Export Backup'}
                            </span>
                          </button>

                          {profiles.length > 1 && (
                            <button
                              type="button"
                              onClick={() => setDeleteTarget(p)}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30"
                            >
                              <Trash2 className="w-3 h-3" />
                              <span>Delete</span>
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Delete Profile Explicit Confirmation */}
              {deleteTarget && (
                <div className="p-4 rounded-md border border-red-300 dark:border-red-900 bg-red-50/70 dark:bg-red-950/25 space-y-2.5">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                    <div>
                      <div className="font-semibold text-sm text-red-700 dark:text-red-300">
                        Permanently Delete Profile "{deleteTarget.name}"?
                      </div>
                      <p className="text-zinc-600 dark:text-zinc-300 mt-0.5">
                        This permanently deletes its SQLite database ({deleteTarget.conversation_count}{' '}
                        conversations, {deleteTarget.message_count} messages) and{' '}
                        {deleteTarget.attachments_count} attachments ({formatBytes(deleteTarget.total_size_bytes)}). Export a backup first if you need to keep this workspace.
                      </p>
                    </div>
                  </div>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      disabled={deleting}
                      onClick={() => setDeleteTarget(null)}
                      className="px-3 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={deleting}
                      onClick={handleConfirmDelete}
                      className="px-3.5 py-1.5 rounded bg-red-600 text-white hover:bg-red-700 font-medium"
                    >
                      {deleting ? 'Deleting...' : 'Yes, Delete Profile Permanently'}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}

          {tab === 'restore' && (
            <div className="space-y-4">
              <div className="p-4 rounded-md border border-zinc-200 dark:border-zinc-800 space-y-3">
                <div className="flex items-start gap-2">
                  <FolderArchive className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                  <div>
                    <h3 className="font-semibold text-sm">Restore Profile from Backup ZIP</h3>
                    <p className="text-zinc-500 dark:text-zinc-400 mt-0.5">
                      Restore is strictly for <strong>My GPT Archive Profile Backup ZIP</strong> files. External ChatGPT/Claude/Gemini exports belong in <strong>Import</strong>.
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <label className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md border border-zinc-300 dark:border-zinc-700 cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-800 font-medium">
                    <Upload className="w-3.5 h-3.5" />
                    <span>{restoreFile ? restoreFile.name : 'Choose My GPT Archive Backup .zip'}</span>
                    <input
                      type="file"
                      accept=".zip"
                      onChange={(e) => void handleSelectRestoreFile(e.target.files?.[0] || null)}
                      className="hidden"
                    />
                  </label>
                  {inspectingBackup && (
                    <span className="inline-flex items-center gap-1.5 text-zinc-500">
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      Validating ZIP structure, manifest, and SQLite integrity...
                    </span>
                  )}
                </div>

                {inspection && (
                  <div className="space-y-4 pt-2 border-t border-zinc-200 dark:border-zinc-800">
                    {/* Validated Backup Summary */}
                    <div className="p-3.5 rounded-md border border-emerald-300 dark:border-emerald-800 bg-emerald-50/50 dark:bg-emerald-950/20 space-y-1.5">
                      <div className="flex items-center gap-2 font-semibold text-emerald-800 dark:text-emerald-200">
                        <ShieldCheck className="w-4 h-4" />
                        <span>
                          Backup Verified (Format v{inspection.backup_format_version}
                          {inspection.app_version ? ` · App v${inspection.app_version}` : ''})
                        </span>
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 tabular-nums text-[11px] text-zinc-700 dark:text-zinc-300">
                        <div>
                          <span className="text-zinc-500">Original Profile:</span>{' '}
                          <strong>{inspection.profile_name}</strong>
                        </div>
                        <div>
                          <span className="text-zinc-500">Conversations:</span>{' '}
                          <strong>{inspection.counts.conversations}</strong>
                        </div>
                        <div>
                          <span className="text-zinc-500">Messages:</span>{' '}
                          <strong>{inspection.counts.messages}</strong>
                        </div>
                        <div>
                          <span className="text-zinc-500">Attachments:</span>{' '}
                          <strong>{inspection.counts.attachments}</strong>
                        </div>
                        <div>
                          <span className="text-zinc-500">Projects / Folders:</span>{' '}
                          {inspection.counts.projects} / {inspection.counts.folders}
                        </div>
                        <div>
                          <span className="text-zinc-500">Tags / Notes:</span>{' '}
                          {inspection.counts.tags} / {inspection.counts.notes}
                        </div>
                        <div className="col-span-2">
                          <span className="text-zinc-500">Exported:</span>{' '}
                          {inspection.exported_at
                            ? formatDate(Date.parse(inspection.exported_at), true)
                            : 'Unknown'}
                        </div>
                      </div>
                      {inspection.warnings.map((w, idx) => (
                        <div key={idx} className="text-[11px] text-amber-700 dark:text-amber-300 pt-1">
                          {w}
                        </div>
                      ))}
                    </div>

                    {/* Two Restore Modes */}
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <button
                        type="button"
                        onClick={() => {
                          setRestoreMode('new_profile');
                          setConfirmOverwrite(false);
                        }}
                        className={`text-left p-3.5 rounded-md border space-y-1.5 transition-colors ${
                          restoreMode === 'new_profile'
                            ? 'border-blue-600 bg-blue-50/60 dark:bg-blue-950/25'
                            : 'border-zinc-200 dark:border-zinc-800 hover:border-zinc-300'
                        }`}
                      >
                        <div className="font-semibold text-sm">Option A: Restore as a New Profile</div>
                        <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                          Creates an isolated new profile with a new permanent ID. Never overwrites any existing workspace.
                        </p>
                      </button>

                      <button
                        type="button"
                        onClick={() => setRestoreMode('existing_profile')}
                        className={`text-left p-3.5 rounded-md border space-y-1.5 transition-colors ${
                          restoreMode === 'existing_profile'
                            ? 'border-amber-600 bg-amber-50/60 dark:bg-amber-950/25'
                            : 'border-zinc-200 dark:border-zinc-800 hover:border-zinc-300'
                        }`}
                      >
                        <div className="font-semibold text-sm">Option B: Restore into Existing Profile</div>
                        <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                          Replaces a chosen profile after saving an automatic pre-restore backup ZIP of that profile.
                        </p>
                      </button>
                    </div>

                    {restoreMode === 'new_profile' ? (
                      <div className="p-3.5 rounded-md border border-zinc-200 dark:border-zinc-800 space-y-2">
                        <label className="block font-medium text-zinc-700 dark:text-zinc-300">
                          New Profile Name
                        </label>
                        <input
                          value={newRestoreName}
                          onChange={(e) => setNewRestoreName(e.target.value)}
                          placeholder="Enter profile name..."
                          className="w-full max-w-md px-3 py-1.5 text-sm rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                        />
                        {newNameCollision && (
                          <p className="text-amber-600 dark:text-amber-400">
                            A profile named "{newRestoreName.trim()}" already exists. Please choose a distinct name.
                          </p>
                        )}
                      </div>
                    ) : (
                      <div className="p-3.5 rounded-md border border-amber-300 dark:border-amber-800 bg-amber-50/60 dark:bg-amber-950/25 space-y-3">
                        <div>
                          <label className="block font-medium text-zinc-800 dark:text-zinc-200 mb-1">
                            Destination Profile to Replace
                          </label>
                          <select
                            value={targetExistingId}
                            onChange={(e) => setTargetExistingId(e.target.value)}
                            className="w-full max-w-md px-3 py-1.5 text-sm rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                          >
                            {profiles.map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.name} ({p.conversation_count} conversations)
                              </option>
                            ))}
                          </select>
                        </div>

                        <div className="text-amber-900 dark:text-amber-200 space-y-1">
                          <div className="font-semibold flex items-center gap-1.5">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                            Warning: Destination Profile Data Will Be Replaced
                          </div>
                          <p className="text-[11px]">
                            Restoring will replace all existing conversations, messages, projects, folders, tags, merges, notes, knowledge pages, attachments, and settings inside the selected destination profile. An automatic pre-restore backup ZIP will be saved to <code className="font-mono">data/backups/</code> before any files are swapped.
                          </p>
                        </div>

                        <label className="flex items-start gap-2 cursor-pointer text-amber-950 dark:text-amber-100">
                          <input
                            type="checkbox"
                            checked={confirmOverwrite}
                            onChange={(e) => setConfirmOverwrite(e.target.checked)}
                            className="mt-0.5"
                          />
                          <span>
                            I understand existing data in the selected profile will be replaced and want to restore after creating an automatic backup.
                          </span>
                        </label>
                      </div>
                    )}

                    <div className="flex justify-end">
                      <button
                        type="button"
                        disabled={
                          restoring ||
                          (restoreMode === 'new_profile' &&
                            (!newRestoreName.trim() || newNameCollision)) ||
                          (restoreMode === 'existing_profile' &&
                            (!targetExistingId || !confirmOverwrite))
                        }
                        onClick={handleCommitRestore}
                        className="inline-flex items-center gap-1.5 px-4 py-2 rounded-md bg-blue-600 text-white hover:bg-blue-700 font-medium disabled:opacity-40"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>
                          {restoring
                            ? 'Restoring & Verifying...'
                            : restoreMode === 'new_profile'
                            ? 'Restore as New Profile'
                            : 'Backup Destination & Restore'}
                        </span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
