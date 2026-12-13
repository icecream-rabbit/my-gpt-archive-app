import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  BookOpen,
  Bot,
  Calendar,
  CheckSquare,
  Download,
  Filter,
  Folder as FolderIcon,
  FolderMinus,
  FolderSync,
  GitMerge,
  Inbox,
  Layers,
  ListChecks,
  MessageSquarePlus,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Star,
  Tag as TagIcon,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatDate, formatSourceLabel, splitHighlightExcerpt } from '../lib/format';
import type { NavSection } from './Sidebar';
import type { ArchiveStats, ConversationSummary, Folder, Project, Tag } from '../types/archive';

export type OrganizationFilter =
  | 'all'
  | 'uncategorized'
  | 'in_projects'
  | 'in_folders'
  | 'favorites'
  | 'archived';

export type ArchivedFilterMode = 'exclude' | 'include' | 'only';

export interface ConversationFilterParams {
  view: string;
  org?: string;
  archived?: ArchivedFilterMode;
  favorite?: string;
  q?: string;
  projectId?: string | null;
  folderId?: string | null;
  source?: string;
  tagId?: string | null;
  dateFrom?: number;
  dateTo?: number;
  importFrom?: number;
  importTo?: number;
  sortBy: 'updated_at' | 'created_at' | 'imported_at' | 'title';
  sortDir: 'desc' | 'asc';
}

interface PendingBulkConfirm {
  action:
    | 'move_project'
    | 'move_folder'
    | 'clear_organization'
    | 'add_tags'
    | 'archive'
    | 'unarchive'
    | 'favorite'
    | 'unfavorite'
    | 'trash'
    | 'restore';
  title: string;
  description: string;
  confirmLabel: string;
  tone?: 'primary' | 'danger';
  project_id?: string | null;
  folder_id?: string | null;
  tag_names?: string[];
}

interface ConversationListViewProps {
  activeProfileId: string;
  activeNav: NavSection;
  activeProjectId: string | null;
  activeFolderId: string | null;
  activeTagId: string | null;
  viewTitle: string;
  stats: ArchiveStats | null;
  projects: Project[];
  folders: Folder[];
  tags: Tag[];
  refreshToken: number;
  selectedIds: Set<string>;
  onSelectedIdsChange: React.Dispatch<React.SetStateAction<Set<string>>>;
  onOpenConversation: (
    id: string,
    focusMessageId?: string | null,
    options?: { enterEditMode?: boolean }
  ) => void;
  onOpenImport: () => void;
  onOpenExport: (scope: 'project' | 'folder' | 'selected', id?: string) => void;
  onOpenNewInternal: () => void;
  onOpenQuickMerge: () => void;
  onSendToKnowledge: (ids: string[]) => void;
  onSendToTitleSort?: (ids: string[]) => void;
  onSendToSortChats?: (ids: string[]) => void;
  onSendToAssistant?: (ids: string[]) => void;
  onOpenConfirmDelete: (ids: string[]) => void;
  onRefreshAll: () => Promise<void>;
}

const PAGE_SIZE = 100;

