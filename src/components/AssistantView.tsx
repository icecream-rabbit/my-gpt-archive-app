import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ClipboardList,
  ExternalLink,
  History,
  Layers,
  Loader2,
  MessageSquare,
  Plus,
  RotateCcw,
  Search,
  Send,
  Settings,
  Shield,
  SlidersHorizontal,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatDate, formatSourceLabel } from '../lib/format';
import type {
  AiProviderType,
  ArchiveStats,
  AssistantActivity,
  AssistantActivityStatus,
  AssistantMessage,
  AssistantPermissionLevel,
  AssistantSession,
  ConversationSummary,
  Project,
} from '../types/archive';

export interface AssistantSeedContext {
  conversationIds: string[];
  projectIds: string[];
}

interface AssistantViewProps {
  activeProfileId: string;
  projects: Project[];
  conversations: ConversationSummary[];
  stats: ArchiveStats | null;
  settings: Record<string, string>;
  initialContext?: AssistantSeedContext | null;
  onClearInitialContext?: () => void;
  onRefreshAll: () => Promise<void>;
  onOpenConversation: (conversationId: string) => void;
  onOpenAiSettings: () => void;
}

type UtilityTab = 'scope' | 'activity';

const STARTER_PROMPTS = [
  'Summarize the scoped conversations and suggest which Project or Tags fit best.',
  'Why did the most recent AI action happen, and which conversations were affected?',
  'Move the selected conversations into a new Project and tag them cleanly.',
  'Undo the most recent AI change and verify what was restored.',
];

function permissionLabel(level: AssistantPermissionLevel): string {
  if (level === 'read') return 'Read';
  if (level === 'suggest') return 'Suggest';
  return 'Edit';
}

function permissionDescription(level: AssistantPermissionLevel): string {
  if (level === 'read') {
    return 'Read-only inspection and explanations. Proposals and archive changes are blocked.';
  }
  if (level === 'suggest') {
    return 'Generates change previews for review, but requires switching to Edit before applying.';
  }
  return 'Generates change previews first, then applies or undoes changes only when you approve.';
}

function statusDisplay(status: AssistantActivityStatus): {
  label: string;
  className: string;
} {
  switch (status) {
    case 'pending_approval':
      return {
        label: 'Awaiting Approval',
        className: 'text-amber-700 dark:text-amber-300 border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30',
      };
    case 'executed':
      return {
        label: 'Executed',
        className: 'text-emerald-700 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30',
      };
    case 'undone':
      return {
        label: 'Undone',
        className: 'text-blue-700 dark:text-blue-300 border-blue-300 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/30',
      };
    case 'rejected':
      return {
        label: 'Rejected',
        className: 'text-zinc-600 dark:text-zinc-300 border-zinc-300 dark:border-zinc-700 bg-zinc-100 dark:bg-zinc-800/70',
      };
    case 'cancelled':
      return {
        label: 'Cancelled',
        className: 'text-zinc-600 dark:text-zinc-300 border-zinc-300 dark:border-zinc-700 bg-zinc-100 dark:bg-zinc-800/70',
      };
    case 'failed':
      return {
        label: 'Failed',
        className: 'text-red-700 dark:text-red-300 border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/30',
      };
    default:
      return {
        label: 'Completed',
        className: 'text-zinc-600 dark:text-zinc-300 border-zinc-300 dark:border-zinc-700 bg-zinc-100 dark:bg-zinc-800/70',
      };
  }
}

