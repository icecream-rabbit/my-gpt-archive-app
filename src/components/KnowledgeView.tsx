import React, { useEffect, useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AlertCircle,
  ArrowLeft,
  BookOpen,
  CheckSquare,
  ExternalLink,
  FolderKanban,
  Plus,
  Save,
  Search,
  Settings,
  ShieldCheck,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatDate, formatSourceLabel } from '../lib/format';
import type {
  AiProviderType,
  ArchiveStats,
  ConversationSummary,
  KnowledgePage,
  Project,
  ProvenanceType,
} from '../types/archive';

interface KnowledgeViewProps {
  conversations: ConversationSummary[];
  projects: Project[];
  stats: ArchiveStats | null;
  settings: Record<string, string>;
  initialConversationIds?: string[];
  onClearInitialIds?: () => void;
  onRefreshStats: () => Promise<void>;
  onOpenConversation: (conversationId: string, messageId?: string | null) => void;
  onOpenAiSettings?: () => void;
}

const CATEGORY_LABELS: Record<KnowledgePage['category'], string> = {
  summary: 'Summary',
  character: 'Character',
  worldbuilding: 'Worldbuilding',
  research: 'Research Note',
  topic: 'Recurring Topics',
  comparison: 'Multi-Chat Comparison',
};

const PROVENANCE_LABELS: Record<ProvenanceType, string> = {
  original_source: 'Original Source Content',
  user_written: 'User-Written Knowledge',
  local_extracted: 'Local Offline Extraction',
  ai_summary: 'AI-Generated Summary',
  ai_suggestion: 'AI-Generated Suggestion',
  unverified: 'Unverified Interpretation',
};