export const ConversationListView: React.FC<ConversationListViewProps> = ({
  activeProfileId,
  activeNav,
  activeProjectId,
  activeFolderId,
  activeTagId,
  viewTitle,
  stats,
  projects,
  folders,
  tags,
  refreshToken,
  selectedIds,
  onSelectedIdsChange,
  onOpenConversation,
  onOpenImport,
  onOpenExport,
  onOpenNewInternal,
  onOpenQuickMerge,
  onSendToKnowledge,
  onSendToTitleSort,
  onSendToSortChats,
  onSendToAssistant,
  onOpenConfirmDelete,
  onRefreshAll,
}) => {
  // Filter & search state
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [orgFilter, setOrgFilter] = useState<OrganizationFilter>('all');
  const [projectFilter, setProjectFilter] = useState('');
  const [folderFilter, setFolderFilter] = useState('');
  const [sourceFilter, setSourceFilter] = useState('');
  const [tagFilter, setTagFilter] = useState('');
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [archivedMode, setArchivedMode] = useState<ArchivedFilterMode>('exclude');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [importFrom, setImportFrom] = useState('');
  const [importTo, setImportTo] = useState('');
  const [sortBy, setSortBy] = useState<'updated_at' | 'created_at' | 'imported_at' | 'title'>('updated_at');
  const [sortDir, setSortDir] = useState<'desc' | 'asc'>('desc');
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(false);

  // List data & pagination state
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [totalMatching, setTotalMatching] = useState(0);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selectingAllFiltered, setSelectingAllFiltered] = useState(false);
  const [dbSources, setDbSources] = useState<Array<{ source: string; count: number }>>([]);
  const fetchSeqRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  // Bulk confirmation & bulk tag modal state
  const [pendingBulk, setPendingBulk] = useState<PendingBulkConfirm | null>(null);
  const [bulkApplying, setBulkApplying] = useState(false);
  const [bulkTagModalOpen, setBulkTagModalOpen] = useState(false);
  const [bulkTagInput, setBulkTagInput] = useState('');
  const [bulkTagSelectedExisting, setBulkTagSelectedExisting] = useState<string[]>([]);

  // Sync local filter controls whenever the sidebar nav selection changes
  useEffect(() => {
    setSearchInput('');
    setDebouncedQuery('');
    setSourceFilter('');
    setDateFrom('');
    setDateTo('');
    setImportFrom('');
    setImportTo('');

    if (activeNav === 'uncategorized') {
      setOrgFilter('uncategorized');
      setProjectFilter('');
      setFolderFilter('');
      setTagFilter('');
      setFavoriteOnly(false);
      setArchivedMode('exclude');
    } else if (activeNav === 'favorites') {
      setOrgFilter('favorites');
      setProjectFilter('');
      setFolderFilter('');
      setTagFilter('');
      setFavoriteOnly(true);
      setArchivedMode('include');
    } else if (activeNav === 'archived') {
      setOrgFilter('archived');
      setProjectFilter('');
      setFolderFilter('');
      setTagFilter('');
      setFavoriteOnly(false);
      setArchivedMode('only');
    } else if (activeNav === 'project') {
      setOrgFilter('all');
      setProjectFilter(activeProjectId || '');
      setFolderFilter('');
      setTagFilter('');
      setFavoriteOnly(false);
      setArchivedMode('include');
    } else if (activeNav === 'folder') {
      setOrgFilter('all');
      setProjectFilter('');
      setFolderFilter(activeFolderId || '');
      setTagFilter('');
      setFavoriteOnly(false);
      setArchivedMode('include');
    } else if (activeNav === 'tag') {
      setOrgFilter('all');
      setProjectFilter('');
      setFolderFilter('');
      setTagFilter(activeTagId || '');
      setFavoriteOnly(false);
      setArchivedMode('include');
    } else {
      setOrgFilter('all');
      setProjectFilter('');
      setFolderFilter('');
      setTagFilter('');
      setFavoriteOnly(false);
      setArchivedMode('exclude');
    }
  }, [activeNav, activeProjectId, activeFolderId, activeTagId]);

  // Debounce search query
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
    }, 180);
    return () => clearTimeout(timer);
  }, [searchInput]);

  // Load distinct source platforms from DB
  useEffect(() => {
    if (!activeProfileId) {
      setDbSources([]);
      return;
    }
    api
      .listConversationSources()
      .then((res) => setDbSources(res.sources))
      .catch(() => setDbSources([]));
  }, [activeProfileId, refreshToken]);

  // Build hierarchical folder labels from DB folders
  const folderOptions = useMemo(() => {
    const result: Array<{ id: string; label: string; name: string }> = [];
    const visit = (parentId: string | null, depth: number) => {
      const children = folders.filter((f) => (f.parent_id || null) === parentId);
      for (const f of children) {
        const prefix = depth > 0 ? `${'— '.repeat(depth)}` : '';
        result.push({ id: f.id, label: `${prefix}${f.name}`, name: f.name });
        visit(f.id, depth + 1);
      }
    };
    visit(null, 0);
    // Include any orphaned folders just in case
    for (const f of folders) {
      if (!result.some((r) => r.id === f.id)) {
        result.push({ id: f.id, label: f.name, name: f.name });
      }
    }
    return result;
  }, [folders]);

  const filterParams: ConversationFilterParams = useMemo(() => {
    const isTrashed = activeNav === 'trashed';
    const effectiveArchived: ArchivedFilterMode =
      orgFilter === 'archived' ? 'only' : archivedMode;

    return {
      view: isTrashed ? 'trashed' : orgFilter,
      org: isTrashed ? undefined : orgFilter,
      archived: isTrashed ? undefined : effectiveArchived,
      favorite: !isTrashed && (favoriteOnly || orgFilter === 'favorites') ? '1' : undefined,
      q: debouncedQuery || undefined,
      projectId: projectFilter || undefined,
      folderId: folderFilter || undefined,
      source: sourceFilter || undefined,
      tagId: tagFilter || undefined,
      dateFrom: dateFrom ? new Date(`${dateFrom}T00:00:00`).getTime() : undefined,
      dateTo: dateTo ? new Date(`${dateTo}T23:59:59.999`).getTime() : undefined,
      importFrom: importFrom ? new Date(`${importFrom}T00:00:00`).getTime() : undefined,
      importTo: importTo ? new Date(`${importTo}T23:59:59.999`).getTime() : undefined,
      sortBy,
      sortDir,
    };
  }, [
    activeNav,
    orgFilter,
    archivedMode,
    favoriteOnly,
    debouncedQuery,
    projectFilter,
    folderFilter,
    sourceFilter,
    tagFilter,
    dateFrom,
    dateTo,
    importFrom,
    importTo,
    sortBy,
    sortDir,
  ]);

  const fetchConversationsPage = async (offset: number, append: boolean) => {
    if (!activeProfileId) {
      setConversations([]);
      setTotalMatching(0);
      setListError(null);
      setLoadingList(false);
      setLoadingMore(false);
      return;
    }

    if (!append && abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    const controller = new AbortController();
    if (!append) {
      abortControllerRef.current = controller;
    }
    const seq = ++fetchSeqRef.current;

    setListError(null);
    if (append) setLoadingMore(true);
    else setLoadingList(true);

    try {
      const res = await api.listConversations(
        {
          ...filterParams,
          limit: PAGE_SIZE,
          offset,
        },
        { signal: controller.signal }
      );
      if (seq !== fetchSeqRef.current) return;
      setTotalMatching(res.total);
      setConversations((prev) => (append ? [...prev, ...res.items] : res.items));
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      if (seq !== fetchSeqRef.current) return;
      if (!append) {
        setConversations([]);
        setTotalMatching(0);
      }
      setListError(err instanceof Error ? err.message : 'Failed to load conversations.');
    } finally {
      if (seq === fetchSeqRef.current) {
        setLoadingList(false);
        setLoadingMore(false);
      }
    }
  };

  useEffect(() => {
    setConversations([]);
    setTotalMatching(0);
    setListError(null);
  }, [activeProfileId]);

  useEffect(() => {
    void fetchConversationsPage(0, false);
    return () => {
      abortControllerRef.current?.abort();
    };
  }, [activeProfileId, filterParams, refreshToken]);

  const handleSelectAllFiltered = async () => {
    if (!activeProfileId) return;
    setSelectingAllFiltered(true);
    setListError(null);
    try {
      const res = await api.getConversationIds(
        filterParams as unknown as Record<string, string | number | undefined | null>
      );
      onSelectedIdsChange(new Set(res.ids));
    } catch (err) {
      setListError(err instanceof Error ? err.message : 'Failed to select filtered conversations.');
    } finally {
      setSelectingAllFiltered(false);
    }
  };

  const handleOrgFilterChange = (nextOrg: OrganizationFilter) => {
    setOrgFilter(nextOrg);
    if (nextOrg === 'uncategorized') {
      setProjectFilter('');
      setFolderFilter('');
    }
    if (nextOrg === 'favorites') {
      setFavoriteOnly(true);
      if (archivedMode === 'only') setArchivedMode('include');
    } else if (nextOrg === 'archived') {
      setArchivedMode('only');
    } else {
      if (archivedMode === 'only') setArchivedMode('exclude');
      if (activeNav !== 'favorites') {
        setFavoriteOnly(false);
      }
    }
  };

  const handleProjectFilterChange = (nextProjectId: string) => {
    setProjectFilter(nextProjectId);
    if (nextProjectId && orgFilter === 'uncategorized') {
      setOrgFilter('all');
    }
  };

  const handleFolderFilterChange = (nextFolderId: string) => {
    setFolderFilter(nextFolderId);
    if (nextFolderId && orgFilter === 'uncategorized') {
      setOrgFilter('all');
    }
  };

  const handleResetFilters = () => {
    setSearchInput('');
    setDebouncedQuery('');
    setSourceFilter('');
    setDateFrom('');
    setDateTo('');
    setImportFrom('');
    setImportTo('');

    if (activeNav === 'trashed') {
      return;
    }
    if (activeNav === 'uncategorized') {
      setOrgFilter('uncategorized');
      setProjectFilter('');
      setFolderFilter('');
      setTagFilter('');
      setFavoriteOnly(false);
      setArchivedMode('exclude');
    } else if (activeNav === 'favorites') {
      setOrgFilter('favorites');
      setProjectFilter('');
      setFolderFilter('');
      setTagFilter('');
      setFavoriteOnly(true);
      setArchivedMode('include');
    } else if (activeNav === 'archived') {
      setOrgFilter('archived');
      setProjectFilter('');
      setFolderFilter('');
      setTagFilter('');
      setFavoriteOnly(false);
      setArchivedMode('only');
    } else if (activeNav === 'project') {
      setOrgFilter('all');
      setProjectFilter(activeProjectId || '');
      setFolderFilter('');
      setTagFilter('');
      setFavoriteOnly(false);
      setArchivedMode('include');
    } else if (activeNav === 'folder') {
      setOrgFilter('all');
      setProjectFilter('');
      setFolderFilter(activeFolderId || '');
      setTagFilter('');
      setFavoriteOnly(false);
      setArchivedMode('include');
    } else if (activeNav === 'tag') {
      setOrgFilter('all');
      setProjectFilter('');
      setFolderFilter('');
      setTagFilter(activeTagId || '');
      setFavoriteOnly(false);
      setArchivedMode('include');
    } else {
      setOrgFilter('all');
      setProjectFilter('');
      setFolderFilter('');
      setTagFilter('');
      setFavoriteOnly(false);
      setArchivedMode('exclude');
    }
  };

  // Active filter summary chips
  const activeFilterChips = useMemo(() => {
    const chips: Array<{ key: string; label: string; onClear: () => void }> = [];
    if (debouncedQuery) {
      chips.push({
        key: 'q',
        label: `Search: "${debouncedQuery}"`,
        onClear: () => {
          setSearchInput('');
          setDebouncedQuery('');
        },
      });
    }
    if (activeNav !== 'trashed' && orgFilter !== 'all') {
      const labels: Record<OrganizationFilter, string> = {
        all: 'All Conversations',
        uncategorized: 'Uncategorized',
        in_projects: 'In Projects',
        in_folders: 'In Folders',
        favorites: 'Favorites',
        archived: 'Archived',
      };
      chips.push({
        key: 'org',
        label: `View: ${labels[orgFilter]}`,
        onClear: () => handleOrgFilterChange('all'),
      });
    }
    if (projectFilter) {
      const pName = projects.find((p) => p.id === projectFilter)?.name || 'Selected Project';
      chips.push({
        key: 'project',
        label: `Project: ${pName}`,
        onClear: () => setProjectFilter(''),
      });
    }
    if (folderFilter) {
      const fName = folders.find((f) => f.id === folderFilter)?.name || 'Selected Folder';
      chips.push({
        key: 'folder',
        label: `Folder: ${fName}`,
        onClear: () => setFolderFilter(''),
      });
    }
    if (sourceFilter) {
      chips.push({
        key: 'source',
        label: `Source: ${formatSourceLabel(sourceFilter)}`,
        onClear: () => setSourceFilter(''),
      });
    }
    if (tagFilter) {
      const tName = tags.find((t) => t.id === tagFilter)?.name || 'Tag';
      chips.push({
        key: 'tag',
        label: `Tag: #${tName}`,
        onClear: () => setTagFilter(''),
      });
    }
    if (favoriteOnly && orgFilter !== 'favorites') {
      chips.push({
        key: 'fav',
        label: 'Favorites only',
        onClear: () => setFavoriteOnly(false),
      });
    }
    if (activeNav !== 'trashed' && orgFilter !== 'archived' && archivedMode !== 'exclude') {
      chips.push({
        key: 'archived',
        label: archivedMode === 'only' ? 'Archived only' : 'Including archived',
        onClear: () => setArchivedMode('exclude'),
      });
    }
    if (dateFrom || dateTo) {
      chips.push({
        key: 'convDate',
        label: `Conversation date: ${dateFrom || '...'} to ${dateTo || '...'}`,
        onClear: () => {
          setDateFrom('');
          setDateTo('');
        },
      });
    }
    if (importFrom || importTo) {
      chips.push({
        key: 'importDate',
        label: `Import date: ${importFrom || '...'} to ${importTo || '...'}`,
        onClear: () => {
          setImportFrom('');
          setImportTo('');
        },
      });
    }
    return chips;
  }, [
    debouncedQuery,
    activeNav,
    orgFilter,
    projectFilter,
    folderFilter,
    sourceFilter,
    tagFilter,
    favoriteOnly,
    archivedMode,
    dateFrom,
    dateTo,
    importFrom,
    importTo,
    projects,
    folders,
    tags,
  ]);

  const hasAnyNonDefaultFilter =
    activeFilterChips.length > 0 &&
    !(
      activeFilterChips.length === 1 &&
      ((activeNav === 'uncategorized' && orgFilter === 'uncategorized') ||
        (activeNav === 'favorites' && orgFilter === 'favorites') ||
        (activeNav === 'archived' && orgFilter === 'archived') ||
        (activeNav === 'project' && projectFilter === activeProjectId) ||
        (activeNav === 'folder' && folderFilter === activeFolderId) ||
        (activeNav === 'tag' && tagFilter === activeTagId))
    );

  const hasAnyActiveFilter = activeFilterChips.length > 0;

  const allShownSelected =
    conversations.length > 0 && conversations.every((c) => selectedIds.has(c.id));

  const executePendingBulk = async () => {
    if (!pendingBulk) return;
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;

    setBulkApplying(true);
    setListError(null);
    try {
      await api.bulkConversations(ids, pendingBulk.action, {
        project_id: pendingBulk.project_id,
        folder_id: pendingBulk.folder_id,
        tag_names: pendingBulk.tag_names,
      });
      setPendingBulk(null);
      onSelectedIdsChange(new Set());
      await onRefreshAll();
    } catch (err) {
      setPendingBulk(null);
      setListError(err instanceof Error ? err.message : 'Bulk action failed.');
    } finally {
      setBulkApplying(false);
    }
  };

  const openBulkTagConfirmation = (e: React.FormEvent) => {
    e.preventDefault();
    const typed = bulkTagInput
      .split(',')
      .map((s) => s.trim().replace(/^#+/, ''))
      .filter(Boolean);
    const combined = Array.from(new Set([...bulkTagSelectedExisting, ...typed]));
    if (combined.length === 0) return;

    const count = selectedIds.size;
    setBulkTagModalOpen(false);
    setPendingBulk({
      action: 'add_tags',
      tag_names: combined,
      title: `Assign ${combined.length} Tag${combined.length === 1 ? '' : 's'} to ${count} Conversation${count === 1 ? '' : 's'}?`,
      description: `Add ${combined.map((t) => `#${t}`).join(', ')} to the ${count} selected conversation${count === 1 ? '' : 's'}. Existing tags, projects, and folders will remain unchanged.`,
      confirmLabel: 'Assign Tags',
      tone: 'primary',
    });
  };

  const renderOrganizationBadge = (conv: ConversationSummary) => {
    const hasProject = Boolean(conv.project_id);
    const hasFolder = Boolean(conv.folder_id);

    if (!hasProject && !hasFolder) {
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-amber-300/70 dark:border-amber-700/60 bg-amber-50/80 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300 font-medium">
          <Inbox className="w-3 h-3 shrink-0" />
          <span>Uncategorized</span>
        </span>
      );
    }

    if (hasProject && hasFolder) {
      return (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-zinc-700 dark:text-zinc-200">
            <span
              className="w-2 h-2 rounded-full shrink-0"
              style={{ backgroundColor: conv.project_color || '#2563EB' }}
            />
            <span>Project: {conv.project_name || 'Assigned'}</span>
          </span>
          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-zinc-700 dark:text-zinc-200">
            <FolderIcon className="w-3 h-3 shrink-0 text-zinc-500" />
            <span>Folder: {conv.folder_name || 'Assigned'}</span>
          </span>
        </span>
      );
    }

    if (hasProject) {
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-zinc-700 dark:text-zinc-200">
          <span
            className="w-2 h-2 rounded-full shrink-0"
            style={{ backgroundColor: conv.project_color || '#2563EB' }}
          />
          <span>Project: {conv.project_name || 'Assigned'}</span>
        </span>
      );
    }

    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-zinc-700 dark:text-zinc-200">
        <FolderIcon className="w-3 h-3 shrink-0 text-zinc-500" />
        <span>Folder: {conv.folder_name || 'Assigned'}</span>
      </span>
    );
  };

  const renderMatchLabel = (conv: ConversationSummary) => {
    if (!conv.match_in) return null;
    if (conv.match_in === 'message') {
      if (conv.match_role === 'user') return 'Matched in User message';
      if (conv.match_role === 'assistant') return 'Matched in Assistant message';
      if (conv.match_role === 'system') return 'Matched in System message';
      if (conv.match_role === 'developer') return 'Matched in Developer message';
      if (conv.match_role === 'tool') return 'Matched in Tool output';
      return 'Matched in message';
    }
    if (conv.match_in === 'title') return 'Matched in Title';
    if (conv.match_in === 'project') return 'Matched in Project name';
    if (conv.match_in === 'folder') return 'Matched in Folder name';
    if (conv.match_in === 'tag') return 'Matched in Tag';
    return 'Match';
  };

  const availableSources = useMemo(() => {
    const knownOrder = [
      'chatgpt',
      'claude',
      'gemini',
      'html',
      'json',
      'markdown',
      'text',
      'csv',
      'pdf',
      'docx',
      'internal',
    ];
    const map = new Map<string, number>();
    for (const s of dbSources) {
      map.set(s.source.toLowerCase(), s.count);
    }
    const list: Array<{ value: string; label: string; count?: number }> = [];
    for (const s of dbSources) {
      list.push({
        value: s.source,
        label: `${formatSourceLabel(s.source)} (${s.count})`,
        count: s.count,
      });
    }
    if (list.length === 0) {
      for (const k of knownOrder) {
        list.push({ value: k, label: formatSourceLabel(k) });
      }
    }
    return list;
  }, [dbSources]);

  const advancedFilterActiveCount =
    (dateFrom || dateTo ? 1 : 0) + (importFrom || importTo ? 1 : 0);

  return (
    <div className="flex-1 flex flex-col overflow-hidden">
      {/* List Header + Search + Filters */}
      <div className="shrink-0 border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] px-6 py-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-base font-semibold">{viewTitle}</h1>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 tabular-nums mt-0.5">
              {loadingList
                ? 'Loading conversations...'
                : conversations.length < totalMatching
                ? `Showing ${conversations.length} of ${totalMatching} matching conversation${totalMatching === 1 ? '' : 's'}`
                : `${totalMatching} matching conversation${totalMatching === 1 ? '' : 's'}`}
              {stats ? ` · ${stats.total_messages.toLocaleString()} total archived messages` : ''}
            </p>
          </div>

          <div className="flex items-center gap-2">
            {activeNav === 'uncategorized' && onSendToTitleSort && (
              <button
                type="button"
                onClick={() => onSendToTitleSort([])}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-emerald-600/40 bg-emerald-600/10 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-600/20 whitespace-nowrap"
              >
                <ListChecks className="w-3.5 h-3.5" />
                <span>Title Match Sort</span>
              </button>
            )}
            {activeNav === 'uncategorized' && onSendToSortChats && (
              <button
                type="button"
                onClick={() => onSendToSortChats([])}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 whitespace-nowrap"
              >
                <FolderSync className="w-3.5 h-3.5" />
                <span>Context AI Sort</span>
              </button>
            )}
            <button
              type="button"
              onClick={onOpenNewInternal}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap"
            >
              <MessageSquarePlus className="w-3.5 h-3.5" />
              <span>New Internal Note Chat</span>
            </button>
            {activeNav === 'project' && activeProjectId && (
              <button
                type="button"
                onClick={() => onOpenExport('project', activeProjectId)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export Project</span>
              </button>
            )}
            {activeNav === 'folder' && activeFolderId && (
              <button
                type="button"
                onClick={() => onOpenExport('folder', activeFolderId)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export Folder</span>
              </button>
            )}
          </div>
        </div>

        {/* Search Bar + Primary Organization Selector + Sort */}
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <div className="flex-1 min-w-[240px] flex items-center gap-2 px-3 py-1.5 rounded-md border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 focus-within:border-blue-500">
            <Search className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search titles, user/assistant messages, projects, folders, tags..."
              aria-label="Search conversations"
              className="w-full text-xs bg-transparent outline-none text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400"
            />
            {searchInput && (
              <button
                type="button"
                onClick={() => {
                  setSearchInput('');
                  setDebouncedQuery('');
                }}
                className="text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-200"
                title="Clear search"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {activeNav !== 'trashed' && (
            <div className="flex items-center gap-1.5">
              <Filter className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
              <select
                value={orgFilter}
                onChange={(e) => handleOrgFilterChange(e.target.value as OrganizationFilter)}
                aria-label="Organization filter"
                className="px-2.5 py-1.5 rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 font-medium"
              >
                <option value="all">All Conversations</option>
                <option value="uncategorized">Uncategorized (No Project / Folder)</option>
                <option value="in_projects">In Projects</option>
                <option value="in_folders">In Folders</option>
                <option value="favorites">Favorites</option>
                <option value="archived">Archived</option>
              </select>
            </div>
          )}

          <div className="flex items-center gap-1.5">
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
              aria-label="Sort conversations by"
              className="px-2.5 py-1.5 rounded-md border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
            >
              <option value="updated_at">Sort: Last Updated</option>
              <option value="created_at">Sort: Conversation Date</option>
              <option value="imported_at">Sort: Import Date</option>
              <option value="title">Sort: Title</option>
            </select>
            <button
              type="button"
              onClick={() => setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'))}
              className="px-2.5 py-1.5 rounded-md border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap"
            >
              {sortBy === 'title'
                ? sortDir === 'asc'
                  ? 'A – Z'
                  : 'Z – A'
                : sortDir === 'desc'
                ? 'Newest First'
                : 'Oldest First'}
            </button>
          </div>
        </div>

        {/* Secondary Filter Bar: Select All, Project, Folder, Source, Tag, Status, Date Toggle */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-zinc-200 dark:border-zinc-700 cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-800/60">
              <input
                type="checkbox"
                checked={allShownSelected}
                onChange={() => {
                  if (allShownSelected) onSelectedIdsChange(new Set());
                  else onSelectedIdsChange(new Set(conversations.map((c) => c.id)));
                }}
              />
              <span>Select All</span>
            </label>

            {totalMatching > conversations.length && (
              <button
                type="button"
                disabled={selectingAllFiltered}
                onClick={handleSelectAllFiltered}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-blue-200 dark:border-blue-800 bg-blue-50/70 dark:bg-blue-950/30 text-blue-700 dark:text-blue-300 hover:bg-blue-100/70 disabled:opacity-50"
              >
                <CheckSquare className="w-3.5 h-3.5" />
                <span>
                  {selectingAllFiltered
                    ? 'Selecting...'
                    : `Select all ${totalMatching} filtered`}
                </span>
              </button>
            )}

            <select
              value={projectFilter}
              onChange={(e) => handleProjectFilterChange(e.target.value)}
              aria-label="Filter by Project"
              className="px-2.5 py-1.5 rounded-md border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 max-w-[180px]"
            >
              <option value="">All Projects</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  Project: {p.name}
                </option>
              ))}
            </select>

            <select
              value={folderFilter}
              onChange={(e) => handleFolderFilterChange(e.target.value)}
              aria-label="Filter by Folder"
              className="px-2.5 py-1.5 rounded-md border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 max-w-[180px]"
            >
              <option value="">All Folders</option>
              {folderOptions.map((f) => (
                <option key={f.id} value={f.id}>
                  Folder: {f.label}
                </option>
              ))}
            </select>

            <select
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value)}
              aria-label="Filter by Source Platform"
              className="px-2.5 py-1.5 rounded-md border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
            >
              <option value="">All Sources</option>
              {availableSources.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </select>

            <select
              value={tagFilter}
              onChange={(e) => setTagFilter(e.target.value)}
              aria-label="Filter by Tag"
              className="px-2.5 py-1.5 rounded-md border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 max-w-[160px]"
            >
              <option value="">All Tags</option>
              {tags.map((t) => (
                <option key={t.id} value={t.id}>
                  #{t.name}
                </option>
              ))}
            </select>

            {activeNav !== 'trashed' && (
              <>
                <select
                  value={orgFilter === 'archived' ? 'only' : archivedMode}
                  disabled={orgFilter === 'archived'}
                  onChange={(e) => setArchivedMode(e.target.value as ArchivedFilterMode)}
                  aria-label="Archived status filter"
                  className="px-2.5 py-1.5 rounded-md border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 disabled:opacity-60"
                >
                  <option value="exclude">Active Only</option>
                  <option value="include">Include Archived</option>
                  <option value="only">Archived Only</option>
                </select>

                <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-zinc-200 dark:border-zinc-700 cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-800/60">
                  <input
                    type="checkbox"
                    checked={favoriteOnly || orgFilter === 'favorites'}
                    disabled={orgFilter === 'favorites'}
                    onChange={(e) => setFavoriteOnly(e.target.checked)}
                  />
                  <span>Favorites</span>
                </label>
              </>
            )}

            <button
              type="button"
              onClick={() => setShowAdvancedFilters((v) => !v)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border transition-colors ${
                showAdvancedFilters || advancedFilterActiveCount > 0
                  ? 'border-blue-500/60 bg-blue-50/60 dark:bg-blue-950/30 text-blue-700 dark:text-blue-300'
                  : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800/60'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span>
                Dates{advancedFilterActiveCount > 0 ? ` (${advancedFilterActiveCount})` : ''}
              </span>
            </button>
          </div>

          {hasAnyActiveFilter && (
            <button
              type="button"
              onClick={handleResetFilters}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 whitespace-nowrap"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Reset all filters</span>
            </button>
          )}
        </div>

        {/* Collapsible Date Range Filters (Conversation Date & Import Date) */}
        {(showAdvancedFilters || advancedFilterActiveCount > 0) && (
          <div className="pt-2 border-t border-zinc-100 dark:border-zinc-800/80 flex flex-wrap items-center gap-x-6 gap-y-2 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              <Calendar className="w-3.5 h-3.5 text-zinc-400" />
              <span className="text-zinc-500 dark:text-zinc-400 font-medium">Conversation Date:</span>
              <input
                type="date"
                value={dateFrom}
                onChange={(e) => setDateFrom(e.target.value)}
                aria-label="Conversation date from"
                className="px-2 py-1 rounded border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
              />
              <span className="text-zinc-400">–</span>
              <input
                type="date"
                value={dateTo}
                onChange={(e) => setDateTo(e.target.value)}
                aria-label="Conversation date to"
                className="px-2 py-1 rounded border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
              />
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <Calendar className="w-3.5 h-3.5 text-zinc-400" />
              <span className="text-zinc-500 dark:text-zinc-400 font-medium">Import Date:</span>
              <input
                type="date"
                value={importFrom}
                onChange={(e) => setImportFrom(e.target.value)}
                aria-label="Import date from"
                className="px-2 py-1 rounded border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
              />
              <span className="text-zinc-400">–</span>
              <input
                type="date"
                value={importTo}
                onChange={(e) => setImportTo(e.target.value)}
                aria-label="Import date to"
                className="px-2 py-1 rounded border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
              />
            </div>
          </div>
        )}

        {/* Active Filter Indicator Strip */}
        {activeFilterChips.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] pt-0.5">
            <span className="text-zinc-500 dark:text-zinc-400 font-medium mr-0.5">
              Active filters:
            </span>
            {activeFilterChips.map((chip) => (
              <span
                key={chip.key}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-zinc-700 dark:text-zinc-200"
              >
                <span>{chip.label}</span>
                <button
                  type="button"
                  onClick={chip.onClear}
                  className="text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-100"
                  aria-label={`Remove filter ${chip.label}`}
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            ))}
          </div>
        )}

        {/* Bulk Selection Organization Bar */}
        {selectedIds.size > 0 && (
          <div className="p-2.5 rounded-md border border-blue-200 dark:border-blue-900 bg-blue-50/80 dark:bg-blue-950/30 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2">
              <span className="font-semibold tabular-nums">{selectedIds.size} selected</span>
              <button
                type="button"
                onClick={() => onSelectedIdsChange(new Set())}
                className="text-[11px] text-blue-700 dark:text-blue-300 hover:underline"
              >
                Clear
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {selectedIds.size >= 2 && activeNav !== 'trashed' && (
                <button
                  type="button"
                  onClick={onOpenQuickMerge}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-blue-600 text-white hover:bg-blue-700 font-medium"
                >
                  <GitMerge className="w-3.5 h-3.5" />
                  <span>Merge Selected</span>
                </button>
              )}

              {activeNav !== 'trashed' && (
                <>
                  <select
                    value=""
                    aria-label="Bulk assign project"
                    onChange={(e) => {
                      const val = e.target.value;
                      if (!val) return;
                      const count = selectedIds.size;
                      if (val === '__NONE__') {
                        setPendingBulk({
                          action: 'move_project',
                          project_id: null,
                          title: `Remove Project from ${count} Conversation${count === 1 ? '' : 's'}?`,
                          description: `This will clear the Project assignment from the ${count} selected conversation${count === 1 ? '' : 's'}. Conversations and folder assignments will not be deleted or duplicated.`,
                          confirmLabel: 'Remove Project',
                        });
                      } else {
                        const proj = projects.find((p) => p.id === val);
                        setPendingBulk({
                          action: 'move_project',
                          project_id: val,
                          title: `Move ${count} Conversation${count === 1 ? '' : 's'} to Project "${proj?.name || 'Project'}"?`,
                          description: `Assigns the selected conversation${count === 1 ? '' : 's'} to Project "${proj?.name || ''}". Existing messages, tags, and folder assignments stay intact.`,
                          confirmLabel: 'Move to Project',
                        });
                      }
                    }}
                    className="px-2 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                  >
                    <option value="" disabled>
                      Assign Project...
                    </option>
                    <option value="__NONE__">Unassign Project</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>

                  <select
                    value=""
                    aria-label="Bulk move to folder"
                    onChange={(e) => {
                      const val = e.target.value;
                      if (!val) return;
                      const count = selectedIds.size;
                      if (val === '__NONE__') {
                        setPendingBulk({
                          action: 'move_folder',
                          folder_id: null,
                          title: `Remove Folder from ${count} Conversation${count === 1 ? '' : 's'}?`,
                          description: `This will remove the Folder assignment from the ${count} selected conversation${count === 1 ? '' : 's'}. Conversations and project assignments remain intact.`,
                          confirmLabel: 'Remove from Folder',
                        });
                      } else {
                        const fld = folders.find((f) => f.id === val);
                        setPendingBulk({
                          action: 'move_folder',
                          folder_id: val,
                          title: `Move ${count} Conversation${count === 1 ? '' : 's'} to Folder "${fld?.name || 'Folder'}"?`,
                          description: `Moves the selected conversation${count === 1 ? '' : 's'} into Folder "${fld?.name || ''}" without duplicating or deleting originals.`,
                          confirmLabel: 'Move to Folder',
                        });
                      }
                    }}
                    className="px-2 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                  >
                    <option value="" disabled>
                      Move to Folder...
                    </option>
                    <option value="__NONE__">Remove from Folder</option>
                    {folderOptions.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.label}
                      </option>
                    ))}
                  </select>

                  <button
                    type="button"
                    onClick={() => {
                      setBulkTagInput('');
                      setBulkTagSelectedExisting([]);
                      setBulkTagModalOpen(true);
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                  >
                    <TagIcon className="w-3 h-3" />
                    <span>Assign Tags</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      const count = selectedIds.size;
                      setPendingBulk({
                        action: 'clear_organization',
                        title: `Remove Project & Folder Assignments from ${count} Conversation${count === 1 ? '' : 's'}?`,
                        description: `Clears both Project and Folder assignments for ${count} selected conversation${count === 1 ? '' : 's'}, marking them Uncategorized. No conversations or messages will be deleted.`,
                        confirmLabel: 'Remove Assignments',
                      });
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                  >
                    <FolderMinus className="w-3 h-3" />
                    <span>Clear Project/Folder</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      const count = selectedIds.size;
                      setPendingBulk({
                        action: 'favorite',
                        title: `Favorite ${count} Conversation${count === 1 ? '' : 's'}?`,
                        description: `Marks ${count} selected conversation${count === 1 ? '' : 's'} as Favorite.`,
                        confirmLabel: 'Add to Favorites',
                      });
                    }}
                    className="px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                  >
                    Favorite
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      const count = selectedIds.size;
                      const isUnarchive = orgFilter === 'archived' || activeNav === 'archived';
                      setPendingBulk({
                        action: isUnarchive ? 'unarchive' : 'archive',
                        title: isUnarchive
                          ? `Restore ${count} Conversation${count === 1 ? '' : 's'} from Archive?`
                          : `Archive ${count} Conversation${count === 1 ? '' : 's'}?`,
                        description: isUnarchive
                          ? `Restores ${count} selected conversation${count === 1 ? '' : 's'} back to active status while preserving all Project, Folder, and Tag assignments.`
                          : `Moves ${count} selected conversation${count === 1 ? '' : 's'} to Archived status without modifying their messages, Projects, or Folders.`,
                        confirmLabel: isUnarchive ? 'Restore from Archive' : 'Archive Selected',
                      });
                    }}
                    className="px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                  >
                    {orgFilter === 'archived' || activeNav === 'archived'
                      ? 'Restore from Archive'
                      : 'Archive'}
                  </button>

                  {onSendToTitleSort && (
                    <button
                      type="button"
                      onClick={() => onSendToTitleSort(Array.from(selectedIds))}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                    >
                      <ListChecks className="w-3 h-3" />
                      <span>Title Match Sort</span>
                    </button>
                  )}

                  {onSendToSortChats && (
                    <button
                      type="button"
                      onClick={() => onSendToSortChats(Array.from(selectedIds))}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                    >
                      <FolderSync className="w-3 h-3" />
                      <span>Context AI Sort</span>
                    </button>
                  )}

                  {onSendToAssistant && (
                    <button
                      type="button"
                      onClick={() => onSendToAssistant(Array.from(selectedIds))}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                    >
                      <Bot className="w-3 h-3" />
                      <span>AI Assistant</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => onSendToKnowledge(Array.from(selectedIds))}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                  >
                    <BookOpen className="w-3 h-3" />
                    <span>Extract Knowledge</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => onOpenExport('selected')}
                    className="px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                  >
                    Export Selected
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      const count = selectedIds.size;
                      setPendingBulk({
                        action: 'trash',
                        title: `Move ${count} Conversation${count === 1 ? '' : 's'} to Trash?`,
                        description: `Moves ${count} selected conversation${count === 1 ? '' : 's'} to Trash. You can restore them later from the Trash view.`,
                        confirmLabel: 'Move to Trash',
                        tone: 'danger',
                      });
                    }}
                    className="px-2.5 py-1 rounded border border-red-300 dark:border-red-900 text-red-600 dark:text-red-400 bg-white dark:bg-zinc-900 hover:bg-red-50 dark:hover:bg-red-950/30"
                  >
                    Move to Trash
                  </button>
                </>
              )}

              {activeNav === 'trashed' && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      const count = selectedIds.size;
                      setPendingBulk({
                        action: 'restore',
                        title: `Restore ${count} Conversation${count === 1 ? '' : 's'} from Trash?`,
                        description: `Restores ${count} selected conversation${count === 1 ? '' : 's'} back into your archive.`,
                        confirmLabel: 'Restore Selected',
                      });
                    }}
                    className="px-2.5 py-1 rounded border border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 bg-white dark:bg-zinc-900"
                  >
                    Restore Selected
                  </button>
                  <button
                    type="button"
                    onClick={() => onOpenConfirmDelete(Array.from(selectedIds))}
                    className="px-2.5 py-1 rounded bg-red-600 text-white hover:bg-red-700"
                  >
                    Delete Permanently
                  </button>
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Conversation List Rows */}
      <div className="flex-1 overflow-y-auto px-6 py-4">
        {listError && !loadingList && (
          <div className="max-w-5xl mx-auto mb-3 p-3 rounded-md border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/30 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{listError}</span>
            </div>
            <button
              type="button"
              onClick={() => void fetchConversationsPage(0, false)}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-red-300 dark:border-red-800 hover:bg-red-100 dark:hover:bg-red-950/50 font-medium shrink-0"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Retry</span>
            </button>
          </div>
        )}

        {loadingList ? (
          <div className="space-y-2 max-w-5xl mx-auto">
            {[1, 2, 3, 4].map((i) => (
              <div
                key={i}
                className="h-18 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] animate-pulse"
              />
            ))}
          </div>
        ) : conversations.length === 0 ? (
          <div className="max-w-lg mx-auto mt-12 p-8 text-center rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] space-y-3">
            <h2 className="text-sm font-semibold">
              {hasAnyActiveFilter
                ? 'No matching conversations found'
                : activeNav === 'trashed'
                ? 'Trash is empty'
                : activeNav === 'archived'
                ? 'No archived conversations'
                : 'No conversations in this view yet'}
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed">
              {debouncedQuery
                ? `No conversations matched "${debouncedQuery}" with your active filters. Try clearing one or more filters or broadening your search.`
                : hasAnyActiveFilter
                ? 'No conversations match the currently selected filter combination. Try resetting filters to inspect your full archive.'
                : activeNav === 'all'
                ? 'Import AI conversation archives in HTML, JSON, ZIP, Markdown, Text, CSV, PDF, or DOCX format to begin building your private local archive.'
                : 'Conversations matching this view will appear here.'}
            </p>
            <div className="flex items-center justify-center gap-2 pt-1">
              {hasAnyNonDefaultFilter || (hasAnyActiveFilter && activeNav === 'all') ? (
                <button
                  type="button"
                  onClick={handleResetFilters}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Reset All Filters</span>
                </button>
              ) : null}
              {activeNav === 'all' && !hasAnyActiveFilter && (
                <button
                  type="button"
                  onClick={onOpenImport}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>Import Conversations</span>
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="max-w-5xl mx-auto space-y-3">
            <div className="border border-zinc-200 dark:border-zinc-800 rounded-lg bg-white dark:bg-[#12161F] divide-y divide-zinc-200 dark:divide-zinc-800 overflow-hidden">
              {conversations.map((conv) => {
                const isChecked = selectedIds.has(conv.id);
                const excerptParts = conv.match_excerpt
                  ? splitHighlightExcerpt(conv.match_excerpt)
                  : null;
                const matchLabel = renderMatchLabel(conv);

                return (
                  <div
                    key={conv.id}
                    className={`group flex items-start justify-between gap-4 px-4 py-3.5 transition-colors hover:bg-zinc-50 dark:hover:bg-zinc-900/40 ${
                      isChecked ? 'bg-blue-50/50 dark:bg-blue-950/20' : ''
                    }`}
                  >
                    <div className="flex items-start gap-3 min-w-0 flex-1">
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => {
                          onSelectedIdsChange((prev) => {
                            const next = new Set(prev);
                            if (next.has(conv.id)) next.delete(conv.id);
                            else next.add(conv.id);
                            return next;
                          });
                        }}
                        aria-label={`Select ${conv.title}`}
                        className="mt-1 rounded border-zinc-400 shrink-0"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          onOpenConversation(conv.id, conv.match_message_id || undefined)
                        }
                        className="text-left min-w-0 flex-1 space-y-1.5"
                      >
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                          <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                            {conv.title}
                          </span>
                          {conv.is_favorite === 1 && (
                            <Star className="w-3.5 h-3.5 fill-amber-500 text-amber-500 shrink-0" />
                          )}
                          {conv.is_true_merged === 1 && (
                            <span
                              className="inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded border border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 bg-emerald-50/70 dark:bg-emerald-950/30 shrink-0"
                              title={`Unified True Merge of ${conv.true_merge_source_count || 2} conversations`}
                            >
                              <GitMerge className="w-3 h-3" />
                              <span>
                                True Merge{conv.true_merge_source_count ? ` (${conv.true_merge_source_count})` : ''}
                              </span>
                            </span>
                          )}
                          {conv.is_archived === 1 && (
                            <span className="text-[11px] px-1.5 py-0.5 rounded border border-zinc-300 dark:border-zinc-700 text-zinc-600 dark:text-zinc-400 shrink-0">
                              Archived
                            </span>
                          )}
                          {conv.is_external === 0 && (
                            <span className="text-[11px] text-blue-600 dark:text-blue-400 shrink-0">
                              Editable
                            </span>
                          )}
                        </div>

                        {/* Search Excerpt or Default Preview */}
                        {excerptParts ? (
                          <div className="space-y-0.5">
                            {matchLabel && (
                              <div className="text-[11px] font-medium text-blue-700 dark:text-blue-400">
                                {matchLabel}
                              </div>
                            )}
                            <p className="text-xs text-zinc-600 dark:text-zinc-300 leading-relaxed line-clamp-2">
                              {excerptParts.map((part, i) =>
                                part.hit ? (
                                  <mark
                                    key={i}
                                    className="bg-amber-200/80 dark:bg-amber-500/30 text-zinc-950 dark:text-amber-100 px-0.5 rounded"
                                  >
                                    {part.text}
                                  </mark>
                                ) : (
                                  <span key={i}>{part.text}</span>
                                )
                              )}
                            </p>
                          </div>
                        ) : (
                          conv.preview_text && (
                            <p className="text-xs text-zinc-500 dark:text-zinc-400 line-clamp-1">
                              {conv.preview_text}
                            </p>
                          )
                        )}

                        {/* Metadata & Explicit Organization Status */}
                        <div className="text-[11px] text-zinc-500 dark:text-zinc-400 flex flex-wrap items-center gap-1.5 tabular-nums">
                          {renderOrganizationBadge(conv)}
                          <span>·</span>
                          <span>{formatSourceLabel(conv.source)}</span>
                          <span>·</span>
                          <span>{conv.message_count} messages</span>
                          <span>·</span>
                          <span title={`Imported ${formatDate(conv.imported_at, true)}`}>
                            Updated {formatDate(conv.updated_at)}
                          </span>
                          {conv.tags.length > 0 && (
                            <>
                              <span>·</span>
                              <span className="text-zinc-600 dark:text-zinc-300">
                                {conv.tags.map((t) => `#${t.name}`).join(' ')}
                              </span>
                            </>
                          )}
                        </div>
                      </button>
                    </div>

                    {/* Row Actions */}
                    <div className="flex items-center gap-1 shrink-0 pt-0.5">
                      {activeNav === 'trashed' ? (
                        <>
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await api.updateConversation(conv.id, { is_trashed: false });
                                await onRefreshAll();
                              } catch (err) {
                                setListError(err instanceof Error ? err.message : 'Failed to restore conversation.');
                              }
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded border border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/30"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>Restore</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => onOpenConfirmDelete([conv.id])}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded border border-red-300 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30"
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>Delete</span>
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await api.updateConversation(conv.id, {
                                  is_favorite: !conv.is_favorite,
                                });
                                await onRefreshAll();
                              } catch (err) {
                                setListError(err instanceof Error ? err.message : 'Failed to update favorite status.');
                              }
                            }}
                            className="p-1.5 rounded hover:bg-zinc-200/60 dark:hover:bg-zinc-800 text-zinc-400 hover:text-amber-500"
                            title={conv.is_favorite ? 'Remove favorite' : 'Favorite'}
                          >
                            <Star
                              className={`w-3.5 h-3.5 ${
                                conv.is_favorite ? 'fill-amber-500 text-amber-500' : ''
                              }`}
                            />
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await api.updateConversation(conv.id, {
                                  is_archived: !conv.is_archived,
                                });
                                await onRefreshAll();
                              } catch (err) {
                                setListError(err instanceof Error ? err.message : 'Failed to update archive status.');
                              }
                            }}
                            className="p-1.5 rounded hover:bg-zinc-200/60 dark:hover:bg-zinc-800 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                            title={conv.is_archived ? 'Restore from Archive' : 'Archive'}
                          >
                            <Archive className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await api.updateConversation(conv.id, { is_trashed: true });
                                await onRefreshAll();
                              } catch (err) {
                                setListError(err instanceof Error ? err.message : 'Failed to move conversation to Trash.');
                              }
                            }}
                            className="p-1.5 rounded hover:bg-red-500/10 text-zinc-400 hover:text-red-600"
                            title="Move to Trash"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Pagination Load More */}
            {conversations.length < totalMatching && (
              <div className="flex justify-center pt-1 pb-4">
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={() => void fetchConversationsPage(conversations.length, true)}
                  className="px-4 py-2 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-[#12161F] hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50"
                >
                  {loadingMore
                    ? 'Loading more...'
                    : `Load more conversations (${totalMatching - conversations.length} remaining)`}
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Bulk Tag Picker Modal */}
      {bulkTagModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <form
            onSubmit={openBulkTagConfirmation}
            className="w-full max-w-md rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] p-5 space-y-3 shadow-xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">
                Assign Tags to {selectedIds.size} Selected Conversation
                {selectedIds.size === 1 ? '' : 's'}
              </h3>
              <button
                type="button"
                onClick={() => setBulkTagModalOpen(false)}
                className="text-zinc-400 hover:text-zinc-600"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Enter new or existing tag names separated by commas, or select from existing archive tags below.
            </p>
            <input
              autoFocus
              value={bulkTagInput}
              onChange={(e) => setBulkTagInput(e.target.value)}
              placeholder="e.g. research, florence, lore"
              className="w-full px-3 py-2 text-sm rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 outline-none focus:border-blue-500"
            />
            {tags.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-zinc-500">Existing Tags</div>
                <div className="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto">
                  {tags.map((t) => {
                    const active = bulkTagSelectedExisting.includes(t.name);
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() =>
                          setBulkTagSelectedExisting((prev) =>
                            prev.includes(t.name)
                              ? prev.filter((x) => x !== t.name)
                              : [...prev, t.name]
                          )
                        }
                        className={`px-2 py-1 text-xs rounded border transition-colors ${
                          active
                            ? 'border-blue-600 bg-blue-600 text-white'
                            : 'border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 hover:border-zinc-400'
                        }`}
                      >
                        #{t.name}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setBulkTagModalOpen(false)}
                className="px-3 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!bulkTagInput.trim() && bulkTagSelectedExisting.length === 0}
                className="px-4 py-1.5 text-xs font-medium rounded bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
              >
                Review Changes
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Bulk Action Confirmation Modal */}
      {pendingBulk && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] p-5 space-y-3 shadow-xl">
            <h3
              className={`text-sm font-semibold ${
                pendingBulk.tone === 'danger' ? 'text-red-600 dark:text-red-400' : ''
              }`}
            >
              {pendingBulk.title}
            </h3>
            <p className="text-xs text-zinc-600 dark:text-zinc-300 leading-relaxed">
              {pendingBulk.description}
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={bulkApplying}
                onClick={() => setPendingBulk(null)}
                className="px-3 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={bulkApplying}
                onClick={executePendingBulk}
                className={`px-4 py-1.5 text-xs font-medium rounded text-white disabled:opacity-50 ${
                  pendingBulk.tone === 'danger'
                    ? 'bg-red-600 hover:bg-red-700'
                    : 'bg-blue-600 hover:bg-blue-700'
                }`}
              >
                {bulkApplying ? 'Applying...' : pendingBulk.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
