import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  FileText,
  FolderKanban,
  FolderSync,
  Loader2,
  Play,
  RotateCcw,
  Search,
  Settings,
  ShieldCheck,
  Square,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatDate, formatSourceLabel } from '../lib/format';
import type {
  AiProviderType,
  ApplySortResult,
  ArchiveStats,
  ConversationSummary,
  ParsedSidebarList,
  Project,
  SidebarProjectGroup,
  SortJobSnapshot,
  SortSuggestionItem,
} from '../types/archive';

interface SortChatsViewProps {
  activeProfileId: string;
  projects: Project[];
  stats: ArchiveStats | null;
  settings: Record<string, string>;
  initialConversationIds?: string[];
  onClearInitialIds?: () => void;
  onRefreshAll: () => Promise<void>;
  onOpenConversation: (conversationId: string) => void;
  onOpenAiSettings: () => void;
}

type InputMode = 'upload' | 'paste';
type PasteFormatChoice = 'auto' | 'json' | 'markdown' | 'text' | 'csv';
type TargetScopeFilter = 'uncategorized' | 'all' | 'all_including_archived' | 'in_projects' | string;
type ReviewFilterTab = 'all' | 'suggested' | 'unchanged' | 'no_match' | 'error';

const NO_PROJECT_VALUE = '__NO_PROJECT__';

const SAMPLE_SIDEBAR_MARKDOWN = `# ChatGPT Sidebar Reference

## Florence Research
- Medici Banking & Trade Routes
- Renaissance Architecture Notes
- Brunelleschi Dome Mechanics

## Software Engineering
- TypeScript Strict Mode Migration
- SQLite FTS5 Query Tuning

## Travel & Logistics
- Tuscany Rail Itinerary`;

function formatMethodLabel(method: SortSuggestionItem['match_method']): string {
  if (method === 'exact_sidebar_match') return 'Exact Sidebar Match';
  if (method === 'ai_model') return 'AI Classified';
  return 'Error';
}

function formatConfidenceLabel(confidence: SortSuggestionItem['confidence']): string {
  if (confidence === 'high') return 'High';
  if (confidence === 'medium') return 'Medium';
  return 'Low';
}