export const KnowledgeView: React.FC<KnowledgeViewProps> = ({
  conversations,
  projects,
  stats,
  settings,
  initialConversationIds = [],
  onClearInitialIds,
  onRefreshStats,
  onOpenConversation,
  onOpenAiSettings,
}) => {
  const [pages, setPages] = useState<KnowledgePage[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [searchTerm, setSearchTerm] = useState('');

  // Editor state
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftContent, setDraftContent] = useState('');
  const [draftCategory, setDraftCategory] = useState<KnowledgePage['category']>('research');
  const [draftProvenance, setDraftProvenance] = useState<ProvenanceType>('user_written');

  // Extraction Builder Modal State
  const [extractOpen, setExtractOpen] = useState(initialConversationIds.length > 0);
  const [extractStep, setExtractStep] = useState<'select' | 'confirm'>('select');
  const [extractConvIds, setExtractConvIds] = useState<string[]>(initialConversationIds);
  const [extractFilterProjectId, setExtractFilterProjectId] = useState<string>('');
  const [extractSaveProjectId, setExtractSaveProjectId] = useState<string>('');
  const [saveProjectManuallySet, setSaveProjectManuallySet] = useState<boolean>(false);
  const [extractConvSearch, setExtractConvSearch] = useState<string>('');
  const [debouncedConvSearch, setDebouncedConvSearch] = useState<string>('');
  const [extractSourceFilter, setExtractSourceFilter] = useState<string>('');
  const [showSelectedOnly, setShowSelectedOnly] = useState<boolean>(false);
  const [availableSources, setAvailableSources] = useState<Array<{ source: string; count: number }>>([]);
  const [filteredConvs, setFilteredConvs] = useState<ConversationSummary[]>([]);
  const [filteredTotal, setFilteredTotal] = useState<number>(0);
  const [loadingExtractConvs, setLoadingExtractConvs] = useState<boolean>(false);
  const [convCache, setConvCache] = useState<Record<string, ConversationSummary>>({});

  const [extractCategory, setExtractCategory] = useState<KnowledgePage['category']>('summary');
  const [extractTitle, setExtractTitle] = useState('');
  const [extractMode, setExtractMode] = useState<'local' | AiProviderType>('local');
  const [confirmExternalSend, setConfirmExternalSend] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [extractError, setExtractError] = useState<string | null>(null);

  // Derived AI provider configs from settings
  const ollamaUrl = settings.ai_ollama_url || 'http://localhost:11434';
  const ollamaChatModel = (settings.ai_ollama_chat_model || 'phi4-mini:latest').trim();
  const openaiUrl = (settings.ai_openai_url || settings.custom_llm_endpoint || '').trim();
  const openaiChatModel = (settings.ai_openai_chat_model || settings.custom_llm_model || '').trim();
  const geminiChatModel = (settings.ai_gemini_chat_model || 'gemini-4-hydrogen').trim();

  const loadPages = async () => {
    setLoading(true);
    try {
      const res = await api.listKnowledge();
      setPages(res.pages);
      if (res.pages.length > 0 && !selectedId) {
        setSelectedId(res.pages[0].id);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadPages();
  }, []);

  // Keep conversationCache hydrated from parent list as well as filtered fetches
  useEffect(() => {
    if (conversations.length === 0) return;
    setConvCache((prev) => {
      const next = { ...prev };
      for (const c of conversations) {
        next[c.id] = c;
      }
      return next;
    });
  }, [conversations]);

  useEffect(() => {
    if (initialConversationIds.length > 0) {
      setExtractConvIds(initialConversationIds);
      setExtractStep('select');
      setExtractError(null);
      setExtractOpen(true);
    }
  }, [initialConversationIds]);

  // Debounce search inside Extraction Modal
  useEffect(() => {
    const t = setTimeout(() => setDebouncedConvSearch(extractConvSearch.trim()), 200);
    return () => clearTimeout(t);
  }, [extractConvSearch]);

  // Load source platform list when Extraction Modal opens
  useEffect(() => {
    if (!extractOpen) return;
    api
      .listConversationSources()
      .then((res) => setAvailableSources(res.sources || []))
      .catch(() => {});
  }, [extractOpen]);

  // Fetch filtered conversations from SQLite backend (Option A: entire archive, Option B: selected project)
  useEffect(() => {
    if (!extractOpen) return;
    let cancelled = false;
    setLoadingExtractConvs(true);
    api
      .listConversations({
        view: 'all_including_archived',
        projectId: extractFilterProjectId || undefined,
        source: extractSourceFilter || undefined,
        q: debouncedConvSearch || undefined,
        limit: 250,
        sort: 'updated_at',
        dir: 'desc',
      })
      .then((res) => {
        if (cancelled) return;
        setFilteredConvs(res.items);
        setFilteredTotal(res.total);
        setConvCache((prev) => {
          const next = { ...prev };
          for (const c of res.items) {
            next[c.id] = c;
          }
          return next;
        });
      })
      .catch(() => {
        if (!cancelled) {
          setFilteredConvs([]);
          setFilteredTotal(0);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingExtractConvs(false);
      });

    return () => {
      cancelled = true;
    };
  }, [extractOpen, extractFilterProjectId, extractSourceFilter, debouncedConvSearch]);

  const selectedConversationSummaries = useMemo(() => {
    return extractConvIds.map((id) => convCache[id]).filter(Boolean);
  }, [extractConvIds, convCache]);

  const visibleConvs = useMemo(() => {
    if (!showSelectedOnly) return filteredConvs;
    const selectedSet = new Set(extractConvIds);
    const matchedFromFiltered = filteredConvs.filter((c) => selectedSet.has(c.id));
    if (matchedFromFiltered.length === extractConvIds.length) return matchedFromFiltered;
    // Also include selected conversations outside current filter when viewing Selected Only
    const seen = new Set(matchedFromFiltered.map((c) => c.id));
    const extras = selectedConversationSummaries.filter((c) => !seen.has(c.id));
    return [...matchedFromFiltered, ...extras];
  }, [showSelectedOnly, filteredConvs, extractConvIds, selectedConversationSummaries]);

  const allFilteredSelected =
    filteredConvs.length > 0 && filteredConvs.every((c) => extractConvIds.includes(c.id));

  const toggleConversationSelection = (convId: string) => {
    setExtractConvIds((prev) =>
      prev.includes(convId) ? prev.filter((id) => id !== convId) : [...prev, convId]
    );
  };

  const handleSelectAllFiltered = () => {
    setExtractConvIds((prev) => {
      const next = new Set(prev);
      for (const c of filteredConvs) next.add(c.id);
      return Array.from(next);
    });
  };

  const handleDeselectAll = () => {
    setExtractConvIds([]);
  };

  const closeExtractModal = () => {
    setExtractOpen(false);
    setExtractStep('select');
    setConfirmExternalSend(false);
    setExtractError(null);
    if (onClearInitialIds) onClearInitialIds();
  };

  const activePage = pages.find((p) => p.id === selectedId) || null;

  const startEdit = (page: KnowledgePage) => {
    setDraftTitle(page.title);
    setDraftContent(page.content);
    setDraftCategory(page.category);
    setDraftProvenance(page.provenance);
    setEditing(true);
  };

  const handleSaveEdit = async () => {
    if (!activePage) return;
    await api.updateKnowledge(activePage.id, {
      title: draftTitle.trim() || activePage.title,
      content: draftContent,
      category: draftCategory,
      provenance: draftProvenance,
    });
    setEditing(false);
    await loadPages();
  };

  const handleCreateBlank = async () => {
    const res = await api.createKnowledge({
      title: 'New Knowledge Page',
      category: 'research',
      content: '## Key Findings\n\nWrite your structured notes here.',
      provenance: 'user_written',
      links: [],
    });
    await loadPages();
    await onRefreshStats();
    setSelectedId(res.page.id);
    startEdit(res.page);
  };

  const activeModelSummary = useMemo(() => {
    if (extractMode === 'local') {
      return {
        providerLabel: 'Local Offline Analyzer',
        modelLabel: 'Deterministic local parser',
        ready: true,
      };
    }
    if (extractMode === 'ollama') {
      return {
        providerLabel: `Ollama (Local · ${ollamaUrl})`,
        modelLabel: ollamaChatModel || 'No chat model selected',
        ready: Boolean(ollamaChatModel),
      };
    }
    if (extractMode === 'openai_compatible') {
      return {
        providerLabel: `OpenAI-Compatible (${openaiUrl || 'No endpoint'})`,
        modelLabel: openaiChatModel || 'No chat model selected',
        ready: Boolean(openaiUrl && openaiChatModel),
      };
    }
    return {
      providerLabel: 'Google Gemini (Server API)',
      modelLabel: geminiChatModel,
      ready: Boolean(stats?.gemini_configured),
    };
  }, [extractMode, ollamaUrl, ollamaChatModel, openaiUrl, openaiChatModel, geminiChatModel, stats]);

  const handleRunExtraction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (extractConvIds.length === 0) return;
    if (extractStep === 'select') {
      setExtractError(null);
      setConfirmExternalSend(false);
      setExtractStep('confirm');
      return;
    }

    setExtracting(true);
    setExtractError(null);
    try {
      let page: KnowledgePage;
      if (extractMode === 'local') {
        const res = await api.extractKnowledgeLocal({
          conversation_ids: extractConvIds,
          category: extractCategory,
          title: extractTitle.trim() || undefined,
          project_id: extractSaveProjectId || null,
        });
        page = res.page;
      } else {
        if (!confirmExternalSend) {
          throw new Error(
            'Please confirm explicit permission before processing the selected conversations with the selected AI model.'
          );
        }
        const res = await api.extractKnowledgeAi({
          conversation_ids: extractConvIds,
          category: extractCategory,
          title: extractTitle.trim() || undefined,
          project_id: extractSaveProjectId || null,
          provider: extractMode,
          user_confirmed_external_send: true,
        });
        page = res.page;
      }

      setExtractOpen(false);
      setExtractStep('select');
      setConfirmExternalSend(false);
      setExtractConvIds([]);
      setExtractTitle('');
      setExtractFilterProjectId('');
      setExtractSaveProjectId('');
      setSaveProjectManuallySet(false);
      if (onClearInitialIds) onClearInitialIds();
      await loadPages();
      await onRefreshStats();
      setSelectedId(page.id);
    } catch (err) {
      setExtractError(err instanceof Error ? err.message : 'Extraction failed.');
    } finally {
      setExtracting(false);
    }
  };

  const filteredPages = pages.filter((p) => {
    if (categoryFilter !== 'all' && p.category !== categoryFilter) return false;
    const q = searchTerm.trim().toLowerCase();
    if (!q) return true;
    return p.title.toLowerCase().includes(q) || p.content.toLowerCase().includes(q);
  });

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden">
      <div className="shrink-0 border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] px-6 py-4 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-base font-semibold">AI Conversation Knowledge Library</h1>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
            Structured characters, worldbuilding, summaries, and research linked back to source conversations. Offline-first; external AI is strictly opt-in.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleCreateBlank}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Manual Page</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setExtractError(null);
              setExtractStep('select');
              setConfirmExternalSend(false);
              setExtractOpen(true);
            }}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 whitespace-nowrap"
          >
            <BookOpen className="w-3.5 h-3.5" />
            <span>Extract from Conversations</span>
          </button>
        </div>
      </div>

      <div className="flex-1 flex overflow-hidden">
        {/* Left List */}
        <div className="w-80 shrink-0 border-r border-zinc-200 dark:border-zinc-800 bg-[#F9F9F8] dark:bg-[#0B0E14] flex flex-col overflow-hidden">
          <div className="p-3 border-b border-zinc-200 dark:border-zinc-800 space-y-2">
            <div className="flex items-center gap-2 px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900">
              <Search className="w-3.5 h-3.5 text-zinc-400" />
              <input
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Search knowledge pages..."
                className="w-full text-xs bg-transparent outline-none"
              />
            </div>
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="w-full px-2.5 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
            >
              <option value="all">All Categories</option>
              {Object.entries(CATEGORY_LABELS).map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
          </div>

          <div className="flex-1 overflow-y-auto p-2.5 space-y-1.5">
            {loading ? (
              <p className="text-xs text-zinc-500 p-4">Loading knowledge library...</p>
            ) : filteredPages.length === 0 ? (
              <div className="p-6 text-center text-xs text-zinc-500 space-y-2">
                <BookOpen className="w-7 h-7 mx-auto text-zinc-400" />
                <p>No knowledge pages yet.</p>
                <p>Extract summaries, characters, or worldbuilding facts from imported conversations.</p>
              </div>
            ) : (
              filteredPages.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    setSelectedId(p.id);
                    setEditing(false);
                  }}
                  className={`w-full text-left p-3 rounded-md border transition-colors ${
                    selectedId === p.id
                      ? 'border-blue-600 bg-white dark:bg-[#12161F]'
                      : 'border-zinc-200 dark:border-zinc-800 bg-white/70 dark:bg-[#12161F]/60 hover:bg-white dark:hover:bg-[#12161F]'
                  }`}
                >
                  <div className="text-sm font-medium truncate">{p.title}</div>
                  <div className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-1 tabular-nums">
                    {CATEGORY_LABELS[p.category]} · {p.links.length} source links · {formatDate(p.updated_at)}
                  </div>
                  <div className="text-[11px] text-zinc-600 dark:text-zinc-300 mt-0.5 truncate">
                    {PROVENANCE_LABELS[p.provenance]}
                  </div>
                </button>
              ))
            )}
          </div>
        </div>

        {/* Right Detail */}
        <div className="flex-1 overflow-y-auto bg-white dark:bg-[#12161F] p-6">
          {!activePage ? (
            <div className="h-full flex items-center justify-center text-sm text-zinc-500">
              Select a knowledge page or extract one from your conversations.
            </div>
          ) : (
            <div className="max-w-4xl space-y-6">
              {/* Header & Provenance Banner */}
              <div className="flex flex-wrap items-start justify-between gap-4 pb-4 border-b border-zinc-200 dark:border-zinc-800">
                <div className="space-y-1">
                  <div className="text-xs text-zinc-500 dark:text-zinc-400 flex flex-wrap items-center gap-2">
                    <span className="font-medium text-zinc-700 dark:text-zinc-300">
                      {CATEGORY_LABELS[activePage.category]}
                    </span>
                    <span>·</span>
                    <span className="inline-flex items-center gap-1 font-medium text-blue-600 dark:text-blue-400">
                      <ShieldCheck className="w-3.5 h-3.5" />
                      {PROVENANCE_LABELS[activePage.provenance]}
                    </span>
                    {activePage.model_used && (
                      <>
                        <span>·</span>
                        <span className="font-mono text-[11px]">{activePage.model_used}</span>
                      </>
                    )}
                  </div>
                  <h2 className="text-lg font-semibold">{activePage.title}</h2>
                </div>

                <div className="flex items-center gap-2">
                  {editing ? (
                    <>
                      <button
                        type="button"
                        onClick={() => setEditing(false)}
                        className="px-3 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={handleSaveEdit}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium rounded bg-blue-600 text-white"
                      >
                        <Save className="w-3.5 h-3.5" />
                        <span>Save</span>
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => startEdit(activePage)}
                        className="px-3 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                      >
                        Edit Page
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          await api.deleteKnowledge(activePage.id);
                          setSelectedId(null);
                          await loadPages();
                          await onRefreshStats();
                        }}
                        className="p-1.5 rounded border border-zinc-300 dark:border-zinc-700 text-zinc-500 hover:text-red-600"
                        title="Delete knowledge page"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </>
                  )}
                </div>
              </div>

              {editing ? (
                <div className="space-y-3">
                  <input
                    value={draftTitle}
                    onChange={(e) => setDraftTitle(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-semibold rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                  />
                  <div className="grid grid-cols-2 gap-3 text-xs">
                    <div>
                      <label className="block text-zinc-500 mb-1">Category</label>
                      <select
                        value={draftCategory}
                        onChange={(e) => setDraftCategory(e.target.value as KnowledgePage['category'])}
                        className="w-full px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                      >
                        {Object.entries(CATEGORY_LABELS).map(([k, l]) => (
                          <option key={k} value={k}>
                            {l}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-zinc-500 mb-1">Provenance Label</label>
                      <select
                        value={draftProvenance}
                        onChange={(e) => setDraftProvenance(e.target.value as ProvenanceType)}
                        className="w-full px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                      >
                        {Object.entries(PROVENANCE_LABELS).map(([k, l]) => (
                          <option key={k} value={k}>
                            {l}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <textarea
                    rows={14}
                    value={draftContent}
                    onChange={(e) => setDraftContent(e.target.value)}
                    className="w-full p-3 text-sm font-mono rounded border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900/50"
                  />
                </div>
              ) : (
                <div className="archive-prose">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{activePage.content}</ReactMarkdown>
                </div>
              )}

              {/* Traceable Source Citations */}
              <div className="pt-5 border-t border-zinc-200 dark:border-zinc-800 space-y-3">
                <h3 className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                  Traceable Source Citations ({activePage.links.length})
                </h3>
                {activePage.links.length === 0 ? (
                  <p className="text-xs text-zinc-500">No linked source messages recorded for this manual page.</p>
                ) : (
                  <div className="space-y-2">
                    {activePage.links.map((link) => (
                      <div
                        key={link.id}
                        className="p-3 rounded border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/40 flex items-start justify-between gap-3 text-xs"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="font-medium text-zinc-900 dark:text-zinc-100">
                            {link.conversation_title || link.conversation_id}
                            {link.message_id && (
                              <span className="font-mono text-[11px] text-zinc-400 ml-2">
                                msg: {link.message_id.slice(0, 8)}
                              </span>
                            )}
                          </div>
                          {link.excerpt && (
                            <p className="text-zinc-600 dark:text-zinc-400 line-clamp-2">
                              "{link.excerpt}"
                            </p>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            onOpenConversation(link.conversation_id, link.message_id)
                          }
                          className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 hover:underline shrink-0"
                        >
                          <span>Open Source</span>
                          <ExternalLink className="w-3 h-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Extraction Modal */}
      {extractOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <form
            onSubmit={handleRunExtraction}
            className="w-full max-w-3xl max-h-[90vh] flex flex-col rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] shadow-xl"
          >
            <div className="flex items-center justify-between px-5 py-4 border-b border-zinc-200 dark:border-zinc-800">
              <div>
                <h3 className="text-sm font-semibold">
                  {extractStep === 'select'
                    ? 'Extract Knowledge from Conversations'
                    : 'Confirm Knowledge Extraction'}
                </h3>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                  {extractStep === 'select'
                    ? 'Browse the entire archive or filter by an optional Project. Select individual conversations before reviewing.'
                    : `Review the exact ${extractConvIds.length} conversation(s) and engine configuration before starting extraction.`}
                </p>
              </div>
              <button
                type="button"
                onClick={closeExtractModal}
                className="p-1 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-400"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {extractStep === 'select' ? (
              <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
                {extractError && (
                  <div className="p-3 rounded border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-300">
                    {extractError}
                  </div>
                )}

                {/* 1. Browse & Select Conversations (Project is strictly optional) */}
                <div className="p-3.5 rounded-lg border border-zinc-200 dark:border-zinc-800 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-semibold text-zinc-900 dark:text-zinc-100">
                        1. Select Source Conversations
                      </div>
                      <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                        Project filtering is optional. Selecting a Project shows its conversations without auto-selecting all of them.
                      </p>
                    </div>
                    <span className="px-2.5 py-1 rounded-md border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/30 text-blue-700 dark:text-blue-300 font-semibold tabular-nums">
                      {extractConvIds.length} selected
                    </span>
                  </div>

                  {/* Filter Row: Search + Optional Project + Source Platform */}
                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                    <div className="sm:col-span-5 flex items-center gap-2 px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900">
                      <Search className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                      <input
                        value={extractConvSearch}
                        onChange={(e) => setExtractConvSearch(e.target.value)}
                        placeholder="Search titles or message text..."
                        className="w-full text-xs bg-transparent outline-none"
                      />
                      {extractConvSearch && (
                        <button
                          type="button"
                          onClick={() => setExtractConvSearch('')}
                          className="text-zinc-400 hover:text-zinc-600"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </div>

                    <div className="sm:col-span-4">
                      <select
                        value={extractFilterProjectId}
                        onChange={(e) => {
                          const nextProj = e.target.value;
                          setExtractFilterProjectId(nextProj);
                          if (!saveProjectManuallySet) {
                            setExtractSaveProjectId(nextProj);
                          }
                        }}
                        aria-label="Filter by Project (optional)"
                        className="w-full px-2.5 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                      >
                        <option value="">All Conversations (No Project Filter)</option>
                        {projects.map((p) => (
                          <option key={p.id} value={p.id}>
                            Project: {p.name} ({p.conversation_count || 0})
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="sm:col-span-3">
                      <select
                        value={extractSourceFilter}
                        onChange={(e) => setExtractSourceFilter(e.target.value)}
                        aria-label="Filter by Source Platform"
                        className="w-full px-2.5 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                      >
                        <option value="">All Platforms</option>
                        {availableSources.map((s) => (
                          <option key={s.source} value={s.source}>
                            {formatSourceLabel(s.source)} ({s.count})
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {/* Selection Controls Bar */}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-600 dark:text-zinc-400">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={filteredConvs.length === 0 || allFilteredSelected}
                        onClick={handleSelectAllFiltered}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-40 font-medium text-zinc-800 dark:text-zinc-200"
                      >
                        <CheckSquare className="w-3.5 h-3.5" />
                        <span>Select Filtered ({filteredConvs.length})</span>
                      </button>
                      <button
                        type="button"
                        disabled={extractConvIds.length === 0}
                        onClick={handleDeselectAll}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-40 font-medium text-zinc-800 dark:text-zinc-200"
                      >
                        <Square className="w-3.5 h-3.5" />
                        <span>Deselect All</span>
                      </button>
                      <label className="inline-flex items-center gap-1.5 px-2 py-1 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={showSelectedOnly}
                          onChange={(e) => setShowSelectedOnly(e.target.checked)}
                        />
                        <span>Show selected only</span>
                      </label>
                    </div>

                    <span className="tabular-nums">
                      {loadingExtractConvs
                        ? 'Loading conversations...'
                        : `Showing ${visibleConvs.length} of ${filteredTotal} matching`}
                    </span>
                  </div>

                  {/* Conversation Picker List */}
                  <div className="border border-zinc-200 dark:border-zinc-800 rounded-md max-h-60 overflow-y-auto divide-y divide-zinc-200 dark:divide-zinc-800 bg-white dark:bg-zinc-950/30">
                    {loadingExtractConvs && visibleConvs.length === 0 ? (
                      <div className="p-6 text-center text-zinc-500">Loading archive conversations...</div>
                    ) : visibleConvs.length === 0 ? (
                      <div className="p-6 text-center text-zinc-500 space-y-1">
                        <div>No conversations match the current search or filter.</div>
                        {(extractConvSearch || extractFilterProjectId || extractSourceFilter || showSelectedOnly) && (
                          <button
                            type="button"
                            onClick={() => {
                              setExtractConvSearch('');
                              setExtractFilterProjectId('');
                              setExtractSourceFilter('');
                              setShowSelectedOnly(false);
                            }}
                            className="text-blue-600 dark:text-blue-400 hover:underline font-medium"
                          >
                            Clear filters
                          </button>
                        )}
                      </div>
                    ) : (
                      visibleConvs.map((c) => {
                        const checked = extractConvIds.includes(c.id);
                        return (
                          <label
                            key={c.id}
                            className={`flex items-start justify-between gap-3 px-3 py-2.5 cursor-pointer transition-colors ${
                              checked
                                ? 'bg-blue-50/70 dark:bg-blue-950/20'
                                : 'hover:bg-zinc-50 dark:hover:bg-zinc-900/40'
                            }`}
                          >
                            <div className="flex items-start gap-2.5 min-w-0">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleConversationSelection(c.id)}
                                className="mt-0.5 shrink-0"
                              />
                              <div className="min-w-0 space-y-0.5">
                                <div className="font-medium text-zinc-900 dark:text-zinc-100 truncate">
                                  {c.title}
                                </div>
                                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-zinc-500 dark:text-zinc-400 tabular-nums">
                                  <span>{formatDate(c.created_at)}</span>
                                  {c.source && (
                                    <>
                                      <span>·</span>
                                      <span className="font-medium text-zinc-700 dark:text-zinc-300">
                                        {formatSourceLabel(c.source)}
                                      </span>
                                    </>
                                  )}
                                  {c.project_name && (
                                    <>
                                      <span>·</span>
                                      <span className="inline-flex items-center gap-1">
                                        <FolderKanban className="w-3 h-3" />
                                        {c.project_name}
                                      </span>
                                    </>
                                  )}
                                  {c.is_archived === 1 && (
                                    <>
                                      <span>·</span>
                                      <span>Archived</span>
                                    </>
                                  )}
                                </div>
                              </div>
                            </div>
                            <span className="text-[11px] text-zinc-500 tabular-nums shrink-0 mt-0.5">
                              {c.message_count} msgs
                            </span>
                          </label>
                        );
                      })
                    )}
                  </div>
                </div>

                {/* 2. Knowledge Output Options */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block font-medium text-zinc-600 dark:text-zinc-400 mb-1">
                      Extraction Type
                    </label>
                    <select
                      value={extractCategory}
                      onChange={(e) => setExtractCategory(e.target.value as KnowledgePage['category'])}
                      className="w-full px-3 py-2 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                    >
                      {Object.entries(CATEGORY_LABELS).map(([k, label]) => (
                        <option key={k} value={k}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block font-medium text-zinc-600 dark:text-zinc-400 mb-1">
                      Save to Project (optional)
                    </label>
                    <select
                      value={extractSaveProjectId}
                      onChange={(e) => {
                        setSaveProjectManuallySet(true);
                        setExtractSaveProjectId(e.target.value);
                      }}
                      className="w-full px-3 py-2 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                    >
                      <option value="">None (Unassigned)</option>
                      {projects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block font-medium text-zinc-600 dark:text-zinc-400 mb-1">
                      Page Title (optional)
                    </label>
                    <input
                      value={extractTitle}
                      onChange={(e) => setExtractTitle(e.target.value)}
                      placeholder="Auto-generated if blank..."
                      className="w-full px-3 py-2 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                    />
                  </div>
                </div>

                {/* 3. Processing Engine */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <label className="block font-medium text-zinc-600 dark:text-zinc-400">
                      Processing Engine
                    </label>
                    {onOpenAiSettings && (
                      <button
                        type="button"
                        onClick={() => {
                          closeExtractModal();
                          onOpenAiSettings();
                        }}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline"
                      >
                        <Settings className="w-3 h-3" />
                        <span>Configure AI Connections &amp; Models</span>
                      </button>
                    )}
                  </div>

                  <div className="space-y-2">
                    <label className="flex items-start gap-2.5 p-2.5 rounded border border-zinc-200 dark:border-zinc-800 cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-900/30">
                      <input
                        type="radio"
                        name="extractMode"
                        checked={extractMode === 'local'}
                        onChange={() => {
                          setExtractMode('local');
                          setConfirmExternalSend(false);
                        }}
                        className="mt-0.5"
                      />
                      <div>
                        <div className="font-semibold">Local Offline Analyzer (Recommended for Privacy)</div>
                        <div className="text-zinc-500">
                          100% local deterministic extraction (entities, topics, headings, comparisons). Zero network calls, no AI setup needed.
                        </div>
                      </div>
                    </label>

                    <label className="flex items-start gap-2.5 p-2.5 rounded border border-zinc-200 dark:border-zinc-800 cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-900/30">
                      <input
                        type="radio"
                        name="extractMode"
                        checked={extractMode === 'ollama'}
                        onChange={() => {
                          setExtractMode('ollama');
                          setConfirmExternalSend(false);
                        }}
                        className="mt-0.5"
                      />
                      <div className="flex-1 min-w-0">
                        <div className="font-semibold">
                          Ollama (Local) {ollamaChatModel ? `· ${ollamaChatModel}` : '· No Chat Model Selected'}
                        </div>
                        <div className="text-zinc-500 text-[11px]">
                          Endpoint: <span className="font-mono">{ollamaUrl}</span>
                          {!ollamaChatModel &&
                            ' — Select a Chat Model in AI Connections settings before running.'}
                        </div>
                      </div>
                    </label>

                    {openaiUrl && (
                      <label className="flex items-start gap-2.5 p-2.5 rounded border border-zinc-200 dark:border-zinc-800 cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-900/30">
                        <input
                          type="radio"
                          name="extractMode"
                          checked={extractMode === 'openai_compatible'}
                          onChange={() => {
                            setExtractMode('openai_compatible');
                            setConfirmExternalSend(false);
                          }}
                          className="mt-0.5"
                        />
                        <div className="flex-1 min-w-0">
                          <div className="font-semibold">
                            OpenAI-Compatible API · {openaiChatModel || 'No Chat Model Selected'}
                          </div>
                          <div className="text-zinc-500 font-mono text-[11px] truncate">{openaiUrl}</div>
                        </div>
                      </label>
                    )}

                    {stats?.gemini_configured && (
                      <label className="flex items-start gap-2.5 p-2.5 rounded border border-zinc-200 dark:border-zinc-800 cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-900/30">
                        <input
                          type="radio"
                          name="extractMode"
                          checked={extractMode === 'gemini'}
                          onChange={() => {
                            setExtractMode('gemini');
                            setConfirmExternalSend(false);
                          }}
                          className="mt-0.5"
                        />
                        <div>
                          <div className="font-semibold">Google Gemini ({geminiChatModel})</div>
                          <div className="text-zinc-500">
                            Synthesizes selected conversation transcripts using the configured Gemini Chat Model.
                          </div>
                        </div>
                      </label>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              /* Step 2: Explicit Confirmation Summary */
              <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
                {extractError && (
                  <div className="p-3 rounded border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-300">
                    {extractError}
                  </div>
                )}

                <div className="p-4 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/40 space-y-2">
                  <div className="font-semibold text-zinc-900 dark:text-zinc-100">
                    Extraction Summary
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
                    <div>
                      <span className="text-zinc-500">Extraction Type: </span>
                      <span className="font-medium text-zinc-900 dark:text-zinc-100">
                        {CATEGORY_LABELS[extractCategory]}
                      </span>
                    </div>
                    <div>
                      <span className="text-zinc-500">Page Title: </span>
                      <span className="font-medium text-zinc-900 dark:text-zinc-100">
                        {extractTitle.trim() || 'Auto-generated from selection'}
                      </span>
                    </div>
                    <div>
                      <span className="text-zinc-500">Target Project: </span>
                      <span className="font-medium text-zinc-900 dark:text-zinc-100">
                        {extractSaveProjectId
                          ? projects.find((p) => p.id === extractSaveProjectId)?.name || 'Selected Project'
                          : 'None (Unassigned)'}
                      </span>
                    </div>
                    <div>
                      <span className="text-zinc-500">Processing Engine: </span>
                      <span className="font-medium text-zinc-900 dark:text-zinc-100">
                        {activeModelSummary.providerLabel} · {activeModelSummary.modelLabel}
                      </span>
                    </div>
                  </div>
                </div>

                {!activeModelSummary.ready && (
                  <div className="p-3 rounded border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200 flex items-center justify-between gap-2">
                    <span>
                      The selected AI provider does not have a valid Chat Model configured yet.
                    </span>
                    {onOpenAiSettings && (
                      <button
                        type="button"
                        onClick={() => {
                          closeExtractModal();
                          onOpenAiSettings();
                        }}
                        className="px-2.5 py-1 rounded border border-amber-400 dark:border-amber-700 font-medium shrink-0"
                      >
                        Open AI Settings
                      </button>
                    )}
                  </div>
                )}

                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <div className="font-semibold text-zinc-900 dark:text-zinc-100">
                      Conversations to Process ({extractConvIds.length})
                    </div>
                    <button
                      type="button"
                      onClick={() => setExtractStep('select')}
                      className="text-[11px] text-blue-600 dark:text-blue-400 hover:underline font-medium"
                    >
                      Modify Selection
                    </button>
                  </div>

                  <div className="border border-zinc-200 dark:border-zinc-800 rounded-md max-h-64 overflow-y-auto divide-y divide-zinc-200 dark:divide-zinc-800">
                    {extractConvIds.map((id, idx) => {
                      const c = convCache[id];
                      return (
                        <div
                          key={id}
                          className="flex items-center justify-between gap-3 px-3 py-2.5 bg-white dark:bg-zinc-950/30"
                        >
                          <div className="min-w-0 space-y-0.5">
                            <div className="font-medium text-zinc-900 dark:text-zinc-100 truncate">
                              {idx + 1}. {c ? c.title : id}
                            </div>
                            {c && (
                              <div className="text-[11px] text-zinc-500 dark:text-zinc-400 tabular-nums">
                                {formatDate(c.created_at)}
                                {c.source ? ` · ${formatSourceLabel(c.source)}` : ''}
                                {c.project_name ? ` · Project: ${c.project_name}` : ''}
                                {` · ${c.message_count} msgs`}
                              </div>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              const next = extractConvIds.filter((x) => x !== id);
                              setExtractConvIds(next);
                              if (next.length === 0) setExtractStep('select');
                            }}
                            className="text-[11px] text-zinc-400 hover:text-red-600 shrink-0"
                          >
                            Remove
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {extractMode !== 'local' && (
                  <label className="flex items-start gap-2 p-3 rounded border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={confirmExternalSend}
                      onChange={(e) => setConfirmExternalSend(e.target.checked)}
                      className="mt-0.5"
                    />
                    <span>
                      <AlertCircle className="w-3.5 h-3.5 inline mr-1" />
                      I confirm sending the {extractConvIds.length} listed conversation(s) above to{' '}
                      <strong>{activeModelSummary.providerLabel}</strong> using model{' '}
                      <strong>{activeModelSummary.modelLabel}</strong>.
                    </span>
                  </label>
                )}
              </div>
            )}

            <div className="flex items-center justify-between gap-2 px-5 py-3.5 border-t border-zinc-200 dark:border-zinc-800">
              <div>
                {extractStep === 'confirm' && (
                  <button
                    type="button"
                    disabled={extracting}
                    onClick={() => {
                      setExtractError(null);
                      setExtractStep('select');
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    <span>Back</span>
                  </button>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={extracting}
                  onClick={closeExtractModal}
                  className="px-3 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700"
                >
                  Cancel
                </button>
                {extractStep === 'select' ? (
                  <button
                    type="submit"
                    disabled={extractConvIds.length === 0}
                    className="px-4 py-1.5 text-xs font-medium rounded bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40"
                  >
                    Review &amp; Confirm ({extractConvIds.length})
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={
                      extracting ||
                      extractConvIds.length === 0 ||
                      !activeModelSummary.ready ||
                      (extractMode !== 'local' && !confirmExternalSend)
                    }
                    className="px-4 py-1.5 text-xs font-medium rounded bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40"
                  >
                    {extracting ? 'Extracting Knowledge...' : 'Confirm & Extract Knowledge'}
                  </button>
                )}
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
