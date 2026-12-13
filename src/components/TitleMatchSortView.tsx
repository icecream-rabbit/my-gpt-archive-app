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
  ListChecks,
  Loader2,
  Play,
  RotateCcw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatDate, formatSourceLabel } from '../lib/format';
import type {
  ApplySortResult,
  ConversationSummary,
  ParsedTitleMatchSource,
  Project,
  SidebarProjectGroup,
  TitleMatchItem,
  TitleMatchPreviewResult,
} from '../types/archive';

interface TitleMatchSortViewProps {
  activeProfileId: string;
  projects: Project[];
  initialConversationIds?: string[];
  onClearInitialIds?: () => void;
  onRefreshAll: () => Promise<void>;
  onOpenConversation: (conversationId: string) => void;
}

type InputMode = 'upload' | 'paste';
type PasteFormatChoice = 'auto' | 'text' | 'markdown' | 'json' | 'csv';
type TargetScopeFilter = 'uncategorized' | 'all' | 'all_including_archived' | 'in_projects' | string;
type PreviewFilterTab = 'all' | 'matched' | 'unchanged' | 'unmatched' | 'conflicts';

const NO_PROJECT_VALUE = '__NO_PROJECT__';

const SAMPLE_TITLE_LIST = `## Florence Research
- Medici Banking & Trade Routes
- Renaissance Architecture Notes

## Software Engineering
- TypeScript Strict Mode Migration
- SQLite FTS5 Query Tuning`;