export const SortChatsView: React.FC<SortChatsViewProps> = ({
  activeProfileId,
  projects,
  stats,
  settings,
  initialConversationIds = [],
  onClearInitialIds,
  onRefreshAll,
  onOpenConversation,
  onOpenAiSettings,
}) => {
  // ---------------------------------------------------------------------------
  // 1. Sidebar List Input & Parsed Hierarchy State
  // ---------------------------------------------------------------------------
  const [inputMode, setInputMode] = useState<InputMode>('upload');
  const [pasteFormat, setPasteFormat] = useState<PasteFormatChoice>('auto');
  const [pasteText, setPasteText] = useState('');
  const [uploadedFilename, setUploadedFilename] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [parsingList, setParsingList] = useState(false);
  const [parseError, setParseError] = useState<string | null>(null);
  const [parsedList, setParsedList] = useState<ParsedSidebarList | null>(null);
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({});
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // ---------------------------------------------------------------------------
  // 2. Conversation Selection State
  // ---------------------------------------------------------------------------
  const [scopeFilter, setScopeFilter] = useState<TargetScopeFilter>(
    initialConversationIds.length > 0 ? 'all' : 'uncategorized'
  );
  const [sourceFilter, setSourceFilter] = useState('');
  const [convSearch, setConvSearch] = useState('');
  const [debouncedConvSearch, setDebouncedConvSearch] = useState('');
  const [showSelectedOnly, setShowSelectedOnly] = useState(false);

  const [availableSources, setAvailableSources] = useState<Array<{ source: string; count: number }>>([]);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [totalMatching, setTotalMatching] = useState(0);
  const [loadingConvs, setLoadingConvs] = useState(true);
  const [selectingAllMatching, setSelectingAllMatching] = useState(false);
  const [convCache, setConvCache] = useState<Record<string, ConversationSummary>>({});
  const [selectedConvIds, setSelectedConvIds] = useState<string[]>(initialConversationIds);

  // ---------------------------------------------------------------------------
  // 3. AI Provider & Sorting Options State
  // ---------------------------------------------------------------------------
  const ollamaUrl = (settings.ai_ollama_url || 'http://localhost:11434').trim();
  const ollamaChatModel = (settings.ai_ollama_chat_model || 'phi4-mini:latest').trim();
  const openaiUrl = (settings.ai_openai_url || settings.custom_llm_endpoint || '').trim();
  const openaiChatModel = (settings.ai_openai_chat_model || settings.custom_llm_model || '').trim();
  const geminiChatModel = (settings.ai_gemini_chat_model || 'gemini-4-hydrogen').trim();

  const defaultProvider: AiProviderType = useMemo(() => {
    const preferred = settings.ai_default_provider;
    if (preferred === 'openai_compatible' && openaiUrl) return 'openai_compatible';
    if (preferred === 'gemini' && stats?.gemini_configured) return 'gemini';
    if (preferred === 'ollama') return 'ollama';
    if (ollamaChatModel) return 'ollama';
    if (openaiUrl && openaiChatModel) return 'openai_compatible';
    if (stats?.gemini_configured) return 'gemini';
    return 'ollama';
  }, [settings.ai_default_provider, ollamaChatModel, openaiUrl, openaiChatModel, stats?.gemini_configured]);

  const [provider, setProvider] = useState<AiProviderType>(defaultProvider);
  const [useExactTitleMatch, setUseExactTitleMatch] = useState(false);
  const [confirmExternalSend, setConfirmExternalSend] = useState(false);

  useEffect(() => {
    setProvider(defaultProvider);
  }, [defaultProvider]);

  // ---------------------------------------------------------------------------
  // 4. Job Progress, Stop, Retry & Review State
  // ---------------------------------------------------------------------------
  const [startingJob, setStartingJob] = useState(false);
  const [stoppingJob, setStoppingJob] = useState(false);
  const [retryingJob, setRetryingJob] = useState(false);
  const [jobError, setJobError] = useState<string | null>(null);
  const [job, setJob] = useState<SortJobSnapshot | null>(null);
  const [reviewTab, setReviewTab] = useState<ReviewFilterTab>('all');

  // Row approvals & manual overrides keyed by conversation_id
  const [approvedMap, setApprovedMap] = useState<Record<string, boolean>>({});
  const [overrideProjectMap, setOverrideProjectMap] = useState<Record<string, string | null>>({});
  const seenResultIdsRef = useRef<Set<string>>(new Set());

  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [applyResult, setApplyResult] = useState<ApplySortResult | null>(null);

  // Reset transient state on profile change
  useEffect(() => {
    setJob(null);
    setJobError(null);
    setApprovedMap({});
    setOverrideProjectMap({});
    seenResultIdsRef.current = new Set();
    setApplyResult(null);
    setApplyError(null);
  }, [activeProfileId]);

  // Hydrate initial conversation IDs if pushed from ConversationListView bulk action
  useEffect(() => {
    if (initialConversationIds.length > 0) {
      setSelectedConvIds(initialConversationIds);
      setScopeFilter('all');
      onClearInitialIds?.();
    }
  }, [initialConversationIds, onClearInitialIds]);

  // Keep sidebar list project archive-status annotations live when projects change
  const annotatedSidebarProjects: SidebarProjectGroup[] = useMemo(() => {
    if (!parsedList) return [];
    const byLowerName = new Map(projects.map((p) => [p.name.trim().toLowerCase(), p]));
    return parsedList.projects.map((group) => {
      const match = byLowerName.get(group.name.trim().toLowerCase());
      return {
        ...group,
        exists_in_archive: Boolean(match),
        existing_project_id: match ? match.id : null,
      };
    });
  }, [parsedList, projects]);

  // Debounce search query
  useEffect(() => {
    const t = setTimeout(() => setDebouncedConvSearch(convSearch.trim()), 200);
    return () => clearTimeout(t);
  }, [convSearch]);

  // Load source platform list
  useEffect(() => {
    api
      .listConversationSources()
      .then((res) => setAvailableSources(res.sources || []))
      .catch(() => {});
  }, [activeProfileId, applyResult]);

  // Build query params matching ConversationListView / backend /api/conversations
  const conversationFilterParams = useMemo(() => {
    const params: Record<string, string | number | undefined | null> = {
      limit: 250,
      source: sourceFilter || undefined,
      q: debouncedConvSearch || undefined,
    };

    if (scopeFilter.startsWith('project:')) {
      params.view = 'all';
      params.projectId = scopeFilter.slice('project:'.length);
    } else if (scopeFilter === 'uncategorized') {
      params.view = 'uncategorized';
    } else if (scopeFilter === 'in_projects') {
      params.view = 'all';
      params.org = 'in_projects';
    } else if (scopeFilter === 'all_including_archived') {
      params.view = 'all_including_archived';
    } else {
      params.view = 'all';
    }
    return params;
  }, [scopeFilter, sourceFilter, debouncedConvSearch]);

  const loadConversations = useCallback(async () => {
    const controller = new AbortController();
    setLoadingConvs(true);
    try {
      const res = await api.listConversations(conversationFilterParams, {
        signal: controller.signal,
      });
      setConversations(res.items);
      setTotalMatching(res.total);
      setConvCache((prev) => {
        const next = { ...prev };
        for (const c of res.items) next[c.id] = c;
        return next;
      });
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        // non-fatal, list remains usable
      }
    } finally {
      setLoadingConvs(false);
    }
    return () => controller.abort();
  }, [conversationFilterParams]);

  useEffect(() => {
    void loadConversations();
  }, [loadConversations, applyResult]);

  const visibleConversations = useMemo(() => {
    if (!showSelectedOnly) return conversations;
    const selectedSet = new Set(selectedConvIds);
    const list: ConversationSummary[] = [];
    const pushed = new Set<string>();
    for (const c of conversations) {
      if (selectedSet.has(c.id)) {
        list.push(c);
        pushed.add(c.id);
      }
    }
    for (const id of selectedConvIds) {
      if (!pushed.has(id) && convCache[id]) {
        list.push(convCache[id]);
      }
    }
    return list;
  }, [conversations, showSelectedOnly, selectedConvIds, convCache]);

  const toggleConvSelection = (id: string) => {
    setSelectedConvIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleSelectAllMatching = async () => {
    if (totalMatching <= conversations.length) {
      const merged = new Set(selectedConvIds);
      for (const c of conversations) merged.add(c.id);
      setSelectedConvIds(Array.from(merged));
      return;
    }
    setSelectingAllMatching(true);
    try {
      const { limit: _ignored, ...idParams } = conversationFilterParams;
      const res = await api.getConversationIds(idParams);
      const merged = new Set(selectedConvIds);
      for (const id of res.ids) merged.add(id);
      setSelectedConvIds(Array.from(merged));
    } finally {
      setSelectingAllMatching(false);
    }
  };

  // ---------------------------------------------------------------------------
  // Sidebar Parsing Handlers
  // ---------------------------------------------------------------------------
  const applyParsedResult = (result: ParsedSidebarList) => {
    setParsedList(result);
    setParseError(null);
    const initialExpanded: Record<string, boolean> = {};
    result.projects.slice(0, 6).forEach((p) => {
      initialExpanded[p.name] = true;
    });
    setExpandedProjects(initialExpanded);
  };

  const handleFileUpload = async (file: File) => {
    setParsingList(true);
    setParseError(null);
    setUploadedFilename(file.name);
    try {
      const res = await api.parseSidebarListFile(file);
      applyParsedResult(res);
    } catch (err) {
      setParsedList(null);
      setParseError(err instanceof Error ? err.message : 'Failed to parse uploaded sidebar file.');
    } finally {
      setParsingList(false);
    }
  };

  const handleParseText = async () => {
    if (!pasteText.trim()) {
      setParseError('Paste a sidebar list in JSON, Markdown, Plain Text, or CSV format first.');
      return;
    }
    setParsingList(true);
    setParseError(null);
    setUploadedFilename(null);
    try {
      const res = await api.parseSidebarListText(
        pasteText,
        pasteFormat === 'auto' ? undefined : pasteFormat
      );
      applyParsedResult(res);
    } catch (err) {
      setParsedList(null);
      setParseError(err instanceof Error ? err.message : 'Failed to parse pasted sidebar list.');
    } finally {
      setParsingList(false);
    }
  };

  // ---------------------------------------------------------------------------
  // Job Polling & Auto-Approval Sync
  // ---------------------------------------------------------------------------
  const syncNewJobResults = useCallback((snapshot: SortJobSnapshot) => {
    const newApprovals: Record<string, boolean> = {};
    let hasNew = false;
    for (const item of snapshot.results) {
      if (!seenResultIdsRef.current.has(item.conversation_id)) {
        seenResultIdsRef.current.add(item.conversation_id);
        if (item.status === 'suggested' && item.suggested_project_name) {
          newApprovals[item.conversation_id] = true;
          hasNew = true;
        }
      }
    }
    if (hasNew) {
      setApprovedMap((prev) => ({ ...newApprovals, ...prev }));
    }
  }, []);

  useEffect(() => {
    if (!job || job.status !== 'running') return;
    let active = true;
    const jobId = job.job_id;
    const timer = window.setInterval(async () => {
      try {
        const res = await api.getSortChatsJob(jobId);
        if (!active) return;
        syncNewJobResults(res.job);
        setJob(res.job);
      } catch (err) {
        if (!active) return;
        setJobError(err instanceof Error ? err.message : 'Lost connection while monitoring job.');
      }
    }, 500);

    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [job?.job_id, job?.status, syncNewJobResults]);

  const providerValidationError = useMemo(() => {
    if (provider === 'ollama') {
      if (!ollamaChatModel) {
        return 'No Ollama Chat Model selected. Configure one in AI Connections before sorting.';
      }
      return null;
    }
    if (provider === 'openai_compatible') {
      if (!openaiUrl || !openaiChatModel) {
        return 'OpenAI-Compatible API URL or Chat Model is not configured in AI Connections.';
      }
      if (!confirmExternalSend) {
        return 'Confirm external AI transmission below before sending conversation titles/excerpts.';
      }
      return null;
    }
    if (provider === 'gemini') {
      if (!stats?.gemini_configured) {
        return 'Google Gemini API key is not configured on this server.';
      }
      if (!confirmExternalSend) {
        return 'Confirm external AI transmission below before sending conversation titles/excerpts.';
      }
      return null;
    }
    return null;
  }, [
    provider,
    ollamaChatModel,
    openaiUrl,
    openaiChatModel,
    confirmExternalSend,
    stats?.gemini_configured,
  ]);

  const canStartSort =
    !startingJob &&
    job?.status !== 'running' &&
    annotatedSidebarProjects.length > 0 &&
    selectedConvIds.length > 0 &&
    !providerValidationError;

  const handleStartSorting = async () => {
    if (!canStartSort) return;
    setStartingJob(true);
    setJobError(null);
    setApplyError(null);
    setApplyResult(null);
    setApprovedMap({});
    setOverrideProjectMap({});
    seenResultIdsRef.current = new Set();
    setReviewTab('all');

    try {
      const res = await api.startSortChatsJob({
        conversation_ids: selectedConvIds,
        sidebar_projects: annotatedSidebarProjects,
        provider,
        use_exact_title_match: useExactTitleMatch,
        user_confirmed_external_send: provider === 'ollama' ? false : confirmExternalSend,
      });
      syncNewJobResults(res.job);
      setJob(res.job);
    } catch (err) {
      setJobError(err instanceof Error ? err.message : 'Failed to start AI sorting job.');
    } finally {
      setStartingJob(false);
    }
  };

  const handleStopSorting = async () => {
    if (!job || job.status !== 'running' || stoppingJob) return;
    setStoppingJob(true);
    try {
      const res = await api.stopSortChatsJob(job.job_id);
      syncNewJobResults(res.job);
      setJob(res.job);
    } catch (err) {
      setJobError(err instanceof Error ? err.message : 'Failed to stop sorting job.');
    } finally {
      setStoppingJob(false);
    }
  };

  const canRetryJob =
    Boolean(job) &&
    job!.status !== 'running' &&
    (job!.error_count > 0 || job!.processed < job!.total);

  const handleRetrySorting = async () => {
    if (!job || !canRetryJob || retryingJob) return;
    setRetryingJob(true);
    setJobError(null);
    // Allow retried conversations to re-evaluate auto-approval if they previously errored
    for (const r of job.results) {
      if (r.status === 'error') {
        seenResultIdsRef.current.delete(r.conversation_id);
      }
    }
    try {
      const res = await api.retrySortChatsJob(job.job_id, 'failed_and_unprocessed');
      syncNewJobResults(res.job);
      setJob(res.job);
    } catch (err) {
      setJobError(err instanceof Error ? err.message : 'Failed to retry sorting job.');
    } finally {
      setRetryingJob(false);
    }
  };

  // ---------------------------------------------------------------------------
  // Review Table Computations & Override Helpers
  // ---------------------------------------------------------------------------
  const projectDropdownOptions = useMemo(() => {
    const sidebarNames = annotatedSidebarProjects.map((p) => ({
      name: p.name,
      exists: Boolean(p.exists_in_archive),
    }));
    const sidebarLower = new Set(sidebarNames.map((s) => s.name.trim().toLowerCase()));
    const extraArchiveProjects = projects
      .filter((p) => !sidebarLower.has(p.name.trim().toLowerCase()))
      .map((p) => ({ name: p.name, exists: true }));
    return { sidebarNames, extraArchiveProjects };
  }, [annotatedSidebarProjects, projects]);

  const getEffectiveTargetProject = useCallback(
    (item: SortSuggestionItem): string | null => {
      if (Object.prototype.hasOwnProperty.call(overrideProjectMap, item.conversation_id)) {
        return overrideProjectMap[item.conversation_id];
      }
      return item.suggested_project_name;
    },
    [overrideProjectMap]
  );

  const isActionableChange = useCallback(
    (item: SortSuggestionItem): boolean => {
      const target = getEffectiveTargetProject(item);
      const current = item.current_project_name || null;
      if (target === null && current === null) return false;
      if (target && current && target.trim().toLowerCase() === current.trim().toLowerCase()) {
        return false;
      }
      return true;
    },
    [getEffectiveTargetProject]
  );

  const filteredResults = useMemo(() => {
    if (!job) return [];
    if (reviewTab === 'all') return job.results;
    return job.results.filter((r) => r.status === reviewTab);
  }, [job, reviewTab]);

  const approvedDecisions = useMemo(() => {
    if (!job) return [];
    const list: Array<{ conversation_id: string; target_project_name: string | null }> = [];
    for (const item of job.results) {
      if (!approvedMap[item.conversation_id]) continue;
      if (!isActionableChange(item)) continue;
      list.push({
        conversation_id: item.conversation_id,
        target_project_name: getEffectiveTargetProject(item),
      });
    }
    return list;
  }, [job, approvedMap, isActionableChange, getEffectiveTargetProject]);

  const newProjectsToCreate = useMemo(() => {
    const existingLower = new Set(projects.map((p) => p.name.trim().toLowerCase()));
    const seen = new Set<string>();
    const names: string[] = [];
    for (const d of approvedDecisions) {
      if (!d.target_project_name) continue;
      const lower = d.target_project_name.trim().toLowerCase();
      if (!existingLower.has(lower) && !seen.has(lower)) {
        seen.add(lower);
        names.push(d.target_project_name.trim());
      }
    }
    return names;
  }, [approvedDecisions, projects]);

  const handleBulkApprove = (mode: 'all_suggested' | 'high_confidence' | 'clear') => {
    if (!job) return;
    if (mode === 'clear') {
      setApprovedMap({});
      return;
    }
    const next: Record<string, boolean> = { ...approvedMap };
    for (const item of job.results) {
      if (!isActionableChange(item)) continue;
      if (mode === 'all_suggested' && item.status === 'suggested') {
        next[item.conversation_id] = true;
      } else if (
        mode === 'high_confidence' &&
        item.status === 'suggested' &&
        item.confidence === 'high'
      ) {
        next[item.conversation_id] = true;
      }
    }
    setApprovedMap(next);
  };

  const handleApplyApproved = async () => {
    if (approvedDecisions.length === 0 || applying) return;
    setApplying(true);
    setApplyError(null);
    setApplyResult(null);
    try {
      const res = await api.applySortChats(approvedDecisions);
      setApplyResult(res);
      await onRefreshAll();
      // Keep snapshot visible but update applied items' current_project_name so user sees exact post-apply state
      const decisionMap = new Map(
        approvedDecisions.map((d) => [d.conversation_id, d.target_project_name])
      );
      setJob((prev) =>
        prev
          ? {
              ...prev,
              results: prev.results.map((item) => {
                if (!decisionMap.has(item.conversation_id)) return item;
                const appliedProject = decisionMap.get(item.conversation_id) || null;
                return {
                  ...item,
                  current_project_name: appliedProject,
                  suggested_project_name: appliedProject,
                  suggested_project_exists: Boolean(appliedProject),
                  status: appliedProject ? 'unchanged' : 'no_match',
                };
              }),
            }
          : null
      );
      setApprovedMap({});
      setOverrideProjectMap({});
    } catch (err) {
      setApplyError(err instanceof Error ? err.message : 'Failed to apply approved project assignments.');
    } finally {
      setApplying(false);
    }
  };

  const progressPct = job ? Math.round((job.processed / Math.max(1, job.total)) * 100) : 0;

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-[#F9F9F8] dark:bg-[#0B0E14]">
      {/* Page Header */}
      <div className="shrink-0 border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] px-6 py-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <FolderSync className="w-4 h-4 text-blue-600 dark:text-blue-400" />
            <h1 className="text-base font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
              Context AI Sort Chats
            </h1>
          </div>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
            Analyze conversation content in small batches (5 chats per batch) with incremental saving, Stop, Retry, and Preview → Apply without touching folders, tags, or messages.
          </p>
        </div>

        <button
          type="button"
          onClick={onOpenAiSettings}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap"
        >
          <Settings className="w-3.5 h-3.5" />
          <span>AI Connections</span>
        </button>
      </div>

      {/* Main Scrollable Workspace */}
      <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
        <div className="max-w-6xl mx-auto space-y-5">
          {/* Post-Apply Confirmation Banner */}
          {applyResult && (
            <div className="rounded-lg border border-emerald-300 dark:border-emerald-800 bg-emerald-50/70 dark:bg-emerald-950/25 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-start gap-2.5 text-emerald-900 dark:text-emerald-200">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <div className="font-semibold tabular-nums">
                    Applied {applyResult.applied_count} conversation project assignment
                    {applyResult.applied_count === 1 ? '' : 's'}
                    {applyResult.created_projects.length > 0
                      ? ` · Created ${applyResult.created_projects.length} project${
                          applyResult.created_projects.length === 1 ? '' : 's'
                        } (${applyResult.created_projects.map((p) => p.name).join(', ')})`
                      : ''}
                    {applyResult.skipped_count > 0 ? ` · ${applyResult.skipped_count} unchanged` : ''}
                  </div>
                  <div className="text-emerald-800/80 dark:text-emerald-300/80">
                    Folder assignments, tags, conversation chronology, and message records were preserved.
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setApplyResult(null)}
                className="text-emerald-700 dark:text-emerald-300 hover:underline font-medium"
              >
                Dismiss
              </button>
            </div>
          )}

          {/* Top 2-Column Setup Grid: Sidebar Reference + Conversation Selector */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {/* Step 1: Sidebar Project Reference List */}
            <section className="lg:col-span-5 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] flex flex-col overflow-hidden">
              <div className="px-4 py-3 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-700 dark:text-zinc-200">
                    1. Reference Sidebar List
                  </h2>
                  <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                    Upload or paste a Project → Chat hierarchy (JSON, Markdown, Text, CSV).
                  </p>
                </div>
                {parsedList && (
                  <button
                    type="button"
                    onClick={() => {
                      setParsedList(null);
                      setParseError(null);
                      setUploadedFilename(null);
                    }}
                    className="inline-flex items-center gap-1 text-[11px] text-zinc-500 hover:text-red-600 dark:hover:text-red-400"
                    title="Clear parsed list"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>Clear</span>
                  </button>
                )}
              </div>

              <div className="p-4 space-y-3 flex-1 flex flex-col">
                {/* Input Mode Tabs */}
                <div className="flex items-center gap-1 p-1 rounded-md bg-zinc-100 dark:bg-zinc-900 text-xs">
                  <button
                    type="button"
                    onClick={() => setInputMode('upload')}
                    className={`flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded font-medium transition-colors ${
                      inputMode === 'upload'
                        ? 'bg-white dark:bg-[#1A202E] text-zinc-900 dark:text-zinc-100 shadow-xs'
                        : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200'
                    }`}
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>Upload File</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setInputMode('paste')}
                    className={`flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded font-medium transition-colors ${
                      inputMode === 'paste'
                        ? 'bg-white dark:bg-[#1A202E] text-zinc-900 dark:text-zinc-100 shadow-xs'
                        : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200'
                    }`}
                  >
                    <ClipboardPaste className="w-3.5 h-3.5" />
                    <span>Paste List</span>
                  </button>
                </div>

                {inputMode === 'upload' ? (
                  <div
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDragOver(true);
                    }}
                    onDragLeave={() => setDragOver(false)}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDragOver(false);
                      const file = e.dataTransfer.files?.[0];
                      if (file) void handleFileUpload(file);
                    }}
                    className={`rounded-md border border-dashed p-5 text-center transition-colors ${
                      dragOver
                        ? 'border-blue-500 bg-blue-50/50 dark:bg-blue-950/20'
                        : 'border-zinc-300 dark:border-zinc-700 bg-zinc-50/60 dark:bg-zinc-900/40'
                    }`}
                  >
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".json,.md,.markdown,.txt,.csv"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) void handleFileUpload(file);
                        e.target.value = '';
                      }}
                      className="hidden"
                    />
                    <FileText className="w-6 h-6 text-zinc-400 mx-auto mb-2" />
                    <div className="text-xs font-medium text-zinc-800 dark:text-zinc-200">
                      {parsingList
                        ? 'Parsing sidebar list...'
                        : uploadedFilename
                        ? `Loaded: ${uploadedFilename}`
                        : 'Drop your Sidebar List file here'}
                    </div>
                    <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-1">
                      Supports <span className="font-mono">.json</span> (canonical),{' '}
                      <span className="font-mono">.md</span>, <span className="font-mono">.txt</span>,{' '}
                      <span className="font-mono">.csv</span>
                    </p>
                    <button
                      type="button"
                      disabled={parsingList}
                      onClick={() => fileInputRef.current?.click()}
                      className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      <span>{uploadedFilename ? 'Choose Another File' : 'Select Sidebar File'}</span>
                    </button>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <select
                        value={pasteFormat}
                        onChange={(e) => setPasteFormat(e.target.value as PasteFormatChoice)}
                        aria-label="Sidebar text format"
                        className="px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                      >
                        <option value="auto">Auto-detect format</option>
                        <option value="json">JSON</option>
                        <option value="markdown">Markdown</option>
                        <option value="text">Plain Text</option>
                        <option value="csv">CSV</option>
                      </select>

                      <button
                        type="button"
                        onClick={() => {
                          setPasteText(SAMPLE_SIDEBAR_MARKDOWN);
                          setPasteFormat('markdown');
                        }}
                        className="text-[11px] text-blue-600 dark:text-blue-400 hover:underline font-medium"
                      >
                        Insert Markdown Example
                      </button>
                    </div>

                    <textarea
                      rows={6}
                      value={pasteText}
                      onChange={(e) => setPasteText(e.target.value)}
                      placeholder={`Paste your Project -> Chat list in JSON, Markdown, Plain Text, or CSV...\n\nExample:\n## Project Alpha\n- Chat Title 1\n- Chat Title 2`}
                      className="w-full px-3 py-2 text-xs font-mono rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 outline-none focus:border-blue-500 resize-y"
                    />

                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                        Only projects listed here are eligible for AI assignment.
                      </span>
                      <button
                        type="button"
                        disabled={parsingList || !pasteText.trim()}
                        onClick={() => void handleParseText()}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap"
                      >
                        {parsingList ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Check className="w-3.5 h-3.5" />
                        )}
                        <span>Parse List</span>
                      </button>
                    </div>
                  </div>
                )}

                {parseError && (
                  <div className="rounded-md border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/30 p-2.5 text-xs text-red-700 dark:text-red-300 flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{parseError}</span>
                  </div>
                )}

                {/* Parsed Hierarchy Tree */}
                {parsedList && (
                  <div className="border-t border-zinc-200 dark:border-zinc-800 pt-3 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="font-semibold text-zinc-800 dark:text-zinc-200 tabular-nums">
                        Detected {annotatedSidebarProjects.length} Project
                        {annotatedSidebarProjects.length === 1 ? '' : 's'} · {parsedList.total_chats}{' '}
                        Reference Chat{parsedList.total_chats === 1 ? '' : 's'}
                      </div>
                      <span className="text-[11px] font-mono uppercase text-zinc-500 dark:text-zinc-400">
                        {parsedList.detected_format}
                      </span>
                    </div>

                    {parsedList.warnings.length > 0 && (
                      <div className="rounded border border-amber-300 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/20 px-2.5 py-2 text-[11px] text-amber-800 dark:text-amber-300 space-y-0.5">
                        {parsedList.warnings.map((w, idx) => (
                          <div key={idx}>• {w}</div>
                        ))}
                      </div>
                    )}

                    <div className="border border-zinc-200 dark:border-zinc-800 rounded-md max-h-60 overflow-y-auto divide-y divide-zinc-200 dark:divide-zinc-800">
                      {annotatedSidebarProjects.map((proj) => {
                        const expanded = Boolean(expandedProjects[proj.name]);
                        return (
                          <div key={proj.name} className="bg-white dark:bg-[#12161F]">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedProjects((prev) => ({
                                  ...prev,
                                  [proj.name]: !prev[proj.name],
                                }))
                              }
                              className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left hover:bg-zinc-50 dark:hover:bg-zinc-900/40"
                            >
                              <div className="flex items-center gap-1.5 min-w-0">
                                {expanded ? (
                                  <ChevronDown className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                                ) : (
                                  <ChevronRight className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                                )}
                                <FolderKanban className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
                                <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                                  {proj.name}
                                </span>
                              </div>
                              <div className="flex items-center gap-2 text-[11px] tabular-nums shrink-0">
                                <span
                                  className={
                                    proj.exists_in_archive
                                      ? 'text-emerald-700 dark:text-emerald-400'
                                      : 'text-amber-700 dark:text-amber-400'
                                  }
                                >
                                  {proj.exists_in_archive ? 'Existing' : 'New on apply'}
                                </span>
                                <span className="text-zinc-400">·</span>
                                <span className="text-zinc-500 dark:text-zinc-400">
                                  {proj.chats.length} chat{proj.chats.length === 1 ? '' : 's'}
                                </span>
                              </div>
                            </button>

                            {expanded && proj.chats.length > 0 && (
                              <div className="px-7 pb-2 pt-0.5 space-y-1 text-[11px] text-zinc-600 dark:text-zinc-400">
                                {proj.chats.map((chat, i) => (
                                  <div key={`${chat.title}-${i}`} className="truncate">
                                    • {chat.title}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })}
                      {parsedList.ungrouped_chats.length > 0 && (
                        <div className="px-3 py-2 text-[11px] text-zinc-500 dark:text-zinc-400 bg-zinc-50/70 dark:bg-zinc-900/30 tabular-nums">
                          {parsedList.ungrouped_chats.length} ungrouped reference chat
                          {parsedList.ungrouped_chats.length === 1 ? '' : 's'} excluded from project targets.
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </section>

            {/* Step 2: Select Conversations to Process */}
            <section className="lg:col-span-7 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] flex flex-col overflow-hidden">
              <div className="px-4 py-3 border-b border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-700 dark:text-zinc-200">
                    2. Select Conversations to Sort
                  </h2>
                  <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                    Browse unclassified or existing archive conversations and check the chats to classify.
                  </p>
                </div>
                <div className="text-xs font-semibold text-blue-600 dark:text-blue-400 tabular-nums">
                  {selectedConvIds.length} selected
                </div>
              </div>

              <div className="p-4 space-y-3 flex-1 flex flex-col">
                {/* Filter Controls */}
                <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 text-xs">
                  <div className="sm:col-span-5 flex items-center gap-2 px-2.5 py-1.5 rounded-md border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 focus-within:border-blue-500">
                    <Search className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                    <input
                      value={convSearch}
                      onChange={(e) => setConvSearch(e.target.value)}
                      placeholder="Search titles or messages..."
                      aria-label="Search conversations to sort"
                      className="w-full bg-transparent outline-none text-xs"
                    />
                    {convSearch && (
                      <button
                        type="button"
                        onClick={() => setConvSearch('')}
                        className="text-zinc-400 hover:text-zinc-600"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>

                  <select
                    value={scopeFilter}
                    onChange={(e) => setScopeFilter(e.target.value)}
                    aria-label="Conversation scope filter"
                    className="sm:col-span-4 px-2.5 py-1.5 rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                  >
                    <option value="uncategorized">Unclassified / Unsorted Only</option>
                    <option value="all">All Active Conversations</option>
                    <option value="all_including_archived">All (Including Archived)</option>
                    <option value="in_projects">Already in Projects</option>
                    {projects.map((p) => (
                      <option key={p.id} value={`project:${p.id}`}>
                        Project: {p.name}
                      </option>
                    ))}
                  </select>

                  <select
                    value={sourceFilter}
                    onChange={(e) => setSourceFilter(e.target.value)}
                    aria-label="Source platform filter"
                    className="sm:col-span-3 px-2.5 py-1.5 rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                  >
                    <option value="">All Sources</option>
                    {availableSources.map((s) => (
                      <option key={s.source} value={s.source}>
                        {formatSourceLabel(s.source)} ({s.count})
                      </option>
                    ))}
                  </select>
                </div>

                {/* Selection Toolbar */}
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-600 dark:text-zinc-400">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={loadingConvs || selectingAllMatching || totalMatching === 0}
                      onClick={() => void handleSelectAllMatching()}
                      className="px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800 font-medium text-zinc-700 dark:text-zinc-200 disabled:opacity-40"
                    >
                      {selectingAllMatching
                        ? 'Selecting...'
                        : `Select All Matching (${totalMatching})`}
                    </button>
                    <button
                      type="button"
                      disabled={selectedConvIds.length === 0}
                      onClick={() => setSelectedConvIds([])}
                      className="px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-40"
                    >
                      Deselect All
                    </button>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer select-none pl-1">
                      <input
                        type="checkbox"
                        checked={showSelectedOnly}
                        onChange={(e) => setShowSelectedOnly(e.target.checked)}
                      />
                      <span>Show selected only</span>
                    </label>
                  </div>

                  <span className="tabular-nums">
                    {loadingConvs
                      ? 'Loading...'
                      : `Showing ${visibleConversations.length} of ${totalMatching} matching`}
                  </span>
                </div>

                {/* Conversation List Box */}
                <div className="border border-zinc-200 dark:border-zinc-800 rounded-md max-h-[340px] min-h-[220px] overflow-y-auto divide-y divide-zinc-200 dark:divide-zinc-800">
                  {loadingConvs && visibleConversations.length === 0 ? (
                    <div className="p-8 text-center text-xs text-zinc-500">
                      Loading archive conversations...
                    </div>
                  ) : visibleConversations.length === 0 ? (
                    <div className="p-8 text-center text-xs text-zinc-500 space-y-2">
                      <div>
                        {scopeFilter === 'uncategorized' && !convSearch && !sourceFilter
                          ? 'No unclassified conversations found. Switch the filter above to sort conversations already in projects.'
                          : 'No conversations match the current filter.'}
                      </div>
                      {(convSearch || sourceFilter || showSelectedOnly || scopeFilter === 'uncategorized') && (
                        <button
                          type="button"
                          onClick={() => {
                            setConvSearch('');
                            setSourceFilter('');
                            setShowSelectedOnly(false);
                            if (scopeFilter === 'uncategorized') setScopeFilter('all');
                          }}
                          className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 hover:underline font-medium"
                        >
                          <RotateCcw className="w-3 h-3" />
                          <span>
                            {scopeFilter === 'uncategorized' && !convSearch && !sourceFilter
                              ? 'Show All Active Conversations'
                              : 'Reset Filters'}
                          </span>
                        </button>
                      )}
                    </div>
                  ) : (
                    visibleConversations.map((c) => {
                      const checked = selectedConvIds.includes(c.id);
                      return (
                        <label
                          key={c.id}
                          className={`flex items-start justify-between gap-3 px-3 py-2.5 cursor-pointer transition-colors ${
                            checked
                              ? 'bg-blue-50/70 dark:bg-blue-950/20'
                              : 'hover:bg-zinc-50 dark:hover:bg-zinc-900/40'
                          }`}
                        >
                          <div className="flex items-start gap-2.5 min-w-0 flex-1">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleConvSelection(c.id)}
                              className="mt-0.5 shrink-0"
                            />
                            <div className="min-w-0 space-y-0.5">
                              <div className="text-xs font-medium text-zinc-900 dark:text-zinc-100 truncate">
                                {c.title}
                              </div>
                              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-zinc-500 dark:text-zinc-400 tabular-nums">
                                <span
                                  className={
                                    c.project_name
                                      ? 'text-zinc-700 dark:text-zinc-300 font-medium'
                                      : 'text-amber-700 dark:text-amber-400'
                                  }
                                >
                                  {c.project_name ? `Project: ${c.project_name}` : 'Unclassified'}
                                </span>
                                <span>·</span>
                                <span>{formatSourceLabel(c.source)}</span>
                                <span>·</span>
                                <span>{c.message_count} msgs</span>
                                <span>·</span>
                                <span>{formatDate(c.updated_at)}</span>
                              </div>
                            </div>
                          </div>
                        </label>
                      );
                    })
                  )}
                </div>
              </div>
            </section>
          </div>

          {/* Step 3: AI Configuration & Execution Control */}
          <section className="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-700 dark:text-zinc-200">
                  3. Run AI Classification
                </h2>
                <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                  Uses your configured AI provider to match selected conversations exclusively against your Reference Sidebar List projects.
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
              <label
                className={`flex items-start gap-2.5 p-3 rounded-md border cursor-pointer transition-colors ${
                  provider === 'ollama'
                    ? 'border-blue-600 bg-blue-50/40 dark:bg-blue-950/20'
                    : 'border-zinc-200 dark:border-zinc-800 hover:bg-zinc-50 dark:hover:bg-zinc-900/40'
                }`}
              >
                <input
                  type="radio"
                  name="sortProvider"
                  checked={provider === 'ollama'}
                  onChange={() => {
                    setProvider('ollama');
                    setConfirmExternalSend(false);
                  }}
                  className="mt-0.5"
                />
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-zinc-900 dark:text-zinc-100">
                    Ollama (Local)
                  </div>
                  <div className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate mt-0.5">
                    {ollamaChatModel ? `${ollamaChatModel} · ${ollamaUrl}` : 'No chat model selected'}
                  </div>
                </div>
              </label>

              <label
                className={`flex items-start gap-2.5 p-3 rounded-md border cursor-pointer transition-colors ${
                  provider === 'openai_compatible'
                    ? 'border-blue-600 bg-blue-50/40 dark:bg-blue-950/20'
                    : 'border-zinc-200 dark:border-zinc-800 hover:bg-zinc-50 dark:hover:bg-zinc-900/40'
                }`}
              >
                <input
                  type="radio"
                  name="sortProvider"
                  checked={provider === 'openai_compatible'}
                  onChange={() => {
                    setProvider('openai_compatible');
                    setConfirmExternalSend(false);
                  }}
                  className="mt-0.5"
                />
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-zinc-900 dark:text-zinc-100">
                    OpenAI-Compatible API
                  </div>
                  <div className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate mt-0.5">
                    {openaiUrl
                      ? `${openaiChatModel || 'Model not set'} · ${openaiUrl}`
                      : 'Not configured'}
                  </div>
                </div>
              </label>

              <label
                className={`flex items-start gap-2.5 p-3 rounded-md border cursor-pointer transition-colors ${
                  provider === 'gemini'
                    ? 'border-blue-600 bg-blue-50/40 dark:bg-blue-950/20'
                    : 'border-zinc-200 dark:border-zinc-800 hover:bg-zinc-50 dark:hover:bg-zinc-900/40'
                }`}
              >
                <input
                  type="radio"
                  name="sortProvider"
                  checked={provider === 'gemini'}
                  onChange={() => {
                    setProvider('gemini');
                    setConfirmExternalSend(false);
                  }}
                  className="mt-0.5"
                />
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-zinc-900 dark:text-zinc-100">
                    Google Gemini
                  </div>
                  <div className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate mt-0.5">
                    {stats?.gemini_configured
                      ? `Model: ${geminiChatModel}`
                      : 'Server key not configured'}
                  </div>
                </div>
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-4 pt-1">
              <div className="space-y-2 text-xs">
                <label className="flex items-center gap-2 cursor-pointer select-none text-zinc-700 dark:text-zinc-300">
                  <input
                    type="checkbox"
                    checked={useExactTitleMatch}
                    onChange={(e) => setUseExactTitleMatch(e.target.checked)}
                  />
                  <span>
                    Match exact chat titles from sidebar list first before calling AI
                  </span>
                </label>

                {provider !== 'ollama' && (
                  <label className="flex items-start gap-2 cursor-pointer select-none text-amber-800 dark:text-amber-300">
                    <input
                      type="checkbox"
                      checked={confirmExternalSend}
                      onChange={(e) => setConfirmExternalSend(e.target.checked)}
                      className="mt-0.5"
                    />
                    <span className="inline-flex items-center gap-1.5">
                      <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                      <span>
                        I confirm sending selected conversation titles and compact excerpts to{' '}
                        {provider === 'gemini' ? 'Google Gemini' : 'the OpenAI-Compatible endpoint'} for classification.
                      </span>
                    </span>
                  </label>
                )}

                {providerValidationError && (
                  <div className="text-[11px] text-amber-700 dark:text-amber-400">
                    {providerValidationError}{' '}
                    <button
                      type="button"
                      onClick={onOpenAiSettings}
                      className="underline font-medium hover:text-amber-900 dark:hover:text-amber-200"
                    >
                      Open AI Connections
                    </button>
                  </div>
                )}
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {job?.status === 'running' ? (
                  <button
                    type="button"
                    disabled={stoppingJob}
                    onClick={() => void handleStopSorting()}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-md bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
                  >
                    <Square className="w-3.5 h-3.5 fill-current" />
                    <span>{stoppingJob ? 'Stopping...' : 'Stop Sorting'}</span>
                  </button>
                ) : (
                  <>
                    {canRetryJob && (
                      <button
                        type="button"
                        disabled={retryingJob}
                        onClick={() => void handleRetrySorting()}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-md border border-amber-400 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/40 disabled:opacity-50"
                      >
                        {retryingJob ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <RotateCcw className="w-3.5 h-3.5" />
                        )}
                        <span>{retryingJob ? 'Retrying...' : 'Retry Failed / Remaining'}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={!canStartSort}
                      onClick={() => void handleStartSorting()}
                      className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40"
                    >
                      {startingJob ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Play className="w-3.5 h-3.5 fill-current" />
                      )}
                      <span>
                        Start Context AI Sort ({selectedConvIds.length} chat
                        {selectedConvIds.length === 1 ? '' : 's'})
                      </span>
                    </button>
                  </>
                )}
              </div>
            </div>

            {jobError && (
              <div className="rounded-md border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/30 p-3 text-xs text-red-700 dark:text-red-300 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{jobError}</span>
              </div>
            )}
          </section>

          {/* Step 4: Progress Monitor & Review Suggestions Table */}
          {job && (
            <section className="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] overflow-hidden">
              {/* Progress Summary Header */}
              <div className="px-4 py-3.5 border-b border-zinc-200 dark:border-zinc-800 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2 text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                      {job.status === 'running' && (
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600 dark:text-blue-400" />
                      )}
                      <span>
                        {job.status === 'running'
                          ? 'Sorting in Progress'
                          : job.status === 'completed'
                          ? 'Sorting Completed'
                          : job.status === 'stopped'
                          ? 'Sorting Stopped (Partial Results Preserved)'
                          : 'Sorting Finished with Errors'}
                      </span>
                      {job.model_label && (
                        <span className="font-normal text-zinc-500 dark:text-zinc-400">
                          · {job.model_label}
                        </span>
                      )}
                    </div>
                    {job.status === 'running' && job.current_conversation_title && (
                      <div className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate max-w-2xl">
                        Inspecting: {job.current_conversation_title}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums text-zinc-600 dark:text-zinc-300">
                    <span className="font-semibold">
                      {job.processed} / {job.total} ({progressPct}%)
                    </span>
                    <span className="text-zinc-400">·</span>
                    <span className="text-blue-600 dark:text-blue-400">
                      {job.suggested_count} suggested
                    </span>
                    <span className="text-zinc-400">·</span>
                    <span>{job.unchanged_count} already matched</span>
                    <span className="text-zinc-400">·</span>
                    <span>{job.no_match_count} no match</span>
                    {job.error_count > 0 && (
                      <>
                        <span className="text-zinc-400">·</span>
                        <span className="text-red-600 dark:text-red-400">
                          {job.error_count} error{job.error_count === 1 ? '' : 's'}
                        </span>
                      </>
                    )}
                  </div>
                </div>

                {/* Progress Bar */}
                <div className="h-1.5 w-full rounded-full bg-zinc-200 dark:bg-zinc-800 overflow-hidden">
                  <div
                    className={`h-full transition-all duration-200 ${
                      job.status === 'stopped'
                        ? 'bg-amber-500'
                        : job.status === 'error'
                        ? 'bg-red-600'
                        : 'bg-blue-600'
                    }`}
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
              </div>

              {/* Filter Tabs & Bulk Approval Actions */}
              <div className="px-4 py-2.5 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/30 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-1">
                  {(
                    [
                      ['all', `All (${job.results.length})`],
                      ['suggested', `Suggested Changes (${job.suggested_count})`],
                      ['unchanged', `Already in Project (${job.unchanged_count})`],
                      ['no_match', `No Match (${job.no_match_count})`],
                      ['error', `Errors (${job.error_count})`],
                    ] as const
                  ).map(([tabKey, label]) => (
                    <button
                      key={tabKey}
                      type="button"
                      onClick={() => setReviewTab(tabKey)}
                      className={`px-2.5 py-1 rounded font-medium tabular-nums transition-colors ${
                        reviewTab === tabKey
                          ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
                          : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200/70 dark:hover:bg-zinc-800'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => handleBulkApprove('all_suggested')}
                    className="px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800 font-medium"
                  >
                    Approve All Suggested
                  </button>
                  <button
                    type="button"
                    onClick={() => handleBulkApprove('high_confidence')}
                    className="px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800 font-medium"
                  >
                    Approve High Confidence
                  </button>
                  <button
                    type="button"
                    onClick={() => handleBulkApprove('clear')}
                    className="px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                  >
                    Clear Approvals
                  </button>
                </div>
              </div>

              {/* Suggestions Review Table */}
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-zinc-200 dark:border-zinc-800 text-[11px] uppercase tracking-wider text-zinc-500 dark:text-zinc-400 bg-zinc-50/40 dark:bg-zinc-900/20">
                      <th className="py-2.5 pl-4 pr-2 w-10">Approve</th>
                      <th className="py-2.5 px-3">Conversation</th>
                      <th className="py-2.5 px-3">Current Project</th>
                      <th className="py-2.5 px-3 min-w-[210px]">Target Project</th>
                      <th className="py-2.5 px-3">Match &amp; Confidence</th>
                      <th className="py-2.5 pl-3 pr-4">Reason</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
                    {filteredResults.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="py-8 text-center text-zinc-500 dark:text-zinc-400">
                          {job.status === 'running'
                            ? 'Waiting for first classification result...'
                            : 'No rows match this filter.'}
                        </td>
                      </tr>
                    ) : (
                      filteredResults.map((item) => {
                        const effectiveTarget = getEffectiveTargetProject(item);
                        const actionable = isActionableChange(item);
                        const approved = Boolean(approvedMap[item.conversation_id]) && actionable;
                        const selectValue = effectiveTarget ?? NO_PROJECT_VALUE;

                        return (
                          <tr
                            key={item.conversation_id}
                            className={`transition-colors ${
                              approved
                                ? 'bg-blue-50/40 dark:bg-blue-950/15'
                                : 'hover:bg-zinc-50/80 dark:hover:bg-zinc-900/30'
                            }`}
                          >
                            <td className="py-2.5 pl-4 pr-2 align-top">
                              <input
                                type="checkbox"
                                checked={approved}
                                disabled={!actionable}
                                onChange={(e) =>
                                  setApprovedMap((prev) => ({
                                    ...prev,
                                    [item.conversation_id]: e.target.checked,
                                  }))
                                }
                                aria-label={`Approve sorting for ${item.conversation_title}`}
                                className="mt-0.5"
                              />
                            </td>

                            <td className="py-2.5 px-3 align-top max-w-xs">
                              <button
                                type="button"
                                onClick={() => onOpenConversation(item.conversation_id)}
                                className="font-medium text-zinc-900 dark:text-zinc-100 hover:text-blue-600 dark:hover:text-blue-400 text-left line-clamp-1"
                              >
                                {item.conversation_title}
                              </button>
                              <div className="text-[11px] text-zinc-500 dark:text-zinc-400 tabular-nums mt-0.5">
                                {formatSourceLabel(item.source)} · {item.message_count} msgs
                              </div>
                            </td>

                            <td className="py-2.5 px-3 align-top whitespace-nowrap text-zinc-600 dark:text-zinc-300">
                              {item.current_project_name || (
                                <span className="text-zinc-400">Unclassified</span>
                              )}
                            </td>

                            <td className="py-2.5 px-3 align-top">
                              <select
                                value={selectValue}
                                onChange={(e) => {
                                  const raw = e.target.value;
                                  const nextTarget = raw === NO_PROJECT_VALUE ? null : raw;
                                  setOverrideProjectMap((prev) => ({
                                    ...prev,
                                    [item.conversation_id]: nextTarget,
                                  }));
                                  const currentLower = (item.current_project_name || '')
                                    .trim()
                                    .toLowerCase();
                                  const nextLower = (nextTarget || '').trim().toLowerCase();
                                  setApprovedMap((prev) => ({
                                    ...prev,
                                    [item.conversation_id]: nextLower !== currentLower,
                                  }));
                                }}
                                aria-label={`Target project for ${item.conversation_title}`}
                                className="w-full px-2 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs"
                              >
                                <option value={NO_PROJECT_VALUE}>Keep Unclassified / No Project</option>
                                {projectDropdownOptions.sidebarNames.length > 0 && (
                                  <optgroup label="Sidebar List Projects">
                                    {projectDropdownOptions.sidebarNames.map((p) => (
                                      <option key={`sb:${p.name}`} value={p.name}>
                                        {p.name} {p.exists ? '' : '(New)'}
                                      </option>
                                    ))}
                                  </optgroup>
                                )}
                                {projectDropdownOptions.extraArchiveProjects.length > 0 && (
                                  <optgroup label="Existing Archive Projects">
                                    {projectDropdownOptions.extraArchiveProjects.map((p) => (
                                      <option key={`arch:${p.name}`} value={p.name}>
                                        {p.name}
                                      </option>
                                    ))}
                                  </optgroup>
                                )}
                              </select>
                            </td>

                            <td className="py-2.5 px-3 align-top whitespace-nowrap">
                              {item.status === 'error' ? (
                                <span className="text-red-600 dark:text-red-400 font-medium">
                                  Error
                                </span>
                              ) : item.status === 'no_match' && !effectiveTarget ? (
                                <span className="text-zinc-500 dark:text-zinc-400">No Match</span>
                              ) : (
                                <div className="space-y-0.5">
                                  <div
                                    className={`font-medium ${
                                      item.confidence === 'high'
                                        ? 'text-emerald-700 dark:text-emerald-400'
                                        : item.confidence === 'medium'
                                        ? 'text-blue-700 dark:text-blue-400'
                                        : 'text-amber-700 dark:text-amber-400'
                                    }`}
                                  >
                                    {formatConfidenceLabel(item.confidence)} Confidence
                                  </div>
                                  <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                                    {formatMethodLabel(item.match_method)}
                                  </div>
                                </div>
                              )}
                            </td>

                            <td className="py-2.5 pl-3 pr-4 align-top text-zinc-600 dark:text-zinc-300 max-w-md">
                              <p className="text-[11px] leading-relaxed">
                                {item.error || item.reason}
                              </p>
                              {item.matched_example_title && (
                                <div className="text-[11px] text-zinc-400 mt-0.5 truncate">
                                  Sidebar entry: {item.matched_example_title}
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>

              {/* Sticky Apply Footer */}
              <div className="px-4 py-3 border-t border-zinc-200 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-900/40 flex flex-wrap items-center justify-between gap-3">
                <div className="text-xs text-zinc-600 dark:text-zinc-300 tabular-nums space-y-0.5">
                  <div className="font-semibold">
                    {approvedDecisions.length} approved change
                    {approvedDecisions.length === 1 ? '' : 's'} ready to apply
                  </div>
                  {newProjectsToCreate.length > 0 && (
                    <div className="text-[11px] text-amber-700 dark:text-amber-400">
                      Will create {newProjectsToCreate.length} new project
                      {newProjectsToCreate.length === 1 ? '' : 's'}:{' '}
                      {newProjectsToCreate.join(', ')}
                    </div>
                  )}
                  {applyError && (
                    <div className="text-[11px] text-red-600 dark:text-red-400">{applyError}</div>
                  )}
                </div>

                <button
                  type="button"
                  disabled={approvedDecisions.length === 0 || applying}
                  onClick={() => void handleApplyApproved()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-md bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-40 whitespace-nowrap"
                >
                  {applying ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Check className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {applying
                      ? 'Applying Changes...'
                      : `Apply Selected Changes (${approvedDecisions.length})`}
                  </span>
                </button>
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
};