export const AssistantView: React.FC<AssistantViewProps> = ({
  activeProfileId,
  projects,
  conversations,
  stats,
  settings,
  initialContext,
  onClearInitialContext,
  onRefreshAll,
  onOpenConversation,
  onOpenAiSettings,
}) => {
  // Sessions & active conversation state
  const [sessions, setSessions] = useState<AssistantSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>('');
  const [activeSession, setActiveSession] = useState<AssistantSession | null>(null);
  const [messages, setMessages] = useState<AssistantMessage[]>([]);
  const [sessionActivities, setSessionActivities] = useState<AssistantActivity[]>([]);
  const [allActivities, setAllActivities] = useState<AssistantActivity[]>([]);
  const [loadingWorkspace, setLoadingWorkspace] = useState(true);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [confirmDeleteSession, setConfirmDeleteSession] = useState(false);

  // Provider / Model resolution from existing settings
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

  const [permissionLevel, setPermissionLevel] = useState<AssistantPermissionLevel>('suggest');
  const [provider, setProvider] = useState<AiProviderType>(defaultProvider);
  const [confirmExternalSend, setConfirmExternalSend] = useState(false);

  // Instruction submission & cancellation
  const [instructionText, setInstructionText] = useState('');
  const [processingState, setProcessingState] = useState<'idle' | 'thinking' | 'applying'>('idle');
  const [activeRequestId, setActiveRequestId] = useState<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  // Destructive confirmation state keyed by activity ID
  const [destructiveConfirmMap, setDestructiveConfirmMap] = useState<Record<string, boolean>>({});
  const [busyActivityId, setBusyActivityId] = useState<string | null>(null);

  // Right utility panel state
  const [utilityTab, setUtilityTab] = useState<UtilityTab>('scope');
  const [projectSearch, setProjectSearch] = useState('');
  const [convSearch, setConvSearch] = useState('');
  const [convResults, setConvResults] = useState<ConversationSummary[]>(conversations.slice(0, 60));
  const [searchingConvs, setSearchingConvs] = useState(false);
  const [convLookupCache, setConvLookupCache] = useState<Record<string, ConversationSummary>>(() => {
    const init: Record<string, ConversationSummary> = {};
    for (const c of conversations) init[c.id] = c;
    return init;
  });

  useEffect(() => {
    setConvLookupCache((prev) => {
      const next = { ...prev };
      for (const c of conversations) next[c.id] = c;
      return next;
    });
  }, [conversations]);

  const activeSessionActivityMap = useMemo(() => {
    const map = new Map<string, AssistantActivity>();
    for (const act of sessionActivities) map.set(act.id, act);
    return map;
  }, [sessionActivities]);

  const pendingApprovalsCount = useMemo(
    () => sessionActivities.filter((a) => a.status === 'pending_approval').length,
    [sessionActivities]
  );

  const latestUndoableActivity = useMemo(
    () => allActivities.find((a) => a.status === 'executed' && a.undoable) || null,
    [allActivities]
  );

  const loadActivities = useCallback(async () => {
    const res = await api.listAssistantActivities(undefined, 100);
    setAllActivities(res.activities);
  }, []);

  const loadSessionDetail = useCallback(async (sessionId: string) => {
    const detail = await api.getAssistantSession(sessionId);
    setActiveSessionId(detail.session.id);
    setActiveSession(detail.session);
    setPermissionLevel(detail.session.permission_level);
    setProvider(detail.session.provider);
    setMessages(detail.messages);
    setSessionActivities(detail.activities);
  }, []);

  const refreshWorkspace = useCallback(
    async (preferredSessionId?: string) => {
      setWorkspaceError(null);
      try {
        const listRes = await api.listAssistantSessions();
        let nextSessions = listRes.sessions;

        if (nextSessions.length === 0) {
          const created = await api.createAssistantSession({
            title: 'New Instruction Session',
            permission_level: 'suggest',
            provider: defaultProvider,
          });
          nextSessions = [created.session];
        }

        setSessions(nextSessions);
        const targetId =
          (preferredSessionId && nextSessions.some((s) => s.id === preferredSessionId)
            ? preferredSessionId
            : '') ||
          (activeSessionId && nextSessions.some((s) => s.id === activeSessionId)
            ? activeSessionId
            : '') ||
          nextSessions[0].id;

        await Promise.all([loadSessionDetail(targetId), loadActivities()]);
      } catch (err) {
        setWorkspaceError(err instanceof Error ? err.message : 'Failed to load AI Assistant.');
      } finally {
        setLoadingWorkspace(false);
      }
    },
    [activeSessionId, defaultProvider, loadActivities, loadSessionDetail]
  );

  useEffect(() => {
    setLoadingWorkspace(true);
    void refreshWorkspace();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeProfileId]);

  // Handle context handoff from Conversation List or Reader
  useEffect(() => {
    if (!initialContext || loadingWorkspace) return;
    const convIds = Array.from(new Set(initialContext.conversationIds.filter(Boolean)));
    const projIds = Array.from(new Set(initialContext.projectIds.filter(Boolean)));
    if (convIds.length === 0 && projIds.length === 0) {
      onClearInitialContext?.();
      return;
    }

    const applySeed = async () => {
      try {
        setUtilityTab('scope');
        if (activeSession && messages.length === 0) {
          const mergedConvs = Array.from(
            new Set([...activeSession.scoped_conversation_ids, ...convIds])
          ).slice(0, 30);
          const mergedProjs = Array.from(
            new Set([...activeSession.scoped_project_ids, ...projIds])
          ).slice(0, 30);
          await api.updateAssistantSession(activeSession.id, {
            scoped_conversation_ids: mergedConvs,
            scoped_project_ids: mergedProjs,
          });
          await refreshWorkspace(activeSession.id);
        } else {
          const created = await api.createAssistantSession({
            title:
              convIds.length === 1
                ? `Review: ${convLookupCache[convIds[0]]?.title || 'Selected Conversation'}`.slice(0, 60)
                : `Scoped Session (${convIds.length} chats)`,
            permission_level: permissionLevel,
            provider,
            scoped_conversation_ids: convIds.slice(0, 30),
            scoped_project_ids: projIds.slice(0, 30),
          });
          await refreshWorkspace(created.session.id);
        }
      } catch (err) {
        setWorkspaceError(err instanceof Error ? err.message : 'Failed to attach context scope.');
      } finally {
        onClearInitialContext?.();
      }
    };

    void applySeed();
  }, [
    initialContext,
    loadingWorkspace,
    activeSession,
    messages.length,
    permissionLevel,
    provider,
    convLookupCache,
    onClearInitialContext,
    refreshWorkspace,
  ]);

  // Scroll conversation stream cleanly on new messages
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  // Bounded conversation search for scope picker
  useEffect(() => {
    const q = convSearch.trim();
    if (!q) {
      setConvResults(conversations.slice(0, 60));
      setSearchingConvs(false);
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setSearchingConvs(true);
      try {
        const res = await api.listConversations(
          { view: 'all_including_archived', q, limit: 40 },
          { signal: controller.signal }
        );
        setConvResults(res.items);
        setConvLookupCache((prev) => {
          const next = { ...prev };
          for (const item of res.items) next[item.id] = item;
          return next;
        });
      } catch {
        // ignore abort/transient search error
      } finally {
        setSearchingConvs(false);
      }
    }, 180);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [convSearch, conversations]);

  const handleCreateSession = async () => {
    setWorkspaceError(null);
    setConfirmDeleteSession(false);
    try {
      const res = await api.createAssistantSession({
        title: 'New Instruction Session',
        permission_level: permissionLevel,
        provider,
      });
      await refreshWorkspace(res.session.id);
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : 'Failed to create session.');
    }
  };

  const handleDeleteSession = async () => {
    if (!activeSession) return;
    setWorkspaceError(null);
    setConfirmDeleteSession(false);
    try {
      await api.deleteAssistantSession(activeSession.id);
      setActiveSessionId('');
      await refreshWorkspace();
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : 'Failed to delete session.');
    }
  };

  const handlePermissionChange = async (nextPerm: AssistantPermissionLevel) => {
    setPermissionLevel(nextPerm);
    if (!activeSession) return;
    setWorkspaceError(null);
    try {
      const res = await api.updateAssistantSession(activeSession.id, {
        permission_level: nextPerm,
      });
      setActiveSession(res.session);
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : 'Failed to update permission level.');
    }
  };

  const handleProviderChange = async (nextProv: AiProviderType) => {
    setProvider(nextProv);
    setConfirmExternalSend(false);
    if (!activeSession) return;
    setWorkspaceError(null);
    try {
      const res = await api.updateAssistantSession(activeSession.id, {
        provider: nextProv,
      });
      setActiveSession(res.session);
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : 'Failed to update AI provider.');
    }
  };

  const updateSessionScope = async (nextProjects: string[], nextConvs: string[]) => {
    if (!activeSession) return;
    setWorkspaceError(null);
    try {
      const res = await api.updateAssistantSession(activeSession.id, {
        scoped_project_ids: nextProjects,
        scoped_conversation_ids: nextConvs,
      });
      setActiveSession(res.session);
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : 'Failed to update context scope.');
    }
  };

  const toggleProjectScope = (projectId: string) => {
    if (!activeSession) return;
    const exists = activeSession.scoped_project_ids.includes(projectId);
    const next = exists
      ? activeSession.scoped_project_ids.filter((id) => id !== projectId)
      : [...activeSession.scoped_project_ids, projectId].slice(0, 30);
    void updateSessionScope(next, activeSession.scoped_conversation_ids);
  };

  const toggleConversationScope = (convId: string) => {
    if (!activeSession) return;
    const exists = activeSession.scoped_conversation_ids.includes(convId);
    const next = exists
      ? activeSession.scoped_conversation_ids.filter((id) => id !== convId)
      : [...activeSession.scoped_conversation_ids, convId].slice(0, 30);
    void updateSessionScope(activeSession.scoped_project_ids, next);
  };

  const handleStopRequest = async () => {
    const reqId = activeRequestId;
    abortControllerRef.current?.abort();
    if (reqId) {
      try {
        await api.cancelAssistantRequest(reqId);
      } catch {
        // ignore cancel error
      }
    }
  };

  const handleSendInstruction = async (overrideText?: string) => {
    const text = (overrideText ?? instructionText).trim();
    if (!text || !activeSession || processingState !== 'idle') return;

    if (provider !== 'ollama' && !confirmExternalSend) {
      setWorkspaceError(
        'Please confirm sending scoped archive context to the selected external/custom AI provider below before sending.'
      );
      return;
    }

    setWorkspaceError(null);
    if (!overrideText) setInstructionText('');

    const requestId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const controller = new AbortController();
    abortControllerRef.current = controller;
    setActiveRequestId(requestId);
    setProcessingState('thinking');

    try {
      await api.instructAssistant(
        activeSession.id,
        {
          instruction: text,
          permission_level: permissionLevel,
          provider,
          user_confirmed_external_send: provider === 'ollama' ? true : confirmExternalSend,
          request_id: requestId,
        },
        { signal: controller.signal }
      );
      await refreshWorkspace(activeSession.id);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        await refreshWorkspace(activeSession.id);
      } else {
        setWorkspaceError(err instanceof Error ? err.message : 'Instruction failed.');
        await refreshWorkspace(activeSession.id);
      }
    } finally {
      abortControllerRef.current = null;
      setActiveRequestId(null);
      setProcessingState('idle');
    }
  };

  const handleApproveActivity = async (activity: AssistantActivity) => {
    if (processingState !== 'idle') return;
    setWorkspaceError(null);
    setBusyActivityId(activity.id);
    setProcessingState('applying');
    try {
      await api.approveAssistantActivity(
        activity.id,
        activity.requires_destructive_confirm ? Boolean(destructiveConfirmMap[activity.id]) : false
      );
      await Promise.all([refreshWorkspace(activity.session_id), onRefreshAll()]);
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : 'Failed to apply proposed change.');
    } finally {
      setBusyActivityId(null);
      setProcessingState('idle');
    }
  };

  const handleRejectActivity = async (activity: AssistantActivity) => {
    if (processingState !== 'idle') return;
    setWorkspaceError(null);
    setBusyActivityId(activity.id);
    try {
      await api.rejectAssistantActivity(activity.id);
      await refreshWorkspace(activity.session_id);
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : 'Failed to reject proposal.');
    } finally {
      setBusyActivityId(null);
    }
  };

  const handleModifyProposal = (activity: AssistantActivity) => {
    const summaryHint = activity.proposal?.summary || activity.ai_interpretation;
    setInstructionText(`Correction to "${summaryHint}": `);
    composerRef.current?.focus();
  };

  const handleUndoActivity = async (activityId: string) => {
    if (processingState !== 'idle') return;
    setWorkspaceError(null);
    setBusyActivityId(activityId);
    setProcessingState('applying');
    try {
      await api.undoAssistantActivity(activityId);
      await Promise.all([refreshWorkspace(activeSessionId || undefined), onRefreshAll()]);
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : 'Failed to undo AI change.');
    } finally {
      setBusyActivityId(null);
      setProcessingState('idle');
    }
  };

  const handleUndoLatest = async () => {
    if (processingState !== 'idle' || !latestUndoableActivity) return;
    setWorkspaceError(null);
    setBusyActivityId(latestUndoableActivity.id);
    setProcessingState('applying');
    try {
      await api.undoLatestAssistantActivity();
      await Promise.all([refreshWorkspace(activeSessionId || undefined), onRefreshAll()]);
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : 'Failed to undo latest AI change.');
    } finally {
      setBusyActivityId(null);
      setProcessingState('idle');
    }
  };

  const filteredProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter((p) => p.name.toLowerCase().includes(q));
  }, [projects, projectSearch]);

  const providerOptionLabel = (type: AiProviderType) => {
    if (type === 'ollama') {
      return `Ollama (${ollamaChatModel || 'model not set'})`;
    }
    if (type === 'openai_compatible') {
      return `OpenAI-Compatible (${openaiChatModel || 'model not set'})`;
    }
    return `Google Gemini (${geminiChatModel || 'gemini-4-hydrogen'})`;
  };

  if (loadingWorkspace) {
    return (
      <div className="flex-1 flex items-center justify-center p-6">
        <div className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
          <Loader2 className="w-4 h-4 animate-spin" />
          <span>Loading AI Assistant workspace...</span>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-[#F9F9F8] dark:bg-[#0B0E14]">
      {/* Top Controls Bar */}
      <div className="shrink-0 border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] px-4 sm:px-6 py-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <Bot className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
            <div className="min-w-0">
              <h1 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                AI Assistant
              </h1>
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate">
                Direct instructions, error correction, approval previews, and safe undo for your archive
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Session Selector */}
            <div className="flex items-center gap-1">
              <select
                aria-label="Instruction session"
                value={activeSessionId}
                onChange={(e) => {
                  setConfirmDeleteSession(false);
                  void loadSessionDetail(e.target.value);
                }}
                className="max-w-[210px] px-2.5 py-1.5 text-xs rounded-md border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-zinc-800 dark:text-zinc-100 outline-none focus:border-blue-500"
              >
                {sessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title}
                  </option>
                ))}
              </select>

              <button
                type="button"
                onClick={() => void handleCreateSession()}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 whitespace-nowrap"
                title="Start a new instruction session"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>New Session</span>
              </button>

              {activeSession && !confirmDeleteSession && (
                <button
                  type="button"
                  onClick={() => setConfirmDeleteSession(true)}
                  className="p-1.5 rounded-md border border-zinc-200 dark:border-zinc-700 text-zinc-500 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30"
                  title="Delete current session"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}

              {activeSession && confirmDeleteSession && (
                <div className="flex items-center gap-1 pl-1">
                  <button
                    type="button"
                    onClick={() => void handleDeleteSession()}
                    className="px-2 py-1 text-[11px] font-medium rounded bg-red-600 text-white hover:bg-red-700"
                  >
                    Confirm Delete
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteSession(false)}
                    className="px-2 py-1 text-[11px] rounded border border-zinc-300 dark:border-zinc-700"
                  >
                    Cancel
                  </button>
                </div>
              )}
            </div>

            {/* Permission Segmented Control */}
            <div
              className="inline-flex items-center rounded-md border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 p-0.5"
              role="group"
              aria-label="Permission Level"
            >
              {(['read', 'suggest', 'edit'] as AssistantPermissionLevel[]).map((lvl) => {
                const active = permissionLevel === lvl;
                return (
                  <button
                    key={lvl}
                    type="button"
                    onClick={() => void handlePermissionChange(lvl)}
                    className={`px-2.5 py-1 text-xs font-medium rounded transition-colors ${
                      active
                        ? 'bg-blue-600 text-white'
                        : 'text-zinc-600 dark:text-zinc-300 hover:text-zinc-900 dark:hover:text-white'
                    }`}
                  >
                    {permissionLabel(lvl)}
                  </button>
                );
              })}
            </div>

            {/* Provider Selector */}
            <select
              aria-label="AI Provider"
              value={provider}
              onChange={(e) => void handleProviderChange(e.target.value as AiProviderType)}
              className="max-w-[230px] px-2.5 py-1.5 text-xs rounded-md border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-zinc-800 dark:text-zinc-100 outline-none focus:border-blue-500"
            >
              <option value="ollama">{providerOptionLabel('ollama')}</option>
              <option value="openai_compatible">{providerOptionLabel('openai_compatible')}</option>
              <option value="gemini">{providerOptionLabel('gemini')}</option>
            </select>

            <button
              type="button"
              onClick={onOpenAiSettings}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-md border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 whitespace-nowrap"
              title="Open AI Connection Settings"
            >
              <Settings className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">AI Settings</span>
            </button>
          </div>
        </div>

        {/* Permission & Status Sub-bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500 dark:text-zinc-400">
          <div className="flex items-center gap-2">
            <Shield className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
            <span>
              <strong className="font-medium text-zinc-700 dark:text-zinc-200">
                {permissionLabel(permissionLevel)} Mode:
              </strong>{' '}
              {permissionDescription(permissionLevel)}
            </span>
          </div>

          <div className="flex items-center gap-3 tabular-nums">
            <span>
              Scoped: {activeSession?.scoped_project_ids.length ?? 0} project(s),{' '}
              {activeSession?.scoped_conversation_ids.length ?? 0} conversation(s)
            </span>
            {pendingApprovalsCount > 0 && (
              <span className="text-amber-700 dark:text-amber-300 font-medium">
                {pendingApprovalsCount} pending approval
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Visible Processing / Waiting Status Banner */}
      {processingState !== 'idle' ? (
        <div className="shrink-0 border-b border-blue-200 dark:border-blue-900/70 bg-blue-50/70 dark:bg-blue-950/25 px-4 sm:px-6 py-2 flex items-center justify-between gap-3 text-xs text-blue-800 dark:text-blue-200">
          <div className="flex items-center gap-2">
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
            <span>
              {processingState === 'thinking'
                ? 'Thinking — inspecting scoped archive context and preparing response...'
                : 'Applying approved change to your local archive...'}
            </span>
          </div>
          {processingState === 'thinking' && (
            <button
              type="button"
              onClick={() => void handleStopRequest()}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded border border-red-300 dark:border-red-800 bg-white dark:bg-zinc-900 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/30"
            >
              <Square className="w-3 h-3" />
              <span>Stop</span>
            </button>
          )}
        </div>
      ) : pendingApprovalsCount > 0 ? (
        <div className="shrink-0 border-b border-amber-200 dark:border-amber-900/70 bg-amber-50/70 dark:bg-amber-950/20 px-4 sm:px-6 py-2 flex items-center justify-between gap-3 text-xs text-amber-800 dark:text-amber-200">
          <div className="flex items-center gap-2">
            <ClipboardList className="w-3.5 h-3.5 shrink-0" />
            <span>
              Waiting for your approval on {pendingApprovalsCount} proposed change
              {pendingApprovalsCount === 1 ? '' : 's'} — nothing has been modified yet.
            </span>
          </div>
        </div>
      ) : null}

      {workspaceError && (
        <div className="mx-4 sm:mx-6 mt-3 px-3 py-2 rounded-md border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/30 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-2 shrink-0">
          <span>{workspaceError}</span>
          <button
            type="button"
            onClick={() => setWorkspaceError(null)}
            className="text-red-500 hover:text-red-700"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Two-Column Main Split: Instruction Panel + Utility Inspector */}
      <div className="flex-1 flex flex-col lg:flex-row overflow-hidden">
        {/* Left: Conversation-Style Instruction & Approval Panel */}
        <section className="flex-1 flex flex-col min-w-0 overflow-hidden">
          <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-5 space-y-4">
            {messages.length === 0 ? (
              <div className="max-w-2xl mx-auto my-6 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] p-6 space-y-4">
                <div className="space-y-1">
                  <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                    Instruct or Correct the Archive AI
                  </h2>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed">
                    Tell the AI directly what to organize, inspect, correct, or undo. Original conversation message text is never rewritten, and changes require your explicit approval in a preview card.
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {STARTER_PROMPTS.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => {
                        setInstructionText(prompt);
                        composerRef.current?.focus();
                      }}
                      className="text-left p-3 rounded-md border border-zinc-200 dark:border-zinc-800 hover:border-blue-400 dark:hover:border-blue-600 bg-zinc-50/70 dark:bg-zinc-900/50 text-xs text-zinc-700 dark:text-zinc-300 transition-colors"
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="max-w-3xl mx-auto space-y-4">
                {messages.map((msg) => {
                  const linkedActivity = msg.activity_id
                    ? activeSessionActivityMap.get(msg.activity_id) || null
                    : null;

                  if (msg.role === 'user') {
                    return (
                      <div key={msg.id} className="flex justify-end">
                        <div className="max-w-[85%] rounded-lg border border-blue-200 dark:border-blue-900/70 bg-blue-50/80 dark:bg-blue-950/30 px-4 py-3 text-xs text-zinc-900 dark:text-zinc-100 space-y-1">
                          <div className="flex items-center justify-between gap-4 text-[11px] text-blue-700 dark:text-blue-300 font-medium">
                            <span>You</span>
                            <span className="tabular-nums opacity-75">{formatDate(msg.created_at)}</span>
                          </div>
                          <p className="whitespace-pre-wrap leading-relaxed">{msg.content}</p>
                        </div>
                      </div>
                    );
                  }

                  if (msg.role === 'system') {
                    return (
                      <div key={msg.id} className="flex justify-center">
                        <div className="w-full rounded-md border border-zinc-200 dark:border-zinc-800 bg-zinc-100/80 dark:bg-zinc-900/70 px-3.5 py-2.5 text-xs text-zinc-700 dark:text-zinc-300 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <CheckCircle2 className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                            <span className="whitespace-pre-wrap">{msg.content}</span>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            {linkedActivity &&
                              linkedActivity.status === 'executed' &&
                              linkedActivity.undoable && (
                                <button
                                  type="button"
                                  disabled={busyActivityId === linkedActivity.id || processingState !== 'idle'}
                                  onClick={() => void handleUndoActivity(linkedActivity.id)}
                                  className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 hover:bg-zinc-50 dark:hover:bg-zinc-700 disabled:opacity-40"
                                >
                                  <RotateCcw className="w-3 h-3" />
                                  <span>Undo</span>
                                </button>
                              )}
                            <span className="text-[11px] tabular-nums text-zinc-400">
                              {formatDate(msg.created_at)}
                            </span>
                          </div>
                        </div>
                      </div>
                    );
                  }

                  // Assistant message (+ optional Proposal Preview Card)
                  const proposal = linkedActivity?.proposal || null;
                  const showPreviewCard =
                    linkedActivity &&
                    linkedActivity.status === 'pending_approval' &&
                    proposal !== null;
                  const destructiveChecked = Boolean(
                    linkedActivity && destructiveConfirmMap[linkedActivity.id]
                  );

                  return (
                    <div key={msg.id} className="space-y-2.5">
                      <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] px-4 py-3.5 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500 dark:text-zinc-400">
                          <div className="flex items-center gap-2">
                            <span className="font-semibold text-zinc-800 dark:text-zinc-200">
                              AI Assistant
                            </span>
                            {linkedActivity?.model_used && (
                              <span className="text-zinc-400">({linkedActivity.model_used})</span>
                            )}
                          </div>
                          <span className="tabular-nums">{formatDate(msg.created_at)}</span>
                        </div>

                        {linkedActivity?.ai_interpretation && (
                          <div className="text-[11px] text-zinc-500 dark:text-zinc-400 border-b border-zinc-100 dark:border-zinc-800/80 pb-1.5">
                            <span className="font-medium text-zinc-600 dark:text-zinc-300">
                              Understood:
                            </span>{' '}
                            {linkedActivity.ai_interpretation}
                          </div>
                        )}

                        <p className="text-xs text-zinc-800 dark:text-zinc-200 whitespace-pre-wrap leading-relaxed">
                          {msg.content}
                        </p>
                      </div>

                      {showPreviewCard && linkedActivity && proposal && (
                        <div className="rounded-lg border border-amber-300 dark:border-amber-800 bg-white dark:bg-[#12161F] p-4 space-y-3">
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div>
                              <div className="text-[11px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300">
                                Proposed Change Preview
                              </div>
                              <h3 className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 mt-0.5">
                                {proposal.summary}
                              </h3>
                            </div>
                            <span className="text-[11px] text-zinc-500 dark:text-zinc-400 tabular-nums">
                              {proposal.affected_items.length} item
                              {proposal.affected_items.length === 1 ? '' : 's'}
                            </span>
                          </div>

                          {proposal.affected_items.length > 0 && (
                            <div className="rounded-md border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-200 dark:divide-zinc-800 max-h-56 overflow-y-auto">
                              {proposal.affected_items.map((item) => (
                                <div
                                  key={`${item.kind}-${item.id}`}
                                  className="px-3 py-2 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-1.5"
                                >
                                  <div className="min-w-0 flex items-center gap-1.5">
                                    {item.kind === 'conversation' ? (
                                      <button
                                        type="button"
                                        onClick={() => onOpenConversation(item.id)}
                                        className="font-medium text-blue-600 dark:text-blue-400 hover:underline truncate inline-flex items-center gap-1 text-left"
                                      >
                                        <span className="truncate">{item.title}</span>
                                        <ExternalLink className="w-3 h-3 shrink-0" />
                                      </button>
                                    ) : (
                                      <span className="font-medium text-zinc-800 dark:text-zinc-200 truncate">
                                        {item.title}
                                      </span>
                                    )}
                                  </div>
                                  <div className="text-[11px] text-zinc-500 dark:text-zinc-400 shrink-0">
                                    <span>{item.before_value}</span>
                                    <span className="mx-1.5">→</span>
                                    <span className="font-medium text-zinc-800 dark:text-zinc-200">
                                      {item.after_value}
                                    </span>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}

                          {proposal.requires_destructive_confirm && (
                            <div className="rounded-md border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/30 p-3 space-y-2">
                              <div className="flex items-start gap-2 text-xs text-red-700 dark:text-red-300">
                                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                                <span>
                                  {proposal.destructive_warning ||
                                    'This action modifies multiple items, merges conversations, moves items to Trash, or permanently deletes data.'}
                                </span>
                              </div>
                              <label className="flex items-center gap-2 text-xs text-red-800 dark:text-red-200 cursor-pointer select-none">
                                <input
                                  type="checkbox"
                                  checked={destructiveChecked}
                                  onChange={(e) =>
                                    setDestructiveConfirmMap((prev) => ({
                                      ...prev,
                                      [linkedActivity.id]: e.target.checked,
                                    }))
                                  }
                                />
                                <span>I understand and want to confirm this operation.</span>
                              </label>
                            </div>
                          )}

                          {permissionLevel !== 'edit' && (
                            <div className="text-[11px] text-amber-700 dark:text-amber-300 flex flex-wrap items-center justify-between gap-2 bg-amber-50/70 dark:bg-amber-950/20 px-2.5 py-1.5 rounded border border-amber-200 dark:border-amber-900/60">
                              <span>
                                Current mode is {permissionLabel(permissionLevel)}. Switch Permission Level to Edit before approving.
                              </span>
                              <button
                                type="button"
                                onClick={() => void handlePermissionChange('edit')}
                                className="px-2 py-0.5 rounded bg-blue-600 text-white font-medium hover:bg-blue-700"
                              >
                                Switch to Edit
                              </button>
                            </div>
                          )}

                          <div className="flex flex-wrap items-center gap-2 pt-0.5">
                            <button
                              type="button"
                              disabled={
                                permissionLevel !== 'edit' ||
                                busyActivityId === linkedActivity.id ||
                                processingState !== 'idle' ||
                                (proposal.requires_destructive_confirm && !destructiveChecked)
                              }
                              onClick={() => void handleApproveActivity(linkedActivity)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40"
                            >
                              <Check className="w-3.5 h-3.5" />
                              <span>Approve & Apply</span>
                            </button>

                            <button
                              type="button"
                              disabled={busyActivityId === linkedActivity.id || processingState !== 'idle'}
                              onClick={() => void handleRejectActivity(linkedActivity)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                            >
                              <X className="w-3.5 h-3.5" />
                              <span>Reject</span>
                            </button>

                            <button
                              type="button"
                              disabled={processingState !== 'idle'}
                              onClick={() => handleModifyProposal(linkedActivity)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                            >
                              <SlidersHorizontal className="w-3.5 h-3.5" />
                              <span>Modify Instructions</span>
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
                <div ref={messagesEndRef} />
              </div>
            )}
          </div>

          {/* Composer Area */}
          <div className="shrink-0 border-t border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] px-4 sm:px-6 py-3 space-y-2">
            {provider !== 'ollama' && (
              <label className="flex items-center gap-2 text-[11px] text-zinc-600 dark:text-zinc-300 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={confirmExternalSend}
                  onChange={(e) => setConfirmExternalSend(e.target.checked)}
                />
                <span>
                  Allow sending the selected scoped context to{' '}
                  {provider === 'gemini' ? 'Google Gemini' : 'the configured OpenAI-Compatible endpoint'}
                </span>
              </label>
            )}

            <div className="flex items-end gap-2">
              <textarea
                ref={composerRef}
                rows={2}
                value={instructionText}
                onChange={(e) => setInstructionText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void handleSendInstruction();
                  }
                }}
                placeholder="Tell the AI what went wrong, ask about a change, or instruct it to organize, correct, or undo..."
                className="flex-1 resize-none px-3 py-2 text-xs rounded-md border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 outline-none focus:border-blue-500"
              />

              {processingState === 'thinking' ? (
                <button
                  type="button"
                  onClick={() => void handleStopRequest()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-950/50 shrink-0"
                >
                  <Square className="w-3.5 h-3.5" />
                  <span>Stop</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!instructionText.trim() || processingState !== 'idle' || !activeSession}
                  onClick={() => void handleSendInstruction()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40 shrink-0"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>Send</span>
                </button>
              )}
            </div>
          </div>
        </section>

        {/* Right Utility Panel: Context Scope & Activity Log */}
        <aside className="w-full lg:w-[360px] xl:w-[390px] shrink-0 border-t lg:border-t-0 lg:border-l border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] flex flex-col overflow-hidden max-h-[45vh] lg:max-h-none">
          {/* Tabs */}
          <div className="shrink-0 grid grid-cols-2 border-b border-zinc-200 dark:border-zinc-800 text-xs font-medium">
            <button
              type="button"
              onClick={() => setUtilityTab('scope')}
              className={`py-2.5 px-3 flex items-center justify-center gap-1.5 border-b-2 transition-colors ${
                utilityTab === 'scope'
                  ? 'border-blue-600 text-blue-700 dark:text-blue-300'
                  : 'border-transparent text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200'
              }`}
            >
              <Layers className="w-3.5 h-3.5" />
              <span>Context Scope</span>
            </button>
            <button
              type="button"
              onClick={() => setUtilityTab('activity')}
              className={`py-2.5 px-3 flex items-center justify-center gap-1.5 border-b-2 transition-colors ${
                utilityTab === 'activity'
                  ? 'border-blue-600 text-blue-700 dark:text-blue-300'
                  : 'border-transparent text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200'
              }`}
            >
              <History className="w-3.5 h-3.5" />
              <span>Activity Log ({allActivities.length})</span>
            </button>
          </div>

          {utilityTab === 'scope' ? (
            <div className="flex-1 overflow-y-auto p-4 space-y-4">
              <div className="rounded-md border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/60 p-3 text-[11px] text-zinc-600 dark:text-zinc-300 leading-relaxed">
                Your entire archive is never sent automatically. Only the Projects and Conversations checked below, bounded metadata search matches, and recent AI Activity entries are provided to the assistant.
              </div>

              {/* Active Scope Summary + Clear */}
              {activeSession &&
                (activeSession.scoped_project_ids.length > 0 ||
                  activeSession.scoped_conversation_ids.length > 0) && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                      <span>Selected Context</span>
                      <button
                        type="button"
                        onClick={() => void updateSessionScope([], [])}
                        className="text-blue-600 dark:text-blue-400 hover:underline"
                      >
                        Clear All
                      </button>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {activeSession.scoped_project_ids.map((pid) => {
                        const proj = projects.find((p) => p.id === pid);
                        return (
                          <span
                            key={`p-${pid}`}
                            className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] rounded border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900"
                          >
                            <Layers className="w-3 h-3 text-blue-600 dark:text-blue-400" />
                            <span className="truncate max-w-[140px]">{proj?.name || pid}</span>
                            <button
                              type="button"
                              onClick={() => toggleProjectScope(pid)}
                              className="text-zinc-400 hover:text-zinc-700"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </span>
                        );
                      })}
                      {activeSession.scoped_conversation_ids.map((cid) => {
                        const conv = convLookupCache[cid];
                        return (
                          <span
                            key={`c-${cid}`}
                            className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] rounded border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900"
                          >
                            <MessageSquare className="w-3 h-3 text-zinc-500" />
                            <span className="truncate max-w-[140px]">{conv?.title || cid}</span>
                            <button
                              type="button"
                              onClick={() => toggleConversationScope(cid)}
                              className="text-zinc-400 hover:text-zinc-700"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </span>
                        );
                      })}
                    </div>
                  </div>
                )}

              {/* Projects Scope Picker */}
              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs font-medium text-zinc-700 dark:text-zinc-200">
                  <span>Projects ({projects.length})</span>
                </div>
                {projects.length > 6 && (
                  <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900">
                    <Search className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                    <input
                      value={projectSearch}
                      onChange={(e) => setProjectSearch(e.target.value)}
                      placeholder="Filter projects..."
                      className="w-full text-xs bg-transparent outline-none"
                    />
                  </div>
                )}
                <div className="max-h-40 overflow-y-auto rounded-md border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-100 dark:divide-zinc-800/70">
                  {filteredProjects.length === 0 ? (
                    <div className="p-2.5 text-[11px] text-zinc-400">No projects found.</div>
                  ) : (
                    filteredProjects.map((proj) => {
                      const checked = activeSession?.scoped_project_ids.includes(proj.id) ?? false;
                      return (
                        <label
                          key={proj.id}
                          className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs hover:bg-zinc-50 dark:hover:bg-zinc-900/50 cursor-pointer"
                        >
                          <span className="flex items-center gap-2 min-w-0">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleProjectScope(proj.id)}
                            />
                            <span className="truncate text-zinc-800 dark:text-zinc-200">
                              {proj.name}
                            </span>
                          </span>
                          <span className="text-[11px] tabular-nums text-zinc-400 shrink-0">
                            {proj.conversation_count ?? 0}
                          </span>
                        </label>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Conversations Scope Picker */}
              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs font-medium text-zinc-700 dark:text-zinc-200">
                  <span>Conversations</span>
                  {searchingConvs && <Loader2 className="w-3.5 h-3.5 animate-spin text-zinc-400" />}
                </div>
                <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900">
                  <Search className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                  <input
                    value={convSearch}
                    onChange={(e) => setConvSearch(e.target.value)}
                    placeholder="Search archive titles..."
                    className="w-full text-xs bg-transparent outline-none"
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

                <div className="max-h-72 overflow-y-auto rounded-md border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-100 dark:divide-zinc-800/70">
                  {convResults.length === 0 ? (
                    <div className="p-2.5 text-[11px] text-zinc-400">
                      No matching conversations.
                    </div>
                  ) : (
                    convResults.map((conv) => {
                      const checked =
                        activeSession?.scoped_conversation_ids.includes(conv.id) ?? false;
                      return (
                        <label
                          key={conv.id}
                          className="flex items-start gap-2 px-2.5 py-2 text-xs hover:bg-zinc-50 dark:hover:bg-zinc-900/50 cursor-pointer"
                        >
                          <input
                            type="checkbox"
                            className="mt-0.5 shrink-0"
                            checked={checked}
                            onChange={() => toggleConversationScope(conv.id)}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="font-medium text-zinc-800 dark:text-zinc-200 truncate">
                              {conv.title}
                            </div>
                            <div className="text-[11px] text-zinc-400 truncate">
                              {formatSourceLabel(conv.source)}
                              {conv.project_name ? ` · ${conv.project_name}` : ''}
                              {` · ${conv.message_count} msgs`}
                            </div>
                          </div>
                        </label>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="flex-1 overflow-y-auto p-4 space-y-3">
              {/* Undo Most Recent Change Action */}
              <div className="flex items-center justify-between gap-2 pb-2 border-b border-zinc-200 dark:border-zinc-800">
                <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                  Persistent audit trail of AI actions
                </div>
                {latestUndoableActivity && (
                  <button
                    type="button"
                    disabled={
                      permissionLevel !== 'edit' ||
                      processingState !== 'idle' ||
                      busyActivityId === latestUndoableActivity.id
                    }
                    onClick={() => void handleUndoLatest()}
                    title={
                      permissionLevel !== 'edit'
                        ? 'Switch Permission Level to Edit to undo changes'
                        : 'Undo the most recent reversible AI change'
                    }
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 whitespace-nowrap"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Undo Most Recent</span>
                  </button>
                )}
              </div>

              {allActivities.length === 0 ? (
                <div className="py-8 text-center text-xs text-zinc-400">
                  No AI Assistant activities recorded yet.
                </div>
              ) : (
                <div className="space-y-2.5">
                  {allActivities.map((act) => {
                    const badge = statusDisplay(act.status);
                    return (
                      <div
                        key={act.id}
                        className="rounded-md border border-zinc-200 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-900/40 p-3 space-y-2 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className={`px-1.5 py-0.5 text-[10px] font-medium rounded border ${badge.className}`}
                          >
                            {badge.label}
                          </span>
                          <span className="text-[11px] tabular-nums text-zinc-400">
                            {formatDate(act.created_at)}
                          </span>
                        </div>

                        <div>
                          <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                            Instruction
                          </div>
                          <div className="font-medium text-zinc-800 dark:text-zinc-200 line-clamp-2">
                            {act.user_instruction}
                          </div>
                        </div>

                        {act.proposal?.summary && (
                          <div className="text-[11px] text-zinc-600 dark:text-zinc-300">
                            <span className="font-medium">Action:</span> {act.proposal.summary}
                          </div>
                        )}

                        {act.actual_changes.length > 0 && (
                          <div className="space-y-0.5 text-[11px] text-zinc-600 dark:text-zinc-300 border-t border-zinc-200/70 dark:border-zinc-800 pt-1.5">
                            {act.actual_changes.map((ch, idx) => (
                              <div key={`${act.id}-ch-${idx}`} className="truncate">
                                • {ch.title}: {ch.detail}
                              </div>
                            ))}
                          </div>
                        )}

                        <div className="flex items-center justify-between gap-2 pt-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                          <span className="truncate">{act.execution_result}</span>
                          {act.status === 'executed' && act.undoable && (
                            <button
                              type="button"
                              disabled={
                                permissionLevel !== 'edit' ||
                                processingState !== 'idle' ||
                                busyActivityId === act.id
                              }
                              onClick={() => void handleUndoActivity(act.id)}
                              title={
                                permissionLevel !== 'edit'
                                  ? 'Switch Permission Level to Edit to undo'
                                  : 'Undo this change'
                              }
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-700 disabled:opacity-40 shrink-0"
                            >
                              <RotateCcw className="w-3 h-3" />
                              <span>Undo</span>
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
};