export const TitleMatchSortView: React.FC<TitleMatchSortViewProps> = ({
  activeProfileId,
  projects,
  initialConversationIds = [],
  onClearInitialIds,
  onRefreshAll,
  onOpenConversation,
}) => {
  // 1. Project Title List State (100% offline, supports multiple .txt files)
  const [inputMode, setInputMode] = useState<InputMode>('upload');
  const [pasteFormat, setPasteFormat] = useState<PasteFormatChoice>('auto');
  const [pasteText, setPasteText] = useState('');
  const [uploadedNames, setUploadedNames] = useState<string[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [parseError, setParseError] = useState<string | null>(null);
  const [parsedSource, setParsedSource] = useState<ParsedTitleMatchSource | null>(null);
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({});
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // 2. Conversation Selector State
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

  // 3. Preview & Apply State
  const [runningPreview, setRunningPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [preview, setPreview] = useState<TitleMatchPreviewResult | null>(null);
  const [reviewTab, setReviewTab] = useState<PreviewFilterTab>('all');
  const [approvedMap, setApprovedMap] = useState<Record<string, boolean>>({});
  const [overrideProjectMap, setOverrideProjectMap] = useState<Record<string, string | null>>({});

  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [applyResult, setApplyResult] = useState<ApplySortResult | null>(null);

  useEffect(() => {
    setPreview(null);
    setPreviewError(null);
    setApprovedMap({});
    setOverrideProjectMap({});
    setApplyResult(null);
    setApplyError(null);
  }, [activeProfileId]);

  useEffect(() => {
    if (initialConversationIds.length > 0) {
      setSelectedConvIds(initialConversationIds);
      setScopeFilter('all');
      onClearInitialIds?.();
    }
  }, [initialConversationIds, onClearInitialIds]);

  const annotatedProjectLists: SidebarProjectGroup[] = useMemo(() => {
    if (!parsedSource) return [];
    const byLowerName = new Map(projects.map((p) => [p.name.trim().toLowerCase(), p]));
    return parsedSource.projects.map((grp) => {
      const match = byLowerName.get(grp.name.trim().toLowerCase());
      return {
        ...grp,
        exists_in_archive: Boolean(match),
        existing_project_id: match ? match.id : null,
      };
    });
  }, [parsedSource, projects]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedConvSearch(convSearch.trim()), 200);
    return () => clearTimeout(t);
  }, [convSearch]);

  useEffect(() => {
    api
      .listConversationSources()
      .then((res) => setAvailableSources(res.sources || []))
      .catch(() => {});
  }, [activeProfileId, applyResult]);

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
    } catch {
      // ignore abort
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

  const applyParsedSource = (res: ParsedTitleMatchSource) => {
    setParsedSource(res);
    setParseError(null);
    const expanded: Record<string, boolean> = {};
    res.projects.slice(0, 6).forEach((p) => {
      expanded[p.name] = true;
    });
    setExpandedProjects(expanded);
  };

  const handleUploadFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    setParsing(true);
    setParseError(null);
    setUploadedNames(files.map((f) => f.name));
    try {
      const res = await api.parseTitleMatchFiles(files);
      applyParsedSource(res);
    } catch (err) {
      setParsedSource(null);
      setParseError(err instanceof Error ? err.message : 'Failed to parse Project title files.');
    } finally {
      setParsing(false);
    }
  };

  const handleParseText = async () => {
    if (!pasteText.trim()) {
      setParseError('Paste a Project title list before parsing.');
      return;
    }
    setParsing(true);
    setParseError(null);
    setUploadedNames([]);
    try {
      const res = await api.parseTitleMatchText(
        pasteText,
        pasteFormat === 'auto' ? undefined : pasteFormat
      );
      applyParsedSource(res);
    } catch (err) {
      setParsedSource(null);
      setParseError(err instanceof Error ? err.message : 'Failed to parse Project title list.');
    } finally {
      setParsing(false);
    }
  };

  const handleRunPreview = async () => {
    if (annotatedProjectLists.length === 0 || selectedConvIds.length === 0 || runningPreview) return;
    setRunningPreview(true);
    setPreviewError(null);
    setApplyError(null);
    setApplyResult(null);
    setOverrideProjectMap({});
    setReviewTab('all');

    try {
      const res = await api.previewTitleMatchSort({
        conversation_ids: selectedConvIds,
        project_lists: annotatedProjectLists,
      });
      setPreview(res);
      const nextApprovals: Record<string, boolean> = {};
      for (const item of res.items) {
        if (item.status === 'matched' && item.suggested_project_name) {
          nextApprovals[item.conversation_id] = true;
        }
      }
      setApprovedMap(nextApprovals);
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : 'Title Match preview failed.');
    } finally {
      setRunningPreview(false);
    }
  };

  const projectDropdownOptions = useMemo(() => {
    const listNames = annotatedProjectLists.map((p) => ({
      name: p.name,
      exists: Boolean(p.exists_in_archive),
    }));
    const listLower = new Set(listNames.map((s) => s.name.trim().toLowerCase()));
    const extraArchiveProjects = projects
      .filter((p) => !listLower.has(p.name.trim().toLowerCase()))
      .map((p) => ({ name: p.name, exists: true }));
    return { listNames, extraArchiveProjects };
  }, [annotatedProjectLists, projects]);

  const getEffectiveTargetProject = useCallback(
    (item: TitleMatchItem): string | null => {
      if (Object.prototype.hasOwnProperty.call(overrideProjectMap, item.conversation_id)) {
        return overrideProjectMap[item.conversation_id];
      }
      return item.suggested_project_name;
    },
    [overrideProjectMap]
  );

  const isActionableChange = useCallback(
    (item: TitleMatchItem): boolean => {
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

  const filteredItems = useMemo(() => {
    if (!preview) return [];
    if (reviewTab === 'all') return preview.items;
    if (reviewTab === 'conflicts') return preview.items.filter((i) => i.is_conflict);
    return preview.items.filter((i) => i.status === reviewTab);
  }, [preview, reviewTab]);

  const approvedDecisions = useMemo(() => {
    if (!preview) return [];
    const list: Array<{ conversation_id: string; target_project_name: string | null }> = [];
    for (const item of preview.items) {
      if (!approvedMap[item.conversation_id]) continue;
      if (!isActionableChange(item)) continue;
      list.push({
        conversation_id: item.conversation_id,
        target_project_name: getEffectiveTargetProject(item),
      });
    }
    return list;
  }, [preview, approvedMap, isActionableChange, getEffectiveTargetProject]);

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

  const handleBulkApprove = (mode: 'all_matched' | 'clear') => {
    if (!preview) return;
    if (mode === 'clear') {
      setApprovedMap({});
      return;
    }
    const next: Record<string, boolean> = { ...approvedMap };
    for (const item of preview.items) {
      if (item.status === 'matched' && isActionableChange(item)) {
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
      const res = await api.applyTitleMatchSort(approvedDecisions);
      setApplyResult(res);
      await onRefreshAll();
      const decisionMap = new Map(
        approvedDecisions.map((d) => [d.conversation_id, d.target_project_name])
      );
      setPreview((prev) =>
        prev
          ? {
              ...prev,
              items: prev.items.map((item) => {
                if (!decisionMap.has(item.conversation_id)) return item;
                const appliedProject = decisionMap.get(item.conversation_id) || null;
                return {
                  ...item,
                  current_project_name: appliedProject,
                  suggested_project_name: appliedProject,
                  suggested_project_exists: Boolean(appliedProject),
                  status: appliedProject ? 'unchanged' : 'unmatched',
                };
              }),
            }
          : null
      );
      setApprovedMap({});
      setOverrideProjectMap({});
    } catch (err) {
      setApplyError(
        err instanceof Error ? err.message : 'Failed to apply Title Match assignments.'
      );
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-[#F9F9F8] dark:bg-[#0B0E14]">
      {/* Page Header */}
      <div className="shrink-0 border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] px-6 py-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <ListChecks className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
            <h1 className="text-base font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
              Title Match Sort (Offline Program)
            </h1>
          </div>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
            Compare conversation titles directly against Project TXT title lists with zero AI calls and zero message reads. Ambiguous duplicate titles stay Unmatched.
          </p>
        </div>

        <div className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/80 bg-emerald-50/70 dark:bg-emerald-950/25 px-2.5 py-1 rounded">
          100% Offline · Titles Only
        </div>
      </div>

      {/* Main Scrollable Workspace */}
      <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
        <div className="max-w-6xl mx-auto space-y-5">
          {applyResult && (
            <div className="rounded-lg border border-emerald-300 dark:border-emerald-800 bg-emerald-50/70 dark:bg-emerald-950/25 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-start gap-2.5 text-emerald-900 dark:text-emerald-200">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <div className="font-semibold tabular-nums">
                    Applied {applyResult.applied_count} Title Match project assignment
                    {applyResult.applied_count === 1 ? '' : 's'}
                    {applyResult.created_projects.length > 0
                      ? ` · Created ${applyResult.created_projects.length} project${
                          applyResult.created_projects.length === 1 ? '' : 's'
                        } (${applyResult.created_projects.map((p) => p.name).join(', ')})`
                      : ''}
                    {applyResult.skipped_count > 0 ? ` · ${applyResult.skipped_count} unchanged` : ''}
                  </div>
                  <div className="text-emerald-800/80 dark:text-emerald-300/80">
                    Conversation IDs, folder assignments, tags, and message content remain intact.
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

          {/* Setup Grid */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {/* Step 1: Project TXT Title Lists */}
            <section className="lg:col-span-5 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] flex flex-col overflow-hidden">
              <div className="px-4 py-3 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-700 dark:text-zinc-200">
                    1. Project Title Lists
                  </h2>
                  <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                    Upload one or more Project <span className="font-mono">.txt</span> files (filename becomes Project if no headers) or paste a grouped list.
                  </p>
                </div>
                {parsedSource && (
                  <button
                    type="button"
                    onClick={() => {
                      setParsedSource(null);
                      setParseError(null);
                      setUploadedNames([]);
                    }}
                    className="inline-flex items-center gap-1 text-[11px] text-zinc-500 hover:text-red-600 dark:hover:text-red-400"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>Clear</span>
                  </button>
                )}
              </div>

              <div className="p-4 space-y-3 flex-1 flex flex-col">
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
                    <span>Upload Project Files</span>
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
                    <span>Paste Title List</span>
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
                      if (e.dataTransfer.files?.length) {
                        void handleUploadFiles(e.dataTransfer.files);
                      }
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
                      multiple
                      accept=".txt,.md,.markdown,.json,.csv"
                      onChange={(e) => {
                        if (e.target.files?.length) {
                          void handleUploadFiles(e.target.files);
                        }
                        e.target.value = '';
                      }}
                      className="hidden"
                    />
                    <FileText className="w-6 h-6 text-zinc-400 mx-auto mb-2" />
                    <div className="text-xs font-medium text-zinc-800 dark:text-zinc-200">
                      {parsing
                        ? 'Reading Project title lists...'
                        : uploadedNames.length > 0
                        ? `Loaded ${uploadedNames.length} file${uploadedNames.length === 1 ? '' : 's'}: ${uploadedNames
                            .slice(0, 3)
                            .join(', ')}${uploadedNames.length > 3 ? ` +${uploadedNames.length - 3} more` : ''}`
                        : 'Drop one or more Project TXT files here'}
                    </div>
                    <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-1">
                      Supports multiple <span className="font-mono">.txt</span> files (e.g.{' '}
                      <span className="font-mono">Work.txt</span>,{' '}
                      <span className="font-mono">Research.txt</span>) plus{' '}
                      <span className="font-mono">.md</span>, <span className="font-mono">.csv</span>,{' '}
                      <span className="font-mono">.json</span>
                    </p>
                    <button
                      type="button"
                      disabled={parsing}
                      onClick={() => fileInputRef.current?.click()}
                      className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      <span>{uploadedNames.length > 0 ? 'Select Different Files' : 'Select Project Files'}</span>
                    </button>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <select
                        value={pasteFormat}
                        onChange={(e) => setPasteFormat(e.target.value as PasteFormatChoice)}
                        aria-label="Title list format"
                        className="px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                      >
                        <option value="auto">Auto-detect format</option>
                        <option value="text">Plain Text</option>
                        <option value="markdown">Markdown</option>
                        <option value="json">JSON</option>
                        <option value="csv">CSV</option>
                      </select>

                      <button
                        type="button"
                        onClick={() => {
                          setPasteText(SAMPLE_TITLE_LIST);
                          setPasteFormat('markdown');
                        }}
                        className="text-[11px] text-blue-600 dark:text-blue-400 hover:underline font-medium"
                      >
                        Insert Example
                      </button>
                    </div>

                    <textarea
                      rows={6}
                      value={pasteText}
                      onChange={(e) => setPasteText(e.target.value)}
                      placeholder={`Project Alpha:\n  Conversation Title 1\n  Conversation Title 2`}
                      className="w-full px-3 py-2 text-xs font-mono rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 outline-none focus:border-blue-500 resize-y"
                    />

                    <div className="flex justify-end">
                      <button
                        type="button"
                        disabled={parsing || !pasteText.trim()}
                        onClick={() => void handleParseText()}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
                      >
                        {parsing ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Check className="w-3.5 h-3.5" />
                        )}
                        <span>Parse Title Lists</span>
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

                {parsedSource && (
                  <div className="border-t border-zinc-200 dark:border-zinc-800 pt-3 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="font-semibold text-zinc-800 dark:text-zinc-200 tabular-nums">
                        {annotatedProjectLists.length} Project
                        {annotatedProjectLists.length === 1 ? '' : 's'} · {parsedSource.total_chats}{' '}
                        Title{parsedSource.total_chats === 1 ? '' : 's'}
                      </div>
                      {parsedSource.conflicts.length > 0 && (
                        <span className="text-[11px] font-medium text-amber-700 dark:text-amber-300 tabular-nums">
                          {parsedSource.conflicts.length} Cross-Project Conflict
                          {parsedSource.conflicts.length === 1 ? '' : 's'}
                        </span>
                      )}
                    </div>

                    {parsedSource.conflicts.length > 0 && (
                      <div className="rounded border border-amber-300 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/20 px-2.5 py-2 text-[11px] text-amber-900 dark:text-amber-200 space-y-1">
                        <div className="font-semibold">
                          Duplicate Titles Found Across Multiple Projects:
                        </div>
                        <ul className="space-y-0.5 max-h-24 overflow-y-auto">
                          {parsedSource.conflicts.map((c) => (
                            <li key={c.normalized_title}>
                              <span className="font-medium">&ldquo;{c.display_title}&rdquo;</span> →{' '}
                              {c.projects.join(', ')} (will stay Unmatched)
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    <div className="border border-zinc-200 dark:border-zinc-800 rounded-md max-h-56 overflow-y-auto divide-y divide-zinc-200 dark:divide-zinc-800">
                      {annotatedProjectLists.map((proj) => {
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
                                <FolderKanban className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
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
                                  {proj.chats.length} title{proj.chats.length === 1 ? '' : 's'}
                                </span>
                              </div>
                            </button>

                            {expanded && proj.chats.length > 0 && (
                              <div className="px-7 pb-2 pt-0.5 space-y-1 text-[11px] text-zinc-600 dark:text-zinc-400">
                                {proj.chats.map((chat, idx) => (
                                  <div key={`${chat.title}-${idx}`} className="truncate">
                                    • {chat.title}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </section>

            {/* Step 2: Select Conversations */}
            <section className="lg:col-span-7 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] flex flex-col overflow-hidden">
              <div className="px-4 py-3 border-b border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-700 dark:text-zinc-200">
                    2. Select Conversations to Match by Title
                  </h2>
                  <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                    Compares conversation titles only. Messages are never read or sent anywhere.
                  </p>
                </div>
                <div className="text-xs font-semibold text-blue-600 dark:text-blue-400 tabular-nums">
                  {selectedConvIds.length} selected
                </div>
              </div>

              <div className="p-4 space-y-3 flex-1 flex flex-col">
                <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 text-xs">
                  <div className="sm:col-span-5 flex items-center gap-2 px-2.5 py-1.5 rounded-md border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 focus-within:border-blue-500">
                    <Search className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                    <input
                      value={convSearch}
                      onChange={(e) => setConvSearch(e.target.value)}
                      placeholder="Filter by title..."
                      aria-label="Filter conversations"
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

                <div className="border border-zinc-200 dark:border-zinc-800 rounded-md max-h-[320px] min-h-[200px] overflow-y-auto divide-y divide-zinc-200 dark:divide-zinc-800">
                  {loadingConvs && visibleConversations.length === 0 ? (
                    <div className="p-8 text-center text-xs text-zinc-500">
                      Loading conversations...
                    </div>
                  ) : visibleConversations.length === 0 ? (
                    <div className="p-8 text-center text-xs text-zinc-500 space-y-2">
                      <div>
                        {scopeFilter === 'uncategorized' && !convSearch && !sourceFilter
                          ? 'No unclassified conversations found. Switch the scope above to check other conversations.'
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
                          <span>Reset Filters</span>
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
                                <span>{formatDate(c.updated_at)}</span>
                              </div>
                            </div>
                          </div>
                        </label>
                      );
                    })
                  )}
                </div>

                <div className="pt-1 flex flex-wrap items-center justify-between gap-3">
                  <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                    Matches trimmed, case-insensitive titles. Exact casing preferred; duplicates across Projects stay Unmatched.
                  </span>
                  <button
                    type="button"
                    disabled={
                      runningPreview ||
                      annotatedProjectLists.length === 0 ||
                      selectedConvIds.length === 0
                    }
                    onClick={() => void handleRunPreview()}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-md bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-40 whitespace-nowrap"
                  >
                    {runningPreview ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Play className="w-3.5 h-3.5 fill-current" />
                    )}
                    <span>
                      Preview Title Matches ({selectedConvIds.length})
                    </span>
                  </button>
                </div>

                {previewError && (
                  <div className="rounded-md border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/30 p-2.5 text-xs text-red-700 dark:text-red-300 flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{previewError}</span>
                  </div>
                )}
              </div>
            </section>
          </div>

          {/* Step 3: Preview & Apply Table */}
          {preview && (
            <section className="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] overflow-hidden">
              <div className="px-4 py-3.5 border-b border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-3">
                <div className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                  Title Match Preview (No Changes Applied Yet)
                </div>

                <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums text-zinc-600 dark:text-zinc-300">
                  <span className="font-semibold">{preview.summary.total} checked</span>
                  <span className="text-zinc-400">·</span>
                  <span className="text-emerald-700 dark:text-emerald-400">
                    {preview.summary.matched_count} new match
                  </span>
                  <span className="text-zinc-400">·</span>
                  <span>{preview.summary.unchanged_count} already matched</span>
                  <span className="text-zinc-400">·</span>
                  <span>{preview.summary.unmatched_count} unmatched</span>
                  {preview.summary.conflict_count > 0 && (
                    <>
                      <span className="text-zinc-400">·</span>
                      <span className="text-amber-700 dark:text-amber-300">
                        {preview.summary.conflict_count} conflict
                        {preview.summary.conflict_count === 1 ? '' : 's'}
                      </span>
                    </>
                  )}
                </div>
              </div>

              <div className="px-4 py-2.5 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/30 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-1">
                  {(
                    [
                      ['all', `All (${preview.items.length})`],
                      ['matched', `Matched Changes (${preview.summary.matched_count})`],
                      ['unchanged', `Already in Project (${preview.summary.unchanged_count})`],
                      ['unmatched', `Unmatched (${preview.summary.unmatched_count})`],
                      ['conflicts', `Conflicts (${preview.summary.conflict_count})`],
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
                    onClick={() => handleBulkApprove('all_matched')}
                    className="px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800 font-medium"
                  >
                    Approve All Matched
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

              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-zinc-200 dark:border-zinc-800 text-[11px] uppercase tracking-wider text-zinc-500 dark:text-zinc-400 bg-zinc-50/40 dark:bg-zinc-900/20">
                      <th className="py-2.5 pl-4 pr-2 w-10">Approve</th>
                      <th className="py-2.5 px-3">Conversation Title</th>
                      <th className="py-2.5 px-3">Current Project</th>
                      <th className="py-2.5 px-3 min-w-[210px]">Target Project</th>
                      <th className="py-2.5 px-3">Match Type</th>
                      <th className="py-2.5 pl-3 pr-4">Details</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
                    {filteredItems.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="py-8 text-center text-zinc-500 dark:text-zinc-400">
                          No rows match this filter.
                        </td>
                      </tr>
                    ) : (
                      filteredItems.map((item) => {
                        const effectiveTarget = getEffectiveTargetProject(item);
                        const actionable = isActionableChange(item);
                        const approved = Boolean(approvedMap[item.conversation_id]) && actionable;
                        const selectValue = effectiveTarget ?? NO_PROJECT_VALUE;

                        return (
                          <tr
                            key={item.conversation_id}
                            className={`transition-colors ${
                              approved
                                ? 'bg-emerald-50/40 dark:bg-emerald-950/15'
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
                                aria-label={`Approve title match for ${item.conversation_title}`}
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
                                {formatSourceLabel(item.source)}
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
                                <option value={NO_PROJECT_VALUE}>Keep Unmatched / No Project</option>
                                {projectDropdownOptions.listNames.length > 0 && (
                                  <optgroup label="Loaded Project Lists">
                                    {projectDropdownOptions.listNames.map((p) => (
                                      <option key={`tl:${p.name}`} value={p.name}>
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
                              {item.is_conflict ? (
                                <span className="text-amber-700 dark:text-amber-300 font-medium">
                                  Conflict (Unmatched)
                                </span>
                              ) : item.match_kind === 'exact_title' ? (
                                <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                                  Exact Title
                                </span>
                              ) : item.match_kind === 'normalized_title' ? (
                                <span className="text-blue-700 dark:text-blue-400 font-medium">
                                  Normalized Title
                                </span>
                              ) : (
                                <span className="text-zinc-500 dark:text-zinc-400">No Match</span>
                              )}
                            </td>

                            <td className="py-2.5 pl-3 pr-4 align-top text-zinc-600 dark:text-zinc-300 max-w-md">
                              <p className="text-[11px] leading-relaxed">{item.reason}</p>
                              {item.matched_list_title && (
                                <div className="text-[11px] text-zinc-400 mt-0.5 truncate">
                                  List title: {item.matched_list_title}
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
                      ? 'Applying...'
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
