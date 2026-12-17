import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  ChevronDown,
  Download,
  ExternalLink,
  FolderArchive,
  Loader2,
  Menu,
  Moon,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sun,
  Upload,
  Users,
  X,
} from 'lucide-react';
import { api, registerMissingProfileRecovery } from './lib/api';
import { CLIENT_BUILD_INFO } from './lib/buildInfo';
import {
  buildProfileTabUrl,
  clearActiveTabProfileId,
  getInitialTabProfileId,
  setActiveTabProfileId,
} from './lib/profileSession';
import { Sidebar, type NavSection } from './components/Sidebar';
import { ImportModal } from './components/ImportModal';
import { ExportModal } from './components/ExportModal';
import { ConversationReader } from './components/ConversationReader';
import { ConversationListView } from './components/ConversationListView';
import { MergesView } from './components/MergesView';
import { NotesView } from './components/NotesView';
import { KnowledgeView } from './components/KnowledgeView';
import { TitleMatchSortView } from './components/TitleMatchSortView';
import { SortChatsView } from './components/SortChatsView';
import { AssistantView, type AssistantSeedContext } from './components/AssistantView';
import { SearchView } from './components/SearchView';
import { SettingsModal } from './components/SettingsModal';
import { ProfileManagerModal } from './components/ProfileManagerModal';
import { MergeConversationsModal } from './components/MergeConversationsModal';
import type {
  ArchiveStats,
  ConversationSummary,
  Folder,
  ProfileInfo,
  Project,
  Tag,
  TrueMergeRecord,
  UpdatesOverviewResponse,
  VirtualMerge,
} from './types/archive';

export default function App() {
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    try {
      return localStorage.getItem('my_gpt_archive_theme') === 'dark';
    } catch {
      return false;
    }
  });

  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) root.classList.add('dark');
    else root.classList.remove('dark');
    try {
      localStorage.setItem('my_gpt_archive_theme', darkMode ? 'dark' : 'light');
    } catch {
      // ignore
    }
  }, [darkMode]);

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [activeNav, setActiveNav] = useState<NavSection>('all');
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [activeFolderId, setActiveFolderId] = useState<string | null>(null);
  const [activeTagId, setActiveTagId] = useState<string | null>(null);

  // Reader state
  const [readerState, setReaderState] = useState<{
    mode: 'conversation' | 'merge';
    id: string;
    focusMessageId?: string | null;
    enterEditMode?: boolean;
  } | null>(null);

  // Profile management (isolated per browser tab via sessionStorage + ?profile=)
  const [profiles, setProfiles] = useState<ProfileInfo[]>([]);
  const [activeProfileId, setActiveProfileIdState] = useState<string>(
    () => getInitialTabProfileId() || ''
  );
  const [profileLoadState, setProfileLoadState] = useState<'loading' | 'ready' | 'empty' | 'error'>(
    'loading'
  );
  const [profileLoadError, setProfileLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [profileDropdownOpen, setProfileDropdownOpen] = useState(false);
  const profileDropdownRef = useRef<HTMLDivElement | null>(null);
  const [profileManagerModal, setProfileManagerModal] = useState<{
    open: boolean;
    tab: 'profiles' | 'restore';
  }>({ open: false, tab: 'profiles' });
  const [quickCreateProfile, setQuickCreateProfile] = useState<{
    open: boolean;
    name: string;
    submitting: boolean;
    error: string | null;
  }>({ open: false, name: '', submitting: false, error: null });

  // Archive data
  const [stats, setStats] = useState<ArchiveStats | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [merges, setMerges] = useState<VirtualMerge[]>([]);
  const [trueMerges, setTrueMerges] = useState<TrueMergeRecord[]>([]);
  const [allNonTrashedConversations, setAllNonTrashedConversations] = useState<ConversationSummary[]>([]);
  const [settings, setSettings] = useState<Record<string, string>>({});
  const [refreshToken, setRefreshToken] = useState(0);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  // Global search
  const [searchQuery, setSearchQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  // Modals
  const [importOpen, setImportOpen] = useState(false);
  const [exportModal, setExportModal] = useState<{
    open: boolean;
    scope: 'conversation' | 'merge' | 'selected' | 'folder' | 'project' | 'archive';
    id?: string;
  }>({ open: false, scope: 'archive' });
  const [settingsModal, setSettingsModal] = useState<{
    open: boolean;
    tab?: 'display' | 'storage' | 'backup' | 'ai' | 'updates' | 'desktop';
  }>({ open: false, tab: 'display' });
  const [updateOverview, setUpdateOverview] = useState<UpdatesOverviewResponse | null>(null);

  // Merge modal (Virtual Merge or True Merge)
  const [mergeModalState, setMergeModalState] = useState<{ open: boolean; ids: string[] }>({
    open: false,
    ids: [],
  });
  const [manageMergeId, setManageMergeId] = useState<string | null>(null);
  const [knowledgeSeedIds, setKnowledgeSeedIds] = useState<string[]>([]);
  const [titleSortSeedIds, setTitleSortSeedIds] = useState<string[]>([]);
  const [sortSeedIds, setSortSeedIds] = useState<string[]>([]);
  const [assistantSeedContext, setAssistantSeedContext] = useState<AssistantSeedContext | null>(
    null
  );

  // New internal conversation modal
  const [newConvModal, setNewConvModal] = useState<{
    open: boolean;
    title: string;
    prompt: string;
  }>({ open: false, title: '', prompt: '' });

  // Permanent delete confirmation modal
  const [confirmDeleteIds, setConfirmDeleteIds] = useState<string[] | null>(null);

  const activeProfile = useMemo(
    () => profiles.find((p) => p.id === activeProfileId) || null,
    [profiles, activeProfileId]
  );

  const refreshProfiles = async (): Promise<{
    resolvedId: string;
    list: ProfileInfo[];
  }> => {
    const res = await api.listProfiles();
    setProfiles(res.profiles);
    if (res.profiles.length === 0) {
      clearActiveTabProfileId();
      setActiveProfileIdState('');
      setProfileLoadState('empty');
      return { resolvedId: '', list: [] };
    }
    const current = getInitialTabProfileId() || activeProfileId;
    const valid =
      current && res.profiles.some((p) => p.id === current)
        ? current
        : res.default_profile_id || res.profiles[0].id;
    setActiveTabProfileId(valid);
    setActiveProfileIdState(valid);
    setProfileLoadState('ready');
    return { resolvedId: valid, list: res.profiles };
  };

  const refreshMetadata = async () => {
    setProfileLoadError(null);
    try {
      const { resolvedId } = await refreshProfiles();
      if (!resolvedId) {
        setStats(null);
        setProjects([]);
        setFolders([]);
        setTags([]);
        setMerges([]);
        setTrueMerges([]);
        setAllNonTrashedConversations([]);
        setSettings({});
        setReaderState(null);
        setSelectedIds(new Set());
        return;
      }
      const [st, pr, fo, tg, mg, tmg, allConvs, cfg] = await Promise.all([
        api.getStats(),
        api.listProjects(),
        api.listFolders(),
        api.listTags(),
        api.listMerges(),
        api.listTrueMerges(),
        api.listConversations({ view: 'all_including_archived', limit: 500 }),
        api.getSettings(),
      ]);
      setStats(st);
      setProjects(pr.projects);
      setFolders(fo.folders);
      setTags(tg.tags);
      setMerges(mg.merges);
      setTrueMerges(tmg.true_merges);
      setAllNonTrashedConversations(allConvs.items);
      setSettings(cfg);
      setProfileLoadState('ready');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load archive workspace.';
      setProfileLoadError(msg);
      setProfileLoadState('error');
    }
  };

  const refreshCachedUpdateStatus = async () => {
    try {
      const data = await api.getUpdatesStatus();
      setUpdateOverview(data);
    } catch {
      // Ignore transient errors; header indicator uses cached local status only
    }
  };

  const refreshAll = async () => {
    await Promise.all([refreshMetadata(), refreshCachedUpdateStatus()]);
    setRefreshToken((n) => n + 1);
  };

  const recoverMissingProfileRef = useRef<() => Promise<string | null>>(async () => null);
  recoverMissingProfileRef.current = async () => {
    try {
      const { resolvedId } = await refreshProfiles();
      if (!resolvedId) {
        setStats(null);
        setProjects([]);
        setFolders([]);
        setTags([]);
        setMerges([]);
        setTrueMerges([]);
        setAllNonTrashedConversations([]);
        setSettings({});
        setReaderState(null);
        setSelectedIds(new Set());
        return null;
      }
      void refreshMetadata();
      return resolvedId;
    } catch {
      return null;
    }
  };

  useEffect(() => {
    registerMissingProfileRecovery(() => recoverMissingProfileRef.current());
    return () => registerMissingProfileRecovery(null);
  }, []);

  const handleSwitchProfile = async (nextProfileId: string) => {
    setActiveTabProfileId(nextProfileId);
    setActiveProfileIdState(nextProfileId);
    setProfileLoadState('ready');
    setProfileDropdownOpen(false);
    setReaderState(null);
    setSelectedIds(new Set());
    setSearchQuery('');
    setActiveNav('all');
    setActiveProjectId(null);
    setActiveFolderId(null);
    setActiveTagId(null);
    await refreshAll();
  };

  useEffect(() => {
    void refreshMetadata();
    void refreshCachedUpdateStatus();
  }, []);

  useEffect(() => {
    if (!profileDropdownOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (
        profileDropdownRef.current &&
        !profileDropdownRef.current.contains(e.target as Node)
      ) {
        setProfileDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [profileDropdownOpen]);

  // Keyboard shortcut Ctrl/Cmd + K for search
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleSelectNav = (nav: NavSection, id?: string) => {
    setReaderState(null);
    setSelectedIds(new Set());
    setActiveNav(nav);
    setActiveProjectId(nav === 'project' ? id || null : null);
    setActiveFolderId(nav === 'folder' ? id || null : null);
    setActiveTagId(nav === 'tag' ? id || null : null);
  };

  const handleOpenConversation = (
    id: string,
    focusMessageId?: string | null,
    options?: { enterEditMode?: boolean }
  ) => {
    setReaderState({
      mode: 'conversation',
      id,
      focusMessageId: focusMessageId || null,
      enterEditMode: options?.enterEditMode,
    });
  };

  const handleOpenMergeReader = (mergeId: string) => {
    setReaderState({ mode: 'merge', id: mergeId });
  };

  const handleCreateInternalConversation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newConvModal.title.trim()) return;
    try {
      const msgs = newConvModal.prompt.trim()
        ? [{ role: 'user', content: newConvModal.prompt.trim() }]
        : [];
      const created = await api.createConversation({
        title: newConvModal.title.trim(),
        project_id: activeProjectId,
        folder_id: activeFolderId,
        messages: msgs,
      });
      setNewConvModal({ open: false, title: '', prompt: '' });
      await refreshAll();
      handleOpenConversation(created.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to create conversation.');
    }
  };

  const viewTitle = useMemo(() => {
    if (activeNav === 'all') return 'All Conversations';
    if (activeNav === 'favorites') return 'Favorites';
    if (activeNav === 'uncategorized') return 'Unsorted Inbox';
    if (activeNav === 'merges') return 'Merged Collections';
    if (activeNav === 'notes') return 'Notes & Annotations';
    if (activeNav === 'knowledge') return 'Knowledge Library';
    if (activeNav === 'title_sort') return 'Title Match Sort';
    if (activeNav === 'sort_chats') return 'Context AI Sort Chats';
    if (activeNav === 'assistant') return 'AI Assistant';
    if (activeNav === 'archived') return 'Archived Conversations';
    if (activeNav === 'trashed') return 'Trash';
    if (activeNav === 'search') return 'Search Results';
    if (activeNav === 'project') {
      return projects.find((p) => p.id === activeProjectId)?.name || 'Project';
    }
    if (activeNav === 'folder') {
      return folders.find((f) => f.id === activeFolderId)?.name || 'Folder';
    }
    if (activeNav === 'tag') {
      const t = tags.find((tg) => tg.id === activeTagId);
      return t ? `#${t.name}` : 'Tag';
    }
    return 'Archive';
  }, [activeNav, activeProjectId, activeFolderId, activeTagId, projects, folders, tags]);

  return (
    <div className="h-screen flex flex-col bg-[#F9F9F8] dark:bg-[#0B0E14] text-zinc-900 dark:text-zinc-100 overflow-hidden">
      {/* Top Bar */}
      <header className="h-13 shrink-0 border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] px-3 sm:px-4 flex items-center justify-between gap-4">
        {/* Zone 1: Brand + Sidebar Toggle + Profile Switcher */}
        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => setSidebarCollapsed((c) => !c)}
            className="p-1.5 rounded-md hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-600 dark:text-zinc-300"
            aria-label="Toggle sidebar"
          >
            <Menu className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => handleSelectNav('all')}
            className="text-sm font-bold tracking-tight whitespace-nowrap shrink-0 text-zinc-900 dark:text-zinc-100"
          >
            My GPT Archive
          </button>

          {/* Minimal Profile Switcher */}
          <div className="relative" ref={profileDropdownRef}>
            <button
              type="button"
              onClick={() => setProfileDropdownOpen((o) => !o)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-200 whitespace-nowrap"
              title="Switch or manage archive profiles (each tab keeps its own active profile)"
            >
              <span className="text-zinc-400 hidden md:inline">Profile:</span>
              <span className="font-semibold max-w-[140px] truncate">
                {profileLoadState === 'empty'
                  ? 'No Profiles'
                  : activeProfile?.name || stats?.profile_name || 'Loading...'}
              </span>
              <ChevronDown className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
            </button>

            {profileDropdownOpen && (
              <div className="absolute left-0 mt-1.5 w-72 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#161B26] shadow-xl z-50 py-1.5 text-xs">
                <div className="px-3 py-1 text-[11px] font-medium text-zinc-400 uppercase tracking-wider">
                  Archive Profiles
                </div>
                <div className="max-h-60 overflow-y-auto divide-y divide-zinc-100 dark:divide-zinc-800/60">
                  {profiles.map((p) => {
                    const isCurrent = p.id === activeProfileId;
                    return (
                      <div
                        key={p.id}
                        className="flex items-center justify-between gap-1 px-2 py-1 hover:bg-zinc-50 dark:hover:bg-zinc-800/60"
                      >
                        <button
                          type="button"
                          onClick={() => void handleSwitchProfile(p.id)}
                          className="flex-1 min-w-0 flex items-center gap-2 px-1.5 py-1 text-left"
                        >
                          <span className="w-3.5 shrink-0 flex items-center justify-center">
                            {isCurrent && (
                              <Check className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                            )}
                          </span>
                          <span
                            className={`truncate ${
                              isCurrent ? 'font-semibold text-blue-600 dark:text-blue-400' : ''
                            }`}
                          >
                            {p.name}
                          </span>
                          <span className="ml-auto text-[11px] text-zinc-400 tabular-nums shrink-0">
                            {p.conversation_count}
                          </span>
                        </button>
                        <a
                          href={buildProfileTabUrl(p.id)}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={() => setProfileDropdownOpen(false)}
                          className="p-1.5 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 shrink-0"
                          title={`Open "${p.name}" in a new browser tab`}
                        >
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      </div>
                    );
                  })}
                </div>

                <div className="mt-1 pt-1 border-t border-zinc-200 dark:border-zinc-800 px-1.5 space-y-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      setProfileDropdownOpen(false);
                      setQuickCreateProfile({ open: true, name: '', submitting: false, error: null });
                    }}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 text-blue-600 dark:text-blue-400 font-medium text-left"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Create New Profile</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setProfileDropdownOpen(false);
                      setProfileManagerModal({ open: true, tab: 'profiles' });
                    }}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-200 font-medium text-left"
                  >
                    <Users className="w-3.5 h-3.5" />
                    <span>Manage Profiles & Restore Backup</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Zone 2: Global Full-Text Search */}
        <div className="flex-1 max-w-xl">
          <div className="flex items-center gap-2 px-3 py-1.5 rounded-md border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 focus-within:border-blue-500">
            <Search className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
            <input
              ref={searchInputRef}
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                if (e.target.value.trim()) {
                  setReaderState(null);
                  setActiveNav('search');
                }
              }}
              onFocus={() => {
                if (searchQuery.trim()) {
                  setReaderState(null);
                  setActiveNav('search');
                }
              }}
              placeholder="Search titles, messages, notes, tags... (Ctrl+K)"
              className="w-full text-xs bg-transparent outline-none"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  if (activeNav === 'search') setActiveNav('all');
                }}
                className="text-zinc-400 hover:text-zinc-600"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Zone 3: Primary Actions */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            disabled={!activeProfileId || profileLoadState !== 'ready'}
            onClick={() => setImportOpen(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>Import</span>
          </button>

          <button
            type="button"
            disabled={!activeProfileId || profileLoadState !== 'ready'}
            onClick={() => {
              if (activeNav === 'project' && activeProjectId) {
                setExportModal({ open: true, scope: 'project', id: activeProjectId });
              } else if (activeNav === 'folder' && activeFolderId) {
                setExportModal({ open: true, scope: 'folder', id: activeFolderId });
              } else {
                setExportModal({ open: true, scope: 'archive' });
              }
            }}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Export</span>
          </button>

          {(() => {
            const currentVer = updateOverview?.current_version || CLIENT_BUILD_INFO.version;
            const branch = updateOverview?.git_branch || CLIENT_BUILD_INFO.git_branch || 'main';
            const shortSha =
              updateOverview?.git_commit_short ||
              (updateOverview?.installed_commit_sha
                ? updateOverview.installed_commit_sha.slice(0, 7)
                : CLIENT_BUILD_INFO.git_commit_short || null);
            const verification =
              updateOverview?.verification_status || CLIENT_BUILD_INFO.verification_status;
            const buildId = updateOverview?.build_id || CLIENT_BUILD_INFO.build_id;
            const lastCheck = updateOverview?.last_check;
            const hasUpdateAvailable = Boolean(
              lastCheck?.ok && lastCheck.update_available && lastCheck.latest_version
            );
            const latestVer = hasUpdateAvailable ? lastCheck?.latest_version : null;
            const updState = updateOverview?.update_status?.state;
            const isUpdating =
              Boolean(
                updState &&
                  updState !== 'idle' &&
                  updState !== 'completed' &&
                  updState !== 'rolled_back' &&
                  updState !== 'failed' &&
                  Date.now() - Number(updateOverview?.update_status?.updated_at || 0) < 90000
              );

            const statusNote =
              verification === 'verified'
                ? 'Verified build'
                : verification === 'modified_local'
                ? 'Local modifications'
                : 'Unverified commit';
            const metaTooltip = `${branch}${shortSha ? `@${shortSha}` : ''} • ${buildId} • ${statusNote}`;

            return (
              <button
                type="button"
                onClick={() => setSettingsModal({ open: true, tab: 'updates' })}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border whitespace-nowrap shrink-0 transition-colors ${
                  hasUpdateAvailable
                    ? 'border-blue-300 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-950/60'
                    : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-200'
                }`}
                title={
                  hasUpdateAvailable && latestVer
                    ? `Update available: v${latestVer} (current: v${currentVer} • ${metaTooltip}). Click to open Updates.`
                    : `Application Updates (v${currentVer} • ${metaTooltip})`
                }
              >
                <ArrowUpCircle
                  className={`w-3.5 h-3.5 shrink-0 ${
                    hasUpdateAvailable
                      ? 'text-blue-600 dark:text-blue-400'
                      : 'text-zinc-500 dark:text-zinc-400'
                  }`}
                />
                <span className="hidden sm:inline">Updates</span>
                <span
                  className={`text-[11px] tabular-nums ${
                    hasUpdateAvailable
                      ? 'text-blue-600/80 dark:text-blue-300/80'
                      : 'text-zinc-500 dark:text-zinc-400'
                  }`}
                >
                  v{currentVer}
                  {shortSha && (
                    <span className="hidden md:inline font-mono opacity-80"> ({shortSha})</span>
                  )}
                </span>
                {isUpdating ? (
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-blue-600 text-white text-[10px] font-semibold">
                    Updating
                  </span>
                ) : hasUpdateAvailable ? (
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-blue-600 text-white text-[10px] font-semibold">
                    <span className="w-1.5 h-1.5 rounded-full bg-white" />
                    <span>Update Available</span>
                  </span>
                ) : null}
              </button>
            );
          })()}

          <button
            type="button"
            onClick={() => setSettingsModal({ open: true, tab: 'display' })}
            className="p-1.5 rounded-md border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-600 dark:text-zinc-300"
            title="Settings, Backup & AI Connections"
          >
            <Settings className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => setDarkMode((d) => !d)}
            className="p-1.5 rounded-md border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-600 dark:text-zinc-300"
            title={darkMode ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
          >
            {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
        </div>
      </header>

      {/* Main Workspace Split */}
      <div className="flex-1 flex overflow-hidden">
        <Sidebar
          collapsed={sidebarCollapsed}
          activeNav={activeNav}
          activeProjectId={activeProjectId}
          activeFolderId={activeFolderId}
          activeTagId={activeTagId}
          stats={stats}
          projects={projects}
          folders={folders}
          tags={tags}
          onSelectNav={handleSelectNav}
          onCreateProject={async (name) => {
            await api.createProject({ name });
            await refreshAll();
          }}
          onRenameProject={async (id, name) => {
            await api.updateProject(id, { name });
            await refreshAll();
          }}
          onToggleFavoriteProject={async (p) => {
            await api.updateProject(p.id, { is_favorite: !p.is_favorite });
            await refreshAll();
          }}
          onDeleteProject={async (id) => {
            await api.deleteProject(id);
            if (activeProjectId === id) handleSelectNav('all');
            else await refreshAll();
          }}
          onCreateFolder={async (name, parentId, projectId) => {
            await api.createFolder({ name, parent_id: parentId, project_id: projectId });
            await refreshAll();
          }}
          onRenameFolder={async (id, name) => {
            await api.updateFolder(id, { name });
            await refreshAll();
          }}
          onToggleFavoriteFolder={async (f) => {
            await api.updateFolder(f.id, { is_favorite: !f.is_favorite });
            await refreshAll();
          }}
          onDeleteFolder={async (id) => {
            await api.deleteFolder(id);
            if (activeFolderId === id) handleSelectNav('all');
            else await refreshAll();
          }}
          onUpdateAppearance={async (kind, id, patch) => {
            if (kind === 'project') await api.updateProject(id, patch);
            else if (kind === 'folder') await api.updateFolder(id, patch);
            else await api.updateTag(id, patch);
            await refreshAll();
          }}
        />

        {/* Active Main Panel */}
        <main className="flex-1 flex flex-col overflow-hidden">
          {actionError && (
            <div className="mx-6 mt-3 px-3 py-2 rounded-md border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/30 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-2">
              <span>{actionError}</span>
              <button
                type="button"
                onClick={() => setActionError(null)}
                className="text-red-500 hover:text-red-700"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {profileLoadState === 'loading' ? (
            <div className="flex-1 flex items-center justify-center p-6">
              <div className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Loading archive profile...</span>
              </div>
            </div>
          ) : profileLoadState === 'error' ? (
            <div className="flex-1 flex items-center justify-center p-6">
              <div className="max-w-md w-full rounded-lg border border-red-300 dark:border-red-900 bg-white dark:bg-[#12161F] p-6 space-y-3 text-center">
                <AlertTriangle className="w-6 h-6 text-red-600 mx-auto" />
                <h2 className="text-sm font-semibold">Unable to Load Archive Profile</h2>
                <p className="text-xs text-zinc-600 dark:text-zinc-300">
                  {profileLoadError || 'Could not verify the active workspace profile.'}
                </p>
                <div className="flex items-center justify-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => void refreshMetadata()}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Retry</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setProfileManagerModal({ open: true, tab: 'profiles' })}
                    className="px-4 py-2 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700"
                  >
                    Manage Profiles
                  </button>
                </div>
              </div>
            </div>
          ) : profileLoadState === 'empty' || !activeProfileId ? (
            <div className="flex-1 flex items-center justify-center p-6">
              <div className="max-w-md w-full rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] p-6 space-y-3 text-center">
                <Users className="w-6 h-6 text-blue-600 mx-auto" />
                <h2 className="text-sm font-semibold">No Archive Profiles Available</h2>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed">
                  Create a new workspace profile or restore an existing profile from a My GPT Archive Backup ZIP file.
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() =>
                      setQuickCreateProfile({ open: true, name: '', submitting: false, error: null })
                    }
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Create New Profile</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setProfileManagerModal({ open: true, tab: 'restore' })}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                  >
                    <FolderArchive className="w-3.5 h-3.5" />
                    <span>Restore Profile Backup (.zip)</span>
                  </button>
                </div>
              </div>
            </div>
          ) : readerState ? (
            <ConversationReader
              mode={readerState.mode}
              targetId={readerState.id}
              initialFocusMessageId={readerState.focusMessageId}
              initialEditMode={readerState.enterEditMode}
              projects={projects}
              folders={folders}
              settings={settings}
              onUpdateSettings={async (patch) => {
                await api.saveSettings(patch);
                await refreshMetadata();
              }}
              onBack={() => setReaderState(null)}
              onRefreshArchive={refreshAll}
              onOpenConversation={handleOpenConversation}
              onOpenExport={(scope, id) => setExportModal({ open: true, scope, id })}
              onSendToKnowledge={(convIds) => {
                setReaderState(null);
                setKnowledgeSeedIds(convIds);
                setActiveNav('knowledge');
              }}
              onSendToAssistant={(convIds) => {
                setReaderState(null);
                setAssistantSeedContext({ conversationIds: convIds, projectIds: [] });
                setActiveNav('assistant');
              }}
              onOpenMergeManager={(mergeId) => {
                setReaderState(null);
                setManageMergeId(mergeId);
                setActiveNav('merges');
              }}
            />
          ) : activeNav === 'merges' ? (
            <MergesView
              merges={merges}
              trueMerges={trueMerges}
              allConversations={allNonTrashedConversations}
              initialSelectedMergeId={manageMergeId}
              onRefresh={refreshAll}
              onOpenMergeReader={handleOpenMergeReader}
              onOpenConversation={handleOpenConversation}
              onOpenExport={(scope, id) => setExportModal({ open: true, scope, id })}
              onStartMergeModal={(ids) => setMergeModalState({ open: true, ids })}
            />
          ) : activeNav === 'notes' ? (
            <NotesView
              projects={projects}
              folders={folders}
              onRefreshStats={refreshMetadata}
              onOpenConversation={handleOpenConversation}
            />
          ) : activeNav === 'knowledge' ? (
            <KnowledgeView
              conversations={allNonTrashedConversations}
              projects={projects}
              stats={stats}
              settings={settings}
              initialConversationIds={knowledgeSeedIds}
              onClearInitialIds={() => setKnowledgeSeedIds([])}
              onRefreshStats={refreshMetadata}
              onOpenConversation={handleOpenConversation}
              onOpenAiSettings={() => setSettingsModal({ open: true, tab: 'ai' })}
            />
          ) : activeNav === 'title_sort' ? (
            <TitleMatchSortView
              activeProfileId={activeProfileId}
              projects={projects}
              initialConversationIds={titleSortSeedIds}
              onClearInitialIds={() => setTitleSortSeedIds([])}
              onRefreshAll={refreshAll}
              onOpenConversation={handleOpenConversation}
            />
          ) : activeNav === 'sort_chats' ? (
            <SortChatsView
              activeProfileId={activeProfileId}
              projects={projects}
              stats={stats}
              settings={settings}
              initialConversationIds={sortSeedIds}
              onClearInitialIds={() => setSortSeedIds([])}
              onRefreshAll={refreshAll}
              onOpenConversation={handleOpenConversation}
              onOpenAiSettings={() => setSettingsModal({ open: true, tab: 'ai' })}
            />
          ) : activeNav === 'assistant' ? (
            <AssistantView
              activeProfileId={activeProfileId}
              projects={projects}
              conversations={allNonTrashedConversations}
              stats={stats}
              settings={settings}
              initialContext={assistantSeedContext}
              onClearInitialContext={() => setAssistantSeedContext(null)}
              onRefreshAll={refreshAll}
              onOpenConversation={handleOpenConversation}
              onOpenAiSettings={() => setSettingsModal({ open: true, tab: 'ai' })}
            />
          ) : activeNav === 'search' ? (
            <SearchView
              query={searchQuery}
              projects={projects}
              folders={folders}
              onQueryChange={setSearchQuery}
              onOpenConversation={handleOpenConversation}
              onOpenNotes={() => handleSelectNav('notes')}
              onOpenKnowledge={() => handleSelectNav('knowledge')}
            />
          ) : (
            <ConversationListView
              key={activeProfileId}
              activeProfileId={activeProfileId}
              activeNav={activeNav}
              activeProjectId={activeProjectId}
              activeFolderId={activeFolderId}
              activeTagId={activeTagId}
              viewTitle={viewTitle}
              stats={stats}
              projects={projects}
              folders={folders}
              tags={tags}
              refreshToken={refreshToken}
              selectedIds={selectedIds}
              onSelectedIdsChange={setSelectedIds}
              onOpenConversation={handleOpenConversation}
              onOpenImport={() => setImportOpen(true)}
              onOpenExport={(scope, id) => setExportModal({ open: true, scope, id })}
              onOpenNewInternal={() => setNewConvModal({ open: true, title: '', prompt: '' })}
              onOpenQuickMerge={() =>
                setMergeModalState({
                  open: true,
                  ids: Array.from(selectedIds),
                })
              }
              onSendToKnowledge={(ids) => {
                setKnowledgeSeedIds(ids);
                setActiveNav('knowledge');
              }}
              onSendToTitleSort={(ids) => {
                setTitleSortSeedIds(ids);
                setActiveNav('title_sort');
              }}
              onSendToSortChats={(ids) => {
                setSortSeedIds(ids);
                setActiveNav('sort_chats');
              }}
              onSendToAssistant={(ids) => {
                setAssistantSeedContext({
                  conversationIds: ids,
                  projectIds: activeNav === 'project' && activeProjectId ? [activeProjectId] : [],
                });
                setActiveNav('assistant');
              }}
              onOpenConfirmDelete={(ids) => setConfirmDeleteIds(ids)}
              onRefreshAll={refreshAll}
            />
          )}
        </main>
      </div>

      {/* Modals */}
      <ImportModal
        open={importOpen}
        activeProfileName={activeProfile?.name || stats?.profile_name}
        projects={projects}
        folders={folders}
        onClose={() => setImportOpen(false)}
        onImported={refreshAll}
      />

      <ExportModal
        open={exportModal.open}
        initialScope={exportModal.scope}
        initialId={exportModal.id}
        selectedIds={Array.from(selectedIds)}
        projects={projects}
        folders={folders}
        merges={merges}
        onClose={() => setExportModal({ open: false, scope: 'archive' })}
      />

      <SettingsModal
        open={settingsModal.open}
        initialTab={settingsModal.tab}
        stats={stats}
        settings={settings}
        activeProfileId={activeProfileId}
        activeProfileName={activeProfile?.name || stats?.profile_name}
        onClose={() => {
          setSettingsModal((prev) => ({ ...prev, open: false }));
          void refreshCachedUpdateStatus();
        }}
        onSaveSettings={async (next) => {
          await api.saveSettings(next);
          await refreshMetadata();
        }}
        onRestored={refreshAll}
        onOpenProfileRestore={() => setProfileManagerModal({ open: true, tab: 'restore' })}
        onUpdateOverviewChange={setUpdateOverview}
      />

      <ProfileManagerModal
        open={profileManagerModal.open}
        initialTab={profileManagerModal.tab}
        activeProfileId={activeProfileId}
        profiles={profiles}
        onClose={() => setProfileManagerModal((prev) => ({ ...prev, open: false }))}
        onSwitchProfile={handleSwitchProfile}
        onRefreshProfiles={refreshProfiles}
      />

      {/* Quick Create New Profile Modal */}
      {quickCreateProfile.open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (!quickCreateProfile.name.trim()) return;
              setQuickCreateProfile((prev) => ({ ...prev, submitting: true, error: null }));
              try {
                const res = await api.createProfile(quickCreateProfile.name.trim());
                setQuickCreateProfile({ open: false, name: '', submitting: false, error: null });
                await handleSwitchProfile(res.profile.id);
              } catch (err) {
                setQuickCreateProfile((prev) => ({
                  ...prev,
                  submitting: false,
                  error: err instanceof Error ? err.message : 'Failed to create profile.',
                }));
              }
            }}
            className="w-full max-w-md rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] p-5 space-y-3 shadow-xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">Create New Archive Profile</h3>
              <button
                type="button"
                onClick={() =>
                  setQuickCreateProfile({ open: false, name: '', submitting: false, error: null })
                }
                className="text-zinc-400 hover:text-zinc-600"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Creates a completely isolated workspace with its own SQLite database, attachments, projects, folders, tags, and settings.
            </p>
            {quickCreateProfile.error && (
              <div className="p-2.5 rounded border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-xs text-red-700 dark:text-red-300">
                {quickCreateProfile.error}
              </div>
            )}
            <input
              autoFocus
              required
              value={quickCreateProfile.name}
              onChange={(e) =>
                setQuickCreateProfile((prev) => ({ ...prev, name: e.target.value }))
              }
              placeholder="Profile name (e.g. Work, Personal, Creative)..."
              className="w-full px-3 py-2 text-sm rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
            />
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() =>
                  setQuickCreateProfile({ open: false, name: '', submitting: false, error: null })
                }
                className="px-3 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={quickCreateProfile.submitting || !quickCreateProfile.name.trim()}
                className="px-4 py-1.5 text-xs font-medium rounded bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {quickCreateProfile.submitting ? 'Creating...' : 'Create & Switch Here'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Merge Conversations Modal (Virtual Merge or True Merge) */}
      <MergeConversationsModal
        open={mergeModalState.open}
        selectedIds={mergeModalState.ids}
        knownConversations={allNonTrashedConversations}
        projects={projects}
        folders={folders}
        onClose={() => setMergeModalState({ open: false, ids: [] })}
        onVirtualMerged={async (mergeId) => {
          setMergeModalState({ open: false, ids: [] });
          setSelectedIds(new Set());
          await refreshAll();
          handleOpenMergeReader(mergeId);
        }}
        onTrueMerged={async (mergedConversationId) => {
          setMergeModalState({ open: false, ids: [] });
          setSelectedIds(new Set());
          await refreshAll();
          handleOpenConversation(mergedConversationId);
        }}
      />

      {/* New Internal Conversation Modal */}
      {newConvModal.open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <form
            onSubmit={handleCreateInternalConversation}
            className="w-full max-w-md rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] p-5 space-y-3 shadow-xl"
          >
            <h3 className="text-sm font-semibold">New Internal Editable Conversation</h3>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Creates an editable record inside your archive (distinct from read-only imported external chats).
            </p>
            <input
              autoFocus
              required
              value={newConvModal.title}
              onChange={(e) => setNewConvModal({ ...newConvModal, title: e.target.value })}
              placeholder="Conversation title..."
              className="w-full px-3 py-2 text-sm rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
            />
            <textarea
              rows={4}
              value={newConvModal.prompt}
              onChange={(e) => setNewConvModal({ ...newConvModal, prompt: e.target.value })}
              placeholder="Initial message (optional)..."
              className="w-full px-3 py-2 text-sm rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setNewConvModal({ open: false, title: '', prompt: '' })}
                className="px-3 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-4 py-1.5 text-xs font-medium rounded bg-blue-600 text-white hover:bg-blue-700"
              >
                Create
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Permanent Delete Confirmation Modal */}
      {confirmDeleteIds && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-lg border border-red-300 dark:border-red-900 bg-white dark:bg-[#12161F] p-5 space-y-3 shadow-xl">
            <h3 className="text-sm font-semibold text-red-600 dark:text-red-400">
              Permanently Delete {confirmDeleteIds.length} Conversation(s)?
            </h3>
            <p className="text-xs text-zinc-600 dark:text-zinc-300">
              This will permanently erase the selected conversation(s), their messages, raw JSON data, and attached files from your local SQLite database. This cannot be undone.
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmDeleteIds(null)}
                className="px-3 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={async () => {
                  try {
                    await api.bulkConversations(confirmDeleteIds, 'permanent_delete', { confirm: true });
                    setConfirmDeleteIds(null);
                    setSelectedIds(new Set());
                    await refreshAll();
                  } catch (err) {
                    setConfirmDeleteIds(null);
                    setActionError(err instanceof Error ? err.message : 'Failed to permanently delete conversations.');
                  }
                }}
                className="px-4 py-1.5 text-xs font-medium rounded bg-red-600 text-white hover:bg-red-700"
              >
                Delete Permanently
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
