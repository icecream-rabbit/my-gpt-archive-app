import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowDownUp,
  ArrowLeft,
  BookOpen,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Code2,
  Copy,
  Database,
  Download,
  Edit3,
  FileText,
  GitBranch,
  GitMerge,
  Image as ImageIcon,
  LayoutList,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Star,
  Trash2,
  Unlink,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { api } from '../lib/api';
import { copyToClipboard, formatBytes, formatDate, formatSourceLabel } from '../lib/format';
import { MessageOrderingRepairModal } from './MessageOrderingRepairModal';
import {
  ReaderMessageItem,
  type ImagePreviewPayload,
  type ToolGroupInfo,
} from './ReaderMessageItem';
import type {
  ArchiveMessage,
  AttachmentRelinkResult,
  AttachmentScanReport,
  ConversationSummary,
  Folder,
  MessageVersion,
  Note,
  Project,
  ReaderDisplayMode,
  TrueMergeRecord,
  TrueMergeSourceSummary,
  VirtualMerge,
} from '../types/archive';

interface ConversationReaderProps {
  mode: 'conversation' | 'merge';
  targetId: string;
  initialFocusMessageId?: string | null;
  initialEditMode?: boolean;
  projects: Project[];
  folders: Folder[];
  settings: Record<string, string>;
  onUpdateSettings: (patch: Record<string, string>) => Promise<void>;
  onBack: () => void;
  onRefreshArchive: () => Promise<void>;
  onOpenConversation: (
    id: string,
    focusMessageId?: string | null,
    options?: { enterEditMode?: boolean }
  ) => void;
  onOpenExport: (scope: 'conversation' | 'merge', id: string) => void;
  onSendToKnowledge: (conversationIds: string[], titleSuggestion?: string) => void;
  onSendToAssistant?: (conversationIds: string[]) => void;
  onOpenMergeManager?: (mergeId: string) => void;
}

const CHUNK_SIZE = 100;

function parseOverrides(raw: string | undefined): Record<string, ReaderDisplayMode> {
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj === 'object') return obj as Record<string, ReaderDisplayMode>;
  } catch {
    // ignore malformed override json
  }
  return {};
}

function isValidDisplayMode(val: unknown): val is ReaderDisplayMode {
  return val === 'chat' || val === 'document' || val === 'compact';
}

export const ConversationReader: React.FC<ConversationReaderProps> = ({
  mode,
  targetId,
  initialFocusMessageId,
  initialEditMode,
  projects,
  folders,
  settings,
  onUpdateSettings,
  onBack,
  onRefreshArchive,
  onOpenConversation,
  onOpenExport,
  onSendToKnowledge,
  onSendToAssistant,
  onOpenMergeManager,
}) => {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [conversation, setConversation] = useState<
    (ConversationSummary & { current_node: string | null; has_raw_json: number }) | null
  >(null);
  const [mergeMeta, setMergeMeta] = useState<Omit<VirtualMerge, 'items'> | null>(null);
  const [sourceSections, setSourceSections] = useState<
    Array<{
      conversation_id: string;
      external_id: string | null;
      title: string;
      position: number;
      start_index: number;
      message_count: number;
      created_at: number;
    }>
  >([]);
  const [messages, setMessages] = useState<ArchiveMessage[]>([]);
  const [branchCount, setBranchCount] = useState(0);
  const [includeBranches, setIncludeBranches] = useState(false);
  const [notes, setNotes] = useState<Note[]>([]);
  const [editableCopies, setEditableCopies] = useState<Array<{ id: string; title: string; updated_at: number }>>([]);
  const [includedInMerges, setIncludedInMerges] = useState<Array<{ id: string; title: string }>>([]);
  const [trueMergeInfo, setTrueMergeInfo] = useState<{
    true_merge: Omit<TrueMergeRecord, 'sources'>;
    sources: TrueMergeSourceSummary[];
  } | null>(null);
  const [confirmUnmergeOpen, setConfirmUnmergeOpen] = useState(false);
  const [unmerging, setUnmerging] = useState(false);
  const [unmergeError, setUnmergeError] = useState<string | null>(null);
  const [orderingRepairOpen, setOrderingRepairOpen] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<ImagePreviewPayload | null>(null);
  const [lightboxActualSize, setLightboxActualSize] = useState(false);
  const [relinkModalOpen, setRelinkModalOpen] = useState(false);
  const [relinkScan, setRelinkScan] = useState<AttachmentScanReport | null>(null);
  const [relinkBusy, setRelinkBusy] = useState(false);
  const [relinkResult, setRelinkResult] = useState<AttachmentRelinkResult | null>(null);
  const [relinkError, setRelinkError] = useState<string | null>(null);
  const relinkFileInputRef = useRef<HTMLInputElement | null>(null);

  // Display mode preferences
  const targetKey = `${mode}:${targetId}`;
  const globalDefaultMode: ReaderDisplayMode = isValidDisplayMode(settings.default_display_mode)
    ? settings.default_display_mode
    : 'chat';
  const overridesMap = useMemo(
    () => parseOverrides(settings.reader_mode_overrides),
    [settings.reader_mode_overrides]
  );
  const savedOverrideMode = isValidDisplayMode(overridesMap[targetKey])
    ? overridesMap[targetKey]
    : null;
  const [displayMode, setDisplayMode] = useState<ReaderDisplayMode>(
    savedOverrideMode || globalDefaultMode
  );

  useEffect(() => {
    setDisplayMode(savedOverrideMode || globalDefaultMode);
  }, [targetKey, savedOverrideMode, globalDefaultMode]);

  // Reader UI states
  const [showInspector, setShowInspector] = useState(true);
  const [serifProse, setSerifProse] = useState(false);
  const [wideReader, setWideReader] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [selectedMsgIds, setSelectedMsgIds] = useState<Set<string>>(new Set());
  const [selectionMode, setSelectionMode] = useState(false);

  // Edit Mode & Strategy state
  const [editModeActive, setEditModeActive] = useState<boolean>(Boolean(initialEditMode));
  const [strategyModal, setStrategyModal] = useState<{
    open: boolean;
    copyTitle: string;
    pendingAction?: { type: 'edit' | 'delete'; msg: ArchiveMessage } | null;
  }>({ open: false, copyTitle: '', pendingAction: null });
  const [cloningCopy, setCloningCopy] = useState(false);
  const [deleteConfirmMsg, setDeleteConfirmMsg] = useState<ArchiveMessage | null>(null);
  const [deletingMsg, setDeletingMsg] = useState(false);

  // Chunked windowing for thousands of messages
  const [windowStart, setWindowStart] = useState(0);
  const [windowEnd, setWindowEnd] = useState(CHUNK_SIZE);

  // In-conversation search
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [currentMatchIdx, setCurrentMatchIdx] = useState(0);

  // Modals / Inline editors
  const [rawJsonModal, setRawJsonModal] = useState<{ open: boolean; data: unknown }>({
    open: false,
    data: null,
  });
  const [editingMsg, setEditingMsg] = useState<{ id: string; content: string; note: string } | null>(
    null
  );
  const [versionModal, setVersionModal] = useState<{
    messageId: string;
    versions: MessageVersion[];
  } | null>(null);
  const [newNoteDraft, setNewNoteDraft] = useState<{
    open: boolean;
    messageId: string | null;
    title: string;
    content: string;
  }>({ open: false, messageId: null, title: '', content: '' });
  const [newTagName, setNewTagName] = useState('');
  const [newMessageDraft, setNewMessageDraft] = useState<{
    role: 'user' | 'assistant' | 'system' | 'developer' | 'tool';
    content: string;
  }>({
    role: 'user',
    content: '',
  });
  const [editingTitle, setEditingTitle] = useState<string | null>(null);
  const [sessionRevealRoles, setSessionRevealRoles] = useState<{ system: boolean; developer: boolean }>({
    system: false,
    developer: false,
  });

  const msgRefs = useRef<Record<string, HTMLDivElement | null>>({});

  useEffect(() => {
    setLightboxActualSize(false);
    if (!lightboxImage) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLightboxImage(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxImage]);

  const openConversationImageRelink = async () => {
    if (!conversation) return;
    setRelinkModalOpen(true);
    setRelinkResult(null);
    setRelinkError(null);
    setRelinkBusy(true);
    try {
      const scan = await api.scanAttachments(conversation.id);
      setRelinkScan(scan);
    } catch (err) {
      setRelinkError(err instanceof Error ? err.message : 'Failed to scan conversation images.');
    } finally {
      setRelinkBusy(false);
    }
  };

  const runConversationImageRelink = async (files: File[]) => {
    if (!conversation) return;
    setRelinkBusy(true);
    setRelinkError(null);
    try {
      const res = await api.relinkAttachments(files, conversation.id);
      setRelinkResult(res);
      const scan = await api.scanAttachments(conversation.id);
      setRelinkScan(scan);
      await loadData({ preserveWindow: true });
      await onRefreshArchive();
    } catch (err) {
      setRelinkError(err instanceof Error ? err.message : 'Failed to relink images.');
    } finally {
      setRelinkBusy(false);
    }
  };

  const loadData = async (options?: { preserveWindow?: boolean; scrollToBottomWindow?: boolean }) => {
    setLoading(true);
    setError(null);
    try {
      if (mode === 'conversation') {
        const data = await api.getConversation(targetId, includeBranches);
        setConversation(data.conversation);
        setMergeMeta(null);
        setSourceSections([]);
        setMessages(data.messages);
        setBranchCount(data.branch_message_count);
        setNotes(data.notes);
        setEditableCopies(data.editable_copies);
        setIncludedInMerges(data.included_in_merges);
        setTrueMergeInfo(data.true_merge_info || null);

        const showSys = settings.show_system_messages === '1';
        const showDev = settings.show_developer_messages === '1';
        let revealSys = false;
        let revealDev = false;
        if (initialFocusMessageId) {
          const target = data.messages.find((m) => m.id === initialFocusMessageId);
          if (target?.role === 'system' && !showSys) revealSys = true;
          if (target?.role === 'developer' && !showDev) revealDev = true;
        }
        if (revealSys || revealDev) {
          setSessionRevealRoles((prev) => ({
            system: prev.system || revealSys,
            developer: prev.developer || revealDev,
          }));
        }

        const effectiveMsgs = data.messages.filter((m) => {
          if (m.role === 'system' && !showSys && !revealSys) return false;
          if (m.role === 'developer' && !showDev && !revealDev) return false;
          return true;
        });

        if (options?.scrollToBottomWindow) {
          setWindowStart((prev) => Math.min(prev, Math.max(0, effectiveMsgs.length - CHUNK_SIZE)));
          setWindowEnd(effectiveMsgs.length);
        } else if (options?.preserveWindow) {
          setWindowStart((prev) => Math.min(prev, Math.max(0, effectiveMsgs.length - 1)));
          setWindowEnd((prev) => Math.min(effectiveMsgs.length, Math.max(CHUNK_SIZE, prev)));
        } else if (initialFocusMessageId) {
          const idx = effectiveMsgs.findIndex((m) => m.id === initialFocusMessageId);
          if (idx >= 0) {
            setWindowStart(Math.max(0, idx - 30));
            setWindowEnd(Math.min(effectiveMsgs.length, idx + 70));
          } else {
            setWindowStart(0);
            setWindowEnd(CHUNK_SIZE);
          }
        } else {
          setWindowStart(0);
          setWindowEnd(CHUNK_SIZE);
        }
      } else {
        const data = await api.getMergeReader(targetId);
        setMergeMeta(data.merge);
        setConversation(null);
        setSourceSections(data.source_sections);
        setMessages(data.messages);
        setBranchCount(0);
        setNotes([]);
        setEditableCopies([]);
        setIncludedInMerges([]);
        setTrueMergeInfo(null);
        if (!options?.preserveWindow) {
          setWindowStart(0);
          setWindowEnd(CHUNK_SIZE);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load conversation.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setSelectedMsgIds(new Set());
    setSelectionMode(false);
    setSearchTerm('');
    setEditingMsg(null);
    setDeleteConfirmMsg(null);
    setEditingTitle(null);
    setEditModeActive(Boolean(initialEditMode));
    setSessionRevealRoles({ system: false, developer: false });
    setConfirmUnmergeOpen(false);
    setUnmergeError(null);
    loadData();
  }, [mode, targetId, includeBranches, initialEditMode]);

  useEffect(() => {
    if (!loading && initialFocusMessageId && msgRefs.current[initialFocusMessageId]) {
      setTimeout(() => {
        msgRefs.current[initialFocusMessageId]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 100);
    }
  }, [loading, initialFocusMessageId, windowStart, windowEnd]);

  const handleSelectDisplayMode = async (nextMode: ReaderDisplayMode) => {
    setDisplayMode(nextMode);
    const nextOverrides = { ...overridesMap };
    if (nextMode === globalDefaultMode) {
      delete nextOverrides[targetKey];
    } else {
      nextOverrides[targetKey] = nextMode;
    }
    await onUpdateSettings({
      reader_mode_overrides: JSON.stringify(nextOverrides),
    });
  };

  const handleResetDisplayOverride = async () => {
    setDisplayMode(globalDefaultMode);
    const nextOverrides = { ...overridesMap };
    delete nextOverrides[targetKey];
    await onUpdateSettings({
      reader_mode_overrides: JSON.stringify(nextOverrides),
    });
  };

  const showSystemMessages = settings.show_system_messages === '1' || sessionRevealRoles.system;
  const showDeveloperMessages = settings.show_developer_messages === '1' || sessionRevealRoles.developer;

  const roleCounts = useMemo(() => {
    let system = 0;
    let developer = 0;
    let tool = 0;
    let unknown = 0;
    for (const m of messages) {
      if (m.role === 'system') system++;
      else if (m.role === 'developer') developer++;
      else if (m.role === 'tool') tool++;
      else if (m.role === 'unknown') unknown++;
    }
    return { system, developer, tool, unknown };
  }, [messages]);

  const filteredMessages = useMemo(
    () =>
      messages.filter((m) => {
        if (m.role === 'system' && !showSystemMessages) return false;
        if (m.role === 'developer' && !showDeveloperMessages) return false;
        return true;
      }),
    [messages, showSystemMessages, showDeveloperMessages]
  );

  const matchingMessageIndices = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return [];
    const hits: number[] = [];
    filteredMessages.forEach((m, idx) => {
      if (m.content.toLowerCase().includes(q) || m.author_name.toLowerCase().includes(q)) {
        hits.push(idx);
      }
    });
    return hits;
  }, [filteredMessages, searchTerm]);

  useEffect(() => {
    setCurrentMatchIdx(0);
  }, [searchTerm]);

  const jumpToMessageIndex = (idx: number) => {
    if (idx < 0 || idx >= filteredMessages.length) return;
    if (idx < windowStart || idx >= windowEnd) {
      setWindowStart(Math.max(0, idx - 30));
      setWindowEnd(Math.min(filteredMessages.length, idx + 70));
    }
    const targetMsg = filteredMessages[idx];
    setTimeout(() => {
      msgRefs.current[targetMsg.id]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 60);
  };

  const handleCycleMatch = (dir: 1 | -1) => {
    if (matchingMessageIndices.length === 0) return;
    const next =
      (currentMatchIdx + dir + matchingMessageIndices.length) % matchingMessageIndices.length;
    setCurrentMatchIdx(next);
    jumpToMessageIndex(matchingMessageIndices[next]);
  };

  const handleRegisterRef = useCallback((id: string, el: HTMLDivElement | null) => {
    msgRefs.current[id] = el;
  }, []);

  const handleToggleSelect = useCallback((id: string) => {
    setSelectedMsgIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleStartAddNote = useCallback((messageId: string) => {
    setNewNoteDraft({ open: true, messageId, title: '', content: '' });
  }, []);

  const handleCopyMessage = useCallback(async (msg: ArchiveMessage) => {
    await copyToClipboard(msg.content);
    setCopiedId(msg.id);
    setTimeout(() => setCopiedId(null), 1500);
  }, []);

  const handleCopyEntireConversation = async () => {
    const title = mode === 'conversation' ? conversation?.title : mergeMeta?.title;
    const formatted = [
      `# ${title || 'Conversation'}`,
      '',
      ...messages.map(
        (m) =>
          `### ${m.author_name || m.role}${m.created_at ? ` (${formatDate(m.created_at, true)})` : ''}\n\n${m.content}`
      ),
    ].join('\n\n---\n\n');
    await copyToClipboard(formatted);
    setCopiedId('__ALL__');
    setTimeout(() => setCopiedId(null), 1500);
  };

  const handleCopySelectedMessages = async () => {
    const selected = messages.filter((m) => selectedMsgIds.has(m.id));
    if (selected.length === 0) return;
    const text = selected
      .map((m) => `[${m.author_name || m.role}]\n${m.content}`)
      .join('\n\n---\n\n');
    await copyToClipboard(text);
    setCopiedId('__SELECTED__');
    setTimeout(() => setCopiedId(null), 1500);
  };

  const openEditStrategyModal = (pendingAction: { type: 'edit' | 'delete'; msg: ArchiveMessage } | null = null) => {
    if (!conversation) return;
    setStrategyModal({
      open: true,
      copyTitle: `${conversation.title} (Editable Copy)`,
      pendingAction,
    });
  };

  const handleChooseEditOriginal = () => {
    const pending = strategyModal.pendingAction;
    setStrategyModal({ open: false, copyTitle: '', pendingAction: null });
    setEditModeActive(true);
    if (pending?.type === 'edit') {
      setEditingMsg({ id: pending.msg.id, content: pending.msg.content, note: '' });
    } else if (pending?.type === 'delete') {
      setDeleteConfirmMsg(pending.msg);
    }
  };

  const handleChooseEditCopy = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!conversation) return;
    setCloningCopy(true);
    try {
      const nextTitle = strategyModal.copyTitle.trim() || `${conversation.title} (Editable Copy)`;
      const created = await api.cloneConversation(conversation.id, nextTitle);
      setStrategyModal({ open: false, copyTitle: '', pendingAction: null });
      await onRefreshArchive();
      onOpenConversation(created.id, null, { enterEditMode: true });
    } finally {
      setCloningCopy(false);
    }
  };

  const handleStartEditMessage = useCallback(
    (msg: ArchiveMessage) => {
      if (mode !== 'conversation' || !conversation) return;
      if (conversation.is_external === 1 && !editModeActive) {
        openEditStrategyModal({ type: 'edit', msg });
        return;
      }
      setEditModeActive(true);
      setEditingMsg({ id: msg.id, content: msg.content, note: '' });
    },
    [mode, conversation, editModeActive]
  );

  const handleRequestDeleteMessage = useCallback(
    (msg: ArchiveMessage) => {
      if (mode !== 'conversation' || !conversation) return;
      if (conversation.is_external === 1 && !editModeActive) {
        openEditStrategyModal({ type: 'delete', msg });
        return;
      }
      setEditModeActive(true);
      setDeleteConfirmMsg(msg);
    },
    [mode, conversation, editModeActive]
  );

  const handleConfirmDeleteMessage = async () => {
    if (!deleteConfirmMsg) return;
    setDeletingMsg(true);
    try {
      await api.deleteMessage(deleteConfirmMsg.id);
      if (editingMsg?.id === deleteConfirmMsg.id) {
        setEditingMsg(null);
      }
      setSelectedMsgIds((prev) => {
        const next = new Set(prev);
        next.delete(deleteConfirmMsg.id);
        return next;
      });
      setDeleteConfirmMsg(null);
      await loadData({ preserveWindow: true });
      await onRefreshArchive();
    } finally {
      setDeletingMsg(false);
    }
  };

  const handleSaveTitle = async () => {
    if (!conversation || editingTitle === null || !editingTitle.trim()) {
      setEditingTitle(null);
      return;
    }
    await api.updateConversation(conversation.id, { title: editingTitle.trim() });
    setEditingTitle(null);
    await loadData({ preserveWindow: true });
    await onRefreshArchive();
  };

  const handleSaveMessageEdit = async () => {
    if (!editingMsg) return;
    await api.editMessage(editingMsg.id, editingMsg.content, editingMsg.note || 'Manual edit');
    setEditingMsg(null);
    await loadData({ preserveWindow: true });
    await onRefreshArchive();
  };

  const handleOpenVersions = useCallback(async (messageId: string) => {
    const res = await api.getMessageVersions(messageId);
    setVersionModal({ messageId, versions: res.versions });
  }, []);

  const handleRestoreVersion = async (messageId: string, versionId: string) => {
    await api.restoreMessageVersion(messageId, versionId);
    setVersionModal(null);
    await loadData({ preserveWindow: true });
    await onRefreshArchive();
  };

  const handleAddMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!conversation || !newMessageDraft.content.trim()) return;
    await api.addMessage(conversation.id, newMessageDraft.role, newMessageDraft.content.trim());
    setNewMessageDraft({ ...newMessageDraft, content: '' });
    await loadData({ scrollToBottomWindow: true });
    await onRefreshArchive();
  };

  const handleAddNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newNoteDraft.content.trim()) return;
    await api.createNote({
      title:
        newNoteDraft.title.trim() ||
        (newNoteDraft.messageId ? 'Message Annotation' : `Note on ${conversation?.title || 'Conversation'}`),
      content: newNoteDraft.content.trim(),
      conversation_id: conversation?.id || null,
      message_id: newNoteDraft.messageId,
      project_id: conversation?.project_id || null,
      folder_id: conversation?.folder_id || null,
      note_type: 'user_note',
    });
    setNewNoteDraft({ open: false, messageId: null, title: '', content: '' });
    await loadData();
    await onRefreshArchive();
  };

  const handleAddTag = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!conversation || !newTagName.trim()) return;
    await api.addConversationTag(conversation.id, newTagName.trim());
    setNewTagName('');
    await loadData();
    await onRefreshArchive();
  };

  const handleRemoveTag = async (tagId: string) => {
    if (!conversation) return;
    await api.removeConversationTag(conversation.id, tagId);
    await loadData();
    await onRefreshArchive();
  };

  const handleInspectRaw = async () => {
    if (!conversation) return;
    const data = await api.getRawJson(conversation.id);
    setRawJsonModal({ open: true, data: data.raw_json });
  };

  const visibleMessages = useMemo(
    () => filteredMessages.slice(windowStart, windowEnd),
    [filteredMessages, windowStart, windowEnd]
  );

  const toolGroupMap = useMemo(() => {
    const map = new Map<string, ToolGroupInfo>();
    let i = 0;
    while (i < visibleMessages.length) {
      if (visibleMessages[i].role === 'tool') {
        let j = i;
        while (j + 1 < visibleMessages.length && visibleMessages[j + 1].role === 'tool') {
          j++;
        }
        const groupSize = j - i + 1;
        for (let k = i; k <= j; k++) {
          map.set(visibleMessages[k].id, {
            isFirstInGroup: k === i,
            isLastInGroup: k === j,
            groupSize,
            indexInGroup: k - i,
          });
        }
        i = j + 1;
      } else {
        i++;
      }
    }
    return map;
  }, [visibleMessages]);

  const sectionStartMsgMap = useMemo(() => {
    const map = new Map<string, (typeof sourceSections)[number]>();
    for (const s of sourceSections) {
      const firstFiltered = filteredMessages.find((m) => m.source_conversation_id === s.conversation_id);
      if (firstFiltered) {
        map.set(firstFiltered.id, s);
      }
    }
    return map;
  }, [sourceSections, filteredMessages]);

  const sectionFilteredIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    sourceSections.forEach((s) => {
      const idx = filteredMessages.findIndex((m) => m.source_conversation_id === s.conversation_id);
      if (idx >= 0) map.set(s.conversation_id, idx);
    });
    return map;
  }, [sourceSections, filteredMessages]);

  if (loading) {
    return (
      <div className="flex-1 flex items-center justify-center text-sm text-zinc-500">
        Loading conversation...
      </div>
    );
  }

  if (error || (!conversation && !mergeMeta)) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-3">
        <p className="text-sm text-red-600 dark:text-red-400">{error || 'Conversation not found.'}</p>
        <button
          type="button"
          onClick={onBack}
          className="px-3 py-1.5 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700"
        >
          Back to Archive
        </button>
      </div>
    );
  }

  const title = mode === 'conversation' ? conversation!.title : mergeMeta!.title;
  const activeMatchMsgId =
    matchingMessageIndices.length > 0 ? filteredMessages[matchingMessageIndices[currentMatchIdx]]?.id : null;
  const isCopiedRecord = Boolean(mode === 'conversation' && conversation?.cloned_from_id);
  const isOriginalRecord = Boolean(mode === 'conversation' && conversation && conversation.is_external === 1);
  const hasDisplayOverride = Boolean(savedOverrideMode && savedOverrideMode !== globalDefaultMode);

  const containerWidthClass =
    displayMode === 'chat'
      ? wideReader
        ? 'max-w-5xl'
        : 'max-w-4xl'
      : wideReader
      ? 'max-w-6xl'
      : 'max-w-4xl';

  return (
    <div className="flex-1 flex h-full overflow-hidden">
      {/* Main Reading Column */}
      <div className="flex-1 flex flex-col h-full overflow-hidden">
        {/* Reader Toolbar */}
        <div className="shrink-0 border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            <button
              type="button"
              onClick={onBack}
              className="p-1.5 rounded-md hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-600 dark:text-zinc-300 shrink-0"
              title="Back to list"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>

            <div className="min-w-0 flex-1">
              {editingTitle !== null ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleSaveTitle();
                  }}
                  className="flex items-center gap-1.5"
                >
                  <input
                    autoFocus
                    value={editingTitle}
                    onChange={(e) => setEditingTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') setEditingTitle(null);
                    }}
                    aria-label="Conversation title"
                    className="px-2 py-0.5 text-sm font-semibold rounded border border-blue-500 bg-white dark:bg-zinc-900 w-full max-w-md outline-none"
                  />
                  <button
                    type="submit"
                    className="px-2 py-1 text-xs rounded bg-blue-600 text-white hover:bg-blue-700"
                  >
                    Save
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingTitle(null)}
                    className="px-2 py-1 text-xs rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    Cancel
                  </button>
                </form>
              ) : (
                <div className="flex items-center gap-2 min-w-0">
                  <h1 className="text-sm font-semibold truncate">{title}</h1>
                  {mode === 'conversation' && (
                    <button
                      type="button"
                      onClick={() => setEditingTitle(title)}
                      className="p-1 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                      title="Rename conversation"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              )}

              <div className="text-[11px] text-zinc-500 dark:text-zinc-400 flex flex-wrap items-center gap-1.5 tabular-nums">
                {mode === 'conversation' ? (
                  <>
                    <span>{formatSourceLabel(conversation!.source)}</span>
                    {conversation!.model_slug && (
                      <>
                        <span>·</span>
                        <span>{conversation!.model_slug}</span>
                      </>
                    )}
                    <span>·</span>
                    <span>{messages.length} messages</span>
                    <span>·</span>
                    <span>{formatDate(conversation!.created_at)}</span>
                    {trueMergeInfo && (
                      <>
                        <span>·</span>
                        <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300 font-medium">
                          <Database className="w-3 h-3" />
                          True Merge ({trueMergeInfo.sources.length} sources)
                        </span>
                      </>
                    )}
                    {isCopiedRecord && (
                      <>
                        <span>·</span>
                        <span className="text-blue-600 dark:text-blue-400 font-medium">
                          Copy of {conversation!.cloned_from_title || 'original'}
                        </span>
                      </>
                    )}
                    {editModeActive && (
                      <>
                        <span>·</span>
                        <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                          Edit Mode Active
                        </span>
                      </>
                    )}
                  </>
                ) : (
                  <>
                    <span className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400">
                      <GitMerge className="w-3 h-3" /> Virtual Merge
                    </span>
                    <span>·</span>
                    <span>{sourceSections.length} source conversations</span>
                    <span>·</span>
                    <span>{messages.length} continuous messages</span>
                  </>
                )}
              </div>
            </div>
          </div>

          {/* Display Mode Selector & Action Buttons */}
          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            {/* Visible Display Mode Selector */}
            <div
              role="group"
              aria-label="Conversation Display Mode"
              className="inline-flex items-center p-0.5 rounded-md border border-zinc-200 dark:border-zinc-700 bg-zinc-100/80 dark:bg-zinc-900 text-xs"
            >
              {(
                [
                  { id: 'chat', label: 'Chat App', icon: MessageSquare },
                  { id: 'document', label: 'Document', icon: FileText },
                  { id: 'compact', label: 'Compact', icon: LayoutList },
                ] as const
              ).map((opt) => {
                const Icon = opt.icon;
                const active = displayMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => handleSelectDisplayMode(opt.id)}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded font-medium transition-colors whitespace-nowrap shrink-0 ${
                      active
                        ? 'bg-white dark:bg-[#1E2534] text-zinc-900 dark:text-zinc-100 shadow-xs'
                        : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>

            {branchCount > 0 && (
              <button
                type="button"
                onClick={() => setIncludeBranches((v) => !v)}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-md border transition-colors whitespace-nowrap shrink-0 ${
                  includeBranches
                    ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:text-blue-300'
                    : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                }`}
                title="Toggle edited/regenerated ChatGPT branches"
              >
                <GitBranch className="w-3.5 h-3.5" />
                <span>{includeBranches ? 'All Branches' : `+${branchCount} Branches`}</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setSearchOpen((v) => !v)}
              className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-md border transition-colors whitespace-nowrap shrink-0 ${
                searchOpen
                  ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:text-blue-300'
                  : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800'
              }`}
            >
              <Search className="w-3.5 h-3.5" />
              <span>Find</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setSelectionMode((v) => !v);
                if (selectionMode) setSelectedMsgIds(new Set());
              }}
              className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-md border transition-colors whitespace-nowrap shrink-0 ${
                selectionMode
                  ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:text-blue-300'
                  : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800'
              }`}
            >
              <Check className="w-3.5 h-3.5" />
              <span>Select</span>
            </button>

            <button
              type="button"
              onClick={handleCopyEntireConversation}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-md border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 whitespace-nowrap shrink-0"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>{copiedId === '__ALL__' ? 'Copied' : 'Copy All'}</span>
            </button>

            <button
              type="button"
              onClick={() =>
                onSendToKnowledge(
                  mode === 'conversation'
                    ? [conversation!.id]
                    : sourceSections.map((s) => s.conversation_id),
                  title
                )
              }
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-md border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 whitespace-nowrap shrink-0"
            >
              <BookOpen className="w-3.5 h-3.5" />
              <span>Extract Knowledge</span>
            </button>

            {onSendToAssistant && (
              <button
                type="button"
                onClick={() =>
                  onSendToAssistant(
                    mode === 'conversation'
                      ? [conversation!.id]
                      : sourceSections.map((s) => s.conversation_id)
                  )
                }
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-md border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 whitespace-nowrap shrink-0"
              >
                <Bot className="w-3.5 h-3.5" />
                <span>AI Assistant</span>
              </button>
            )}

            {mode === 'merge' && onOpenMergeManager && (
              <button
                type="button"
                onClick={() => onOpenMergeManager(targetId)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-md border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 whitespace-nowrap shrink-0"
              >
                <GitMerge className="w-3.5 h-3.5" />
                <span>Manage Merge</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => onOpenExport(mode, targetId)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-md border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export</span>
            </button>

            {mode === 'conversation' && (
              editModeActive ? (
                <button
                  type="button"
                  onClick={() => {
                    setEditModeActive(false);
                    setEditingMsg(null);
                    setEditingTitle(null);
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md border border-emerald-600 text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/30 hover:bg-emerald-100 dark:hover:bg-emerald-950/50 whitespace-nowrap shrink-0"
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>Done Editing</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => openEditStrategyModal(null)}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 whitespace-nowrap shrink-0"
                >
                  <Edit3 className="w-3.5 h-3.5" />
                  <span>Edit Mode</span>
                </button>
              )
            )}

            <button
              type="button"
              onClick={() => setShowInspector((v) => !v)}
              className={`px-2.5 py-1.5 text-xs rounded-md border transition-colors whitespace-nowrap shrink-0 ${
                showInspector
                  ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:text-blue-300'
                  : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800'
              }`}
              title="Toggle Details & Notes sidebar"
            >
              Details
            </button>
          </div>
        </div>

        {/* Active Edit Mode Banner */}
        {mode === 'conversation' && editModeActive && (
          <div className="shrink-0 border-b border-zinc-200 dark:border-zinc-800 bg-blue-50/70 dark:bg-blue-950/25 px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2 text-zinc-700 dark:text-zinc-200">
              <Edit3 className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
              {isCopiedRecord ? (
                <span>
                  <strong className="font-semibold">Editing Independent Copy:</strong> Original conversation remains untouched. Version history is saved for every edit.
                </span>
              ) : (
                <span>
                  <strong className="font-semibold">Editing Original Conversation:</strong> Changes save directly to this record. Previous versions are preserved automatically before edits.
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {isCopiedRecord && conversation?.cloned_from_id && (
                <button
                  type="button"
                  onClick={() => onOpenConversation(conversation.cloned_from_id!)}
                  className="px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap"
                >
                  View Original
                </button>
              )}
              {isOriginalRecord && (
                <button
                  type="button"
                  onClick={() => openEditStrategyModal(null)}
                  className="px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap"
                >
                  Create Copy Instead
                </button>
              )}
              <button
                type="button"
                onClick={() => setEditingTitle(title)}
                className="px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap"
              >
                Rename Title
              </button>
            </div>
          </div>
        )}

        {/* In-conversation Search Bar */}
        {searchOpen && (
          <div className="shrink-0 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/60 px-4 py-2 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 flex-1 max-w-md">
              <Search className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
              <input
                autoFocus
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleCycleMatch(e.shiftKey ? -1 : 1);
                }}
                placeholder="Search within this conversation..."
                className="w-full text-xs bg-white dark:bg-zinc-900 border border-zinc-300 dark:border-zinc-700 rounded px-2.5 py-1.5 outline-none focus:border-blue-500"
              />
            </div>
            <div className="flex items-center gap-2 text-xs tabular-nums">
              <span className="text-zinc-500">
                {matchingMessageIndices.length === 0
                  ? searchTerm
                    ? '0 matches'
                    : ''
                  : `${currentMatchIdx + 1} of ${matchingMessageIndices.length}`}
              </span>
              <button
                type="button"
                disabled={matchingMessageIndices.length === 0}
                onClick={() => handleCycleMatch(-1)}
                className="p-1 rounded border border-zinc-300 dark:border-zinc-700 disabled:opacity-40"
              >
                <ChevronUp className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={matchingMessageIndices.length === 0}
                onClick={() => handleCycleMatch(1)}
                className="p-1 rounded border border-zinc-300 dark:border-zinc-700 disabled:opacity-40"
              >
                <ChevronDown className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setSearchOpen(false);
                  setSearchTerm('');
                }}
                className="p-1 rounded hover:bg-zinc-200 dark:hover:bg-zinc-800"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Multi-message selection bar */}
        {selectionMode && (
          <div className="shrink-0 border-b border-zinc-200 dark:border-zinc-800 bg-blue-50/80 dark:bg-blue-950/30 px-4 py-2 flex items-center justify-between text-xs">
            <span className="font-medium tabular-nums">{selectedMsgIds.size} message(s) selected</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setSelectedMsgIds(new Set(filteredMessages.map((m) => m.id)))}
                className="px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
              >
                Select All ({filteredMessages.length})
              </button>
              <button
                type="button"
                disabled={selectedMsgIds.size === 0}
                onClick={handleCopySelectedMessages}
                className="px-2.5 py-1 rounded bg-blue-600 text-white disabled:opacity-40"
              >
                {copiedId === '__SELECTED__' ? 'Copied Selection' : 'Copy Selected'}
              </button>
            </div>
          </div>
        )}

        {/* Quick Merge Parts Navigation Strip */}
        {mode === 'merge' && sourceSections.length > 0 && (
          <div className="shrink-0 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/30 px-4 py-2 flex items-center gap-2 overflow-x-auto">
            <span className="text-[11px] font-medium text-zinc-500 shrink-0">Parts:</span>
            {sourceSections.map((sec, idx) => (
              <button
                key={sec.conversation_id}
                type="button"
                onClick={() => jumpToMessageIndex(sectionFilteredIndexMap.get(sec.conversation_id) ?? 0)}
                className="px-2.5 py-1 text-xs rounded border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:border-blue-500 whitespace-nowrap shrink-0 tabular-nums"
              >
                {idx + 1}. {sec.title} ({sec.message_count})
              </button>
            ))}
          </div>
        )}

        {/* Messages Scroll Area */}
        <div
          className={`flex-1 overflow-y-auto bg-[#F8F8F7] dark:bg-[#0B0E14] px-4 sm:px-8 ${
            displayMode === 'compact' ? 'py-3' : 'py-6'
          }`}
        >
          <div
            className={`w-full ${containerWidthClass} mx-auto ${
              displayMode === 'compact' ? 'space-y-1.5' : displayMode === 'chat' ? 'space-y-4' : 'space-y-5'
            }`}
          >
            {/* Sub-bar: Window Range, Special Role Toggles, Display Mode Status, Typography & Width Controls */}
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-500 dark:text-zinc-400 pb-2 border-b border-zinc-200 dark:border-zinc-800">
              <div className="flex flex-wrap items-center gap-2 tabular-nums">
                <span>
                  Showing {filteredMessages.length === 0 ? 0 : windowStart + 1}–
                  {Math.min(windowEnd, filteredMessages.length)} of {filteredMessages.length}
                </span>
                {roleCounts.system > 0 && (
                  <>
                    <span>·</span>
                    <button
                      type="button"
                      onClick={() => {
                        const next = !showSystemMessages;
                        setSessionRevealRoles((p) => ({ ...p, system: next }));
                        void onUpdateSettings({ show_system_messages: next ? '1' : '0' });
                      }}
                      className="text-zinc-600 dark:text-zinc-300 hover:text-blue-600 dark:hover:text-blue-400 underline-offset-2 hover:underline"
                    >
                      {showSystemMessages
                        ? `Hide ${roleCounts.system} system`
                        : `${roleCounts.system} system hidden (Show)`}
                    </button>
                  </>
                )}
                {roleCounts.developer > 0 && (
                  <>
                    <span>·</span>
                    <button
                      type="button"
                      onClick={() => {
                        const next = !showDeveloperMessages;
                        setSessionRevealRoles((p) => ({ ...p, developer: next }));
                        void onUpdateSettings({ show_developer_messages: next ? '1' : '0' });
                      }}
                      className="text-zinc-600 dark:text-zinc-300 hover:text-blue-600 dark:hover:text-blue-400 underline-offset-2 hover:underline"
                    >
                      {showDeveloperMessages
                        ? `Hide ${roleCounts.developer} developer`
                        : `${roleCounts.developer} developer hidden (Show)`}
                    </button>
                  </>
                )}
                {hasDisplayOverride && (
                  <>
                    <span>·</span>
                    <button
                      type="button"
                      onClick={handleResetDisplayOverride}
                      className="text-blue-600 dark:text-blue-400 hover:underline"
                    >
                      Custom mode for this chat (Reset to {globalDefaultMode})
                    </button>
                  </>
                )}
              </div>

              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setSerifProse((v) => !v)}
                  className="hover:text-zinc-900 dark:hover:text-zinc-100 whitespace-nowrap"
                >
                  Font: {serifProse ? 'Source Serif' : 'Plus Jakarta Sans'}
                </button>
                <button
                  type="button"
                  onClick={() => setWideReader((v) => !v)}
                  className="hover:text-zinc-900 dark:hover:text-zinc-100 whitespace-nowrap"
                >
                  Width: {wideReader ? 'Wide' : 'Focused'}
                </button>
                {filteredMessages.length > CHUNK_SIZE && windowEnd - windowStart < filteredMessages.length && (
                  <button
                    type="button"
                    onClick={() => {
                      setWindowStart(0);
                      setWindowEnd(filteredMessages.length);
                    }}
                    className="text-blue-600 dark:text-blue-400 font-medium whitespace-nowrap"
                  >
                    Load All ({filteredMessages.length})
                  </button>
                )}
              </div>
            </div>

            {roleCounts.unknown > 0 && (
              <div className="flex items-start gap-2.5 p-3 rounded-md border border-amber-300 dark:border-amber-800/80 bg-amber-50/75 dark:bg-amber-950/25 text-xs text-amber-900 dark:text-amber-200">
                <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <span>
                  {roleCounts.unknown} message{roleCounts.unknown === 1 ? ' has' : 's have'} an unidentified or unrecognized sender role in the source file and {roleCounts.unknown === 1 ? 'is' : 'are'} displayed as <strong>Unknown Role</strong> rather than assumed to be User or Assistant.
                </span>
              </div>
            )}

            {windowStart > 0 && (
              <div className="flex justify-center py-1">
                <button
                  type="button"
                  onClick={() => setWindowStart((s) => Math.max(0, s - CHUNK_SIZE))}
                  className="px-4 py-2 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-[#12161F] hover:bg-zinc-50 dark:hover:bg-zinc-800"
                >
                  Load {Math.min(CHUNK_SIZE, windowStart)} Earlier Messages
                </button>
              </div>
            )}

            {visibleMessages.length === 0 ? (
              <div className="p-8 text-center text-sm text-zinc-500 border border-zinc-200 dark:border-zinc-800 rounded-lg bg-white dark:bg-[#12161F]">
                {messages.length > 0
                  ? 'All messages in this conversation are currently hidden by System/Developer visibility settings.'
                  : 'No messages in this conversation.'}
              </div>
            ) : (
              visibleMessages.map((msg, localIdx) => {
                const absIdx = windowStart + localIdx;
                const sectionBanner = sectionStartMsgMap.get(msg.id);
                const isSearchHit =
                  searchTerm.trim() !== '' &&
                  msg.content.toLowerCase().includes(searchTerm.trim().toLowerCase());
                const msgNotes = notes.filter((n) => n.message_id === msg.id);

                return (
                  <React.Fragment key={msg.id}>
                    {sectionBanner && (
                      <div className="py-2.5 px-4 rounded-md border border-zinc-200 dark:border-zinc-800 bg-zinc-100/80 dark:bg-zinc-900/70 flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div>
                          <span className="font-semibold text-zinc-800 dark:text-zinc-200">
                            Part {sectionBanner.position + 1}: {sectionBanner.title}
                          </span>
                          <span className="text-zinc-500 ml-2 font-mono text-[11px]">
                            Source ID: {sectionBanner.external_id || sectionBanner.conversation_id.slice(0, 8)}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => onOpenConversation(sectionBanner.conversation_id)}
                          className="text-blue-600 dark:text-blue-400 hover:underline"
                        >
                          Open Original Conversation
                        </button>
                      </div>
                    )}

                    <ReaderMessageItem
                      msg={msg}
                      absIdx={absIdx}
                      displayMode={displayMode}
                      serifProse={serifProse}
                      canManageMessages={mode === 'conversation'}
                      showEditControls={editModeActive || (conversation?.is_external === 0)}
                      selectionMode={selectionMode}
                      isChecked={selectedMsgIds.has(msg.id)}
                      isActiveSearchMatch={msg.id === activeMatchMsgId}
                      isSearchHit={isSearchHit}
                      copiedId={copiedId}
                      msgNotes={msgNotes}
                      editingMsg={editingMsg?.id === msg.id ? editingMsg : null}
                      toolGroupInfo={toolGroupMap.get(msg.id)}
                      onRegisterRef={handleRegisterRef}
                      onToggleSelect={handleToggleSelect}
                      onStartAddNote={handleStartAddNote}
                      onCopyMessage={handleCopyMessage}
                      onStartEdit={handleStartEditMessage}
                      onChangeEditing={setEditingMsg}
                      onSaveEdit={handleSaveMessageEdit}
                      onOpenVersions={handleOpenVersions}
                      onRequestDelete={handleRequestDeleteMessage}
                      onPreviewImage={setLightboxImage}
                    />
                  </React.Fragment>
                );
              })
            )}

            {windowEnd < filteredMessages.length && (
              <div className="flex justify-center gap-3 py-1">
                <button
                  type="button"
                  onClick={() => setWindowEnd((e) => Math.min(filteredMessages.length, e + CHUNK_SIZE))}
                  className="px-4 py-2 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-[#12161F] hover:bg-zinc-50 dark:hover:bg-zinc-800"
                >
                  Load Next {Math.min(CHUNK_SIZE, filteredMessages.length - windowEnd)} Messages
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setWindowStart(0);
                    setWindowEnd(filteredMessages.length);
                  }}
                  className="px-4 py-2 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-[#12161F] hover:bg-zinc-50 dark:hover:bg-zinc-800"
                >
                  Show All ({filteredMessages.length})
                </button>
              </div>
            )}

            {/* Add Message Box (visible when Edit Mode is active or on editable copies/internal chats) */}
            {mode === 'conversation' && (editModeActive || conversation!.is_external === 0) && (
              <form
                onSubmit={handleAddMessage}
                className="p-4 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] space-y-2.5"
              >
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium">
                    {isCopiedRecord ? 'Append Message to Editable Copy' : 'Append Message to Conversation'}
                  </span>
                  <select
                    value={newMessageDraft.role}
                    onChange={(e) =>
                      setNewMessageDraft({
                        ...newMessageDraft,
                        role: e.target.value as 'user' | 'assistant' | 'system' | 'developer' | 'tool',
                      })
                    }
                    className="px-2 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                  >
                    <option value="user">User</option>
                    <option value="assistant">Assistant</option>
                    <option value="system">System</option>
                    <option value="developer">Developer</option>
                    <option value="tool">Tool</option>
                  </select>
                </div>
                <textarea
                  rows={3}
                  value={newMessageDraft.content}
                  onChange={(e) =>
                    setNewMessageDraft({ ...newMessageDraft, content: e.target.value })
                  }
                  placeholder="Write a new message turn (Markdown supported)..."
                  className="w-full p-2.5 text-sm rounded border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 outline-none focus:border-blue-500"
                />
                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={!newMessageDraft.content.trim()}
                    className="px-3.5 py-1.5 text-xs font-medium rounded bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40"
                  >
                    Append Message
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      </div>

      {/* Right Secondary Details & Annotations Sidebar */}
      {showInspector && (
        <aside className="w-[300px] shrink-0 border-l border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] overflow-y-auto p-4 space-y-5 text-xs">
          {mode === 'conversation' && conversation ? (
            <>
              {/* Quick Status Actions */}
              <div className="space-y-2">
                <h3 className="font-semibold text-zinc-900 dark:text-zinc-100">Record Actions</h3>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={async () => {
                      await api.updateConversation(conversation.id, {
                        is_favorite: !conversation.is_favorite,
                      });
                      await loadData();
                      await onRefreshArchive();
                    }}
                    className="flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                  >
                    <Star
                      className={`w-3.5 h-3.5 ${
                        conversation.is_favorite ? 'fill-amber-500 text-amber-500' : ''
                      }`}
                    />
                    <span>{conversation.is_favorite ? 'Favorited' : 'Favorite'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={async () => {
                      await api.updateConversation(conversation.id, {
                        is_archived: !conversation.is_archived,
                      });
                      await loadData();
                      await onRefreshArchive();
                    }}
                    className="flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                  >
                    <Archive className="w-3.5 h-3.5" />
                    <span>{conversation.is_archived ? 'Unarchive' : 'Archive'}</span>
                  </button>

                  {conversation.is_trashed ? (
                    <button
                      type="button"
                      onClick={async () => {
                        await api.updateConversation(conversation.id, { is_trashed: false });
                        await loadData();
                        await onRefreshArchive();
                      }}
                      className="col-span-2 flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded border border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/30"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>Restore from Trash</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={async () => {
                        await api.updateConversation(conversation.id, { is_trashed: true });
                        await onRefreshArchive();
                        onBack();
                      }}
                      className="col-span-2 flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded border border-zinc-200 dark:border-zinc-700 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Move to Trash</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Organization */}
              <div className="space-y-2.5 pt-3 border-t border-zinc-200 dark:border-zinc-800">
                <h3 className="font-semibold text-zinc-900 dark:text-zinc-100">Organization</h3>
                <div>
                  <label className="block text-[11px] text-zinc-500 mb-1">Project</label>
                  <select
                    value={conversation.project_id || ''}
                    onChange={async (e) => {
                      await api.updateConversation(conversation.id, {
                        project_id: e.target.value || null,
                      });
                      await loadData();
                      await onRefreshArchive();
                    }}
                    className="w-full px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                  >
                    <option value="">No Project</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] text-zinc-500 mb-1">Folder</label>
                  <select
                    value={conversation.folder_id || ''}
                    onChange={async (e) => {
                      await api.updateConversation(conversation.id, {
                        folder_id: e.target.value || null,
                      });
                      await loadData();
                      await onRefreshArchive();
                    }}
                    className="w-full px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                  >
                    <option value="">No Folder</option>
                    {folders.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] text-zinc-500 mb-1">Tags</label>
                  <div className="flex flex-wrap gap-1.5 mb-2">
                    {conversation.tags.length === 0 ? (
                      <span className="text-zinc-400">No tags</span>
                    ) : (
                      conversation.tags.map((t) => (
                        <span
                          key={t.id}
                          className="inline-flex items-center gap-1 text-zinc-700 dark:text-zinc-300"
                        >
                          <span>#{t.name}</span>
                          <button
                            type="button"
                            onClick={() => handleRemoveTag(t.id)}
                            className="text-zinc-400 hover:text-red-500"
                            title="Remove tag"
                          >
                            ×
                          </button>
                        </span>
                      ))
                    )}
                  </div>
                  <form onSubmit={handleAddTag} className="flex items-center gap-1">
                    <input
                      value={newTagName}
                      onChange={(e) => setNewTagName(e.target.value)}
                      placeholder="Add tag..."
                      className="flex-1 min-w-0 px-2 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                    />
                    <button
                      type="submit"
                      className="px-2 py-1 rounded bg-zinc-200 dark:bg-zinc-800 hover:bg-zinc-300 dark:hover:bg-zinc-700"
                    >
                      <Plus className="w-3.5 h-3.5" />
                    </button>
                  </form>
                </div>
              </div>

              {/* Editable Copies / Merges Links */}
              {(conversation.cloned_from_id ||
                editableCopies.length > 0 ||
                includedInMerges.length > 0 ||
                trueMergeInfo) && (
                <div className="space-y-2 pt-3 border-t border-zinc-200 dark:border-zinc-800">
                  <h3 className="font-semibold text-zinc-900 dark:text-zinc-100">Related Records</h3>
                  {trueMergeInfo && (
                    <div className="p-2.5 rounded-md border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/50 dark:bg-emerald-950/20 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-emerald-800 dark:text-emerald-300">
                          True Merge ({trueMergeInfo.sources.length} sources)
                        </span>
                        {trueMergeInfo.true_merge.duplicate_skipped_count > 0 && (
                          <span className="text-[10px] text-zinc-500 tabular-nums">
                            {trueMergeInfo.true_merge.duplicate_skipped_count} dup skipped
                          </span>
                        )}
                      </div>
                      <ul className="space-y-1 text-[11px] text-zinc-700 dark:text-zinc-300">
                        {trueMergeInfo.sources.map((src) => (
                          <li key={src.id} className="flex items-center justify-between gap-2">
                            <span className="truncate font-medium">
                              {src.position + 1}. {src.source_title}
                            </span>
                            <span className="text-zinc-500 tabular-nums shrink-0">
                              {src.original_message_count} msgs
                            </span>
                          </li>
                        ))}
                      </ul>
                      <button
                        type="button"
                        onClick={() => {
                          setUnmergeError(null);
                          setConfirmUnmergeOpen(true);
                        }}
                        className="w-full flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded border border-emerald-300 dark:border-emerald-800 bg-white dark:bg-zinc-900 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 font-medium"
                      >
                        <Unlink className="w-3.5 h-3.5" />
                        <span>Unmerge / Recover Originals</span>
                      </button>
                    </div>
                  )}
                  {conversation.cloned_from_id && (
                    <button
                      type="button"
                      onClick={() => onOpenConversation(conversation.cloned_from_id!)}
                      className="block text-left text-blue-600 dark:text-blue-400 hover:underline"
                    >
                      Original: {conversation.cloned_from_title || 'View Original Conversation'}
                    </button>
                  )}
                  {editableCopies.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => onOpenConversation(c.id)}
                      className="block text-left text-blue-600 dark:text-blue-400 hover:underline"
                    >
                      Editable Copy: {c.title}
                    </button>
                  ))}
                  {includedInMerges.map((m) => (
                    <div key={m.id} className="text-zinc-600 dark:text-zinc-300">
                      Included in merge: {m.title}
                    </div>
                  ))}
                </div>
              )}

              {/* Source Identifiers & Raw Data */}
              <div className="space-y-1.5 pt-3 border-t border-zinc-200 dark:border-zinc-800">
                <h3 className="font-semibold text-zinc-900 dark:text-zinc-100">Source Provenance</h3>
                <div className="text-[11px] text-zinc-500 space-y-1 font-mono break-all">
                  <div>Archive ID: {conversation.id}</div>
                  {conversation.external_id && <div>External ID: {conversation.external_id}</div>}
                  <div>Created: {formatDate(conversation.created_at, true)}</div>
                  <div>Updated: {formatDate(conversation.updated_at, true)}</div>
                  <div>Imported: {formatDate(conversation.imported_at, true)}</div>
                </div>
                {conversation.has_raw_json ? (
                  <button
                    type="button"
                    onClick={handleInspectRaw}
                    className="mt-1 inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 hover:underline"
                  >
                    <Code2 className="w-3.5 h-3.5" />
                    <span>Inspect Preserved Raw JSON</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => setOrderingRepairOpen(true)}
                  className="mt-1.5 flex items-center gap-1.5 text-blue-600 dark:text-blue-400 hover:underline"
                >
                  <ArrowDownUp className="w-3.5 h-3.5" />
                  <span>Check / Repair Message Order</span>
                </button>
                <button
                  type="button"
                  onClick={() => void openConversationImageRelink()}
                  className="mt-1.5 flex items-center gap-1.5 text-blue-600 dark:text-blue-400 hover:underline"
                >
                  <ImageIcon className="w-3.5 h-3.5" />
                  <span>Restore / Relink Images</span>
                </button>
              </div>

              {/* Conversation Notes */}
              <div className="space-y-2 pt-3 border-t border-zinc-200 dark:border-zinc-800">
                <div className="flex items-center justify-between">
                  <h3 className="font-semibold text-zinc-900 dark:text-zinc-100">
                    Notes ({notes.length})
                  </h3>
                  <button
                    type="button"
                    onClick={() =>
                      setNewNoteDraft({ open: true, messageId: null, title: '', content: '' })
                    }
                    className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 hover:underline"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Add Note</span>
                  </button>
                </div>

                {notes.length === 0 ? (
                  <p className="text-zinc-400">No attached notes yet.</p>
                ) : (
                  <div className="space-y-2">
                    {notes.map((n) => (
                      <div
                        key={n.id}
                        className="p-2.5 rounded border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/40"
                      >
                        <div className="font-medium text-zinc-900 dark:text-zinc-100">{n.title}</div>
                        <div className="text-[11px] text-zinc-500 mt-0.5">
                          {n.note_type === 'user_note' ? 'User Note' : n.note_type} ·{' '}
                          {formatDate(n.updated_at)}
                        </div>
                        <p className="mt-1.5 text-zinc-700 dark:text-zinc-300 whitespace-pre-wrap">
                          {n.content}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          ) : (
            /* Merge Inspector */
            <div className="space-y-3">
              <h3 className="font-semibold text-zinc-900 dark:text-zinc-100">
                Merged Source Conversations ({sourceSections.length})
              </h3>
              <p className="text-zinc-500">
                This is a non-destructive virtual merge. All original conversations remain intact in your archive.
              </p>
              <div className="space-y-2">
                {sourceSections.map((s, idx) => (
                  <div
                    key={s.conversation_id}
                    className="p-2.5 rounded border border-zinc-200 dark:border-zinc-800 space-y-1"
                  >
                    <div className="font-medium">
                      {idx + 1}. {s.title}
                    </div>
                    <div className="text-[11px] text-zinc-500 tabular-nums">
                      {s.message_count} messages · {formatDate(s.created_at)}
                    </div>
                    <div className="flex items-center gap-3 pt-1">
                      <button
                        type="button"
                        onClick={() => jumpToMessageIndex(s.start_index)}
                        className="text-blue-600 dark:text-blue-400 hover:underline"
                      >
                        Jump to part
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenConversation(s.conversation_id)}
                        className="text-zinc-600 dark:text-zinc-300 hover:underline"
                      >
                        Open original
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </aside>
      )}

      {/* Editing Strategy Selection Modal */}
      {strategyModal.open && conversation && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-2xl rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] text-zinc-900 dark:text-zinc-100 shadow-xl overflow-hidden">
            <div className="flex items-center justify-between px-5 py-4 border-b border-zinc-200 dark:border-zinc-800">
              <div>
                <h3 className="text-base font-semibold">Choose Editing Strategy</h3>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                  Select whether to edit this conversation directly or create a separate editable duplicate.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setStrategyModal({ open: false, copyTitle: '', pendingAction: null })}
                className="p-1.5 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
              {/* Option A: Edit Original */}
              <div className="p-4 rounded-md border border-zinc-200 dark:border-zinc-800 flex flex-col justify-between space-y-4 bg-zinc-50/50 dark:bg-zinc-900/30">
                <div className="space-y-2">
                  <div className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">
                    Option A: Edit Original
                  </div>
                  <p className="text-zinc-600 dark:text-zinc-300 leading-relaxed">
                    <strong>Edit Original:</strong> Changes the existing conversation directly without creating a duplicate.
                  </p>
                  <ul className="space-y-1 text-zinc-500 dark:text-zinc-400 list-disc pl-4">
                    <li>Edit individual User & Assistant messages</li>
                    <li>Delete individual messages (with confirmation)</li>
                    <li>Preserves metadata, IDs, and message ordering</li>
                    <li>Saves previous versions before edits so you can review or restore</li>
                  </ul>
                </div>
                <button
                  type="button"
                  onClick={handleChooseEditOriginal}
                  className="w-full py-2 px-3 rounded-md bg-blue-600 text-white hover:bg-blue-700 font-medium"
                >
                  Edit Original Directly
                </button>
              </div>

              {/* Option B: Edit a Copy */}
              <form
                onSubmit={handleChooseEditCopy}
                className="p-4 rounded-md border border-zinc-200 dark:border-zinc-800 flex flex-col justify-between space-y-4 bg-zinc-50/50 dark:bg-zinc-900/30"
              >
                <div className="space-y-2">
                  <div className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">
                    Option B: Edit a Copy
                  </div>
                  <p className="text-zinc-600 dark:text-zinc-300 leading-relaxed">
                    <strong>Edit a Copy:</strong> Creates a separate editable duplicate while keeping the original unchanged.
                  </p>
                  <ul className="space-y-1 text-zinc-500 dark:text-zinc-400 list-disc pl-4">
                    <li>Original conversation stays completely untouched</li>
                    <li>Edit, rename, and delete freely in the copy</li>
                    <li>Maintains a tracked link back to the original</li>
                  </ul>
                  <div className="pt-1">
                    <label className="block text-[11px] font-medium text-zinc-600 dark:text-zinc-400 mb-1">
                      Copy Title
                    </label>
                    <input
                      value={strategyModal.copyTitle}
                      onChange={(e) =>
                        setStrategyModal((prev) => ({ ...prev, copyTitle: e.target.value }))
                      }
                      placeholder="Title for the copied conversation..."
                      className="w-full px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100"
                    />
                  </div>
                </div>
                <button
                  type="submit"
                  disabled={cloningCopy}
                  className="w-full py-2 px-3 rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 font-medium disabled:opacity-50"
                >
                  {cloningCopy ? 'Creating Copy...' : 'Create Copy & Edit'}
                </button>
              </form>
            </div>
          </div>
        </div>
      )}

      {/* Confirm Message Deletion Modal */}
      {deleteConfirmMsg && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] p-5 space-y-3 shadow-xl">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
              <div>
                <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                  Delete Message?
                </h3>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1 leading-relaxed">
                  Are you sure you want to permanently delete this{' '}
                  <strong>{deleteConfirmMsg.author_name || deleteConfirmMsg.role}</strong> message from{' '}
                  <strong>{title}</strong>? This action updates the database and search index and cannot be undone.
                </p>
              </div>
            </div>
            <div className="p-2.5 rounded border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/60 text-xs text-zinc-600 dark:text-zinc-300 max-h-28 overflow-y-auto whitespace-pre-wrap">
              {deleteConfirmMsg.content.slice(0, 320)}
              {deleteConfirmMsg.content.length > 320 ? '...' : ''}
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={deletingMsg}
                onClick={() => setDeleteConfirmMsg(null)}
                className="px-3 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deletingMsg}
                onClick={handleConfirmDeleteMessage}
                className="px-3.5 py-1.5 text-xs font-medium rounded bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
              >
                {deletingMsg ? 'Deleting...' : 'Delete Message'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Attach Note Modal */}
      {newNoteDraft.open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <form
            onSubmit={handleAddNote}
            className="w-full max-w-md rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] p-5 space-y-3 shadow-xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">
                {newNoteDraft.messageId ? 'Attach Note to Message' : 'Attach Note to Conversation'}
              </h3>
              <button
                type="button"
                onClick={() =>
                  setNewNoteDraft({ open: false, messageId: null, title: '', content: '' })
                }
                className="text-zinc-400 hover:text-zinc-600"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <input
              value={newNoteDraft.title}
              onChange={(e) => setNewNoteDraft({ ...newNoteDraft, title: e.target.value })}
              placeholder="Note title..."
              className="w-full px-3 py-1.5 text-sm rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
            />
            <textarea
              autoFocus
              rows={5}
              value={newNoteDraft.content}
              onChange={(e) => setNewNoteDraft({ ...newNoteDraft, content: e.target.value })}
              placeholder="Write your note or annotation (stored separately from original messages)..."
              className="w-full px-3 py-2 text-sm rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() =>
                  setNewNoteDraft({ open: false, messageId: null, title: '', content: '' })
                }
                className="px-3 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-3.5 py-1.5 text-xs font-medium rounded bg-blue-600 text-white hover:bg-blue-700"
              >
                Save Note
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Version History Modal */}
      {versionModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-2xl max-h-[85vh] flex flex-col rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] shadow-xl">
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-zinc-200 dark:border-zinc-800">
              <h3 className="text-sm font-semibold">Message Version History</h3>
              <button
                type="button"
                onClick={() => setVersionModal(null)}
                className="text-zinc-400 hover:text-zinc-600"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-5 space-y-3">
              {versionModal.versions.length === 0 ? (
                <p className="text-sm text-zinc-500">
                  No previous edits recorded for this message yet. When you edit this message, its original content is saved automatically before the change is applied.
                </p>
              ) : (
                versionModal.versions.map((ver) => (
                  <div
                    key={ver.id}
                    className="p-3.5 rounded-md border border-zinc-200 dark:border-zinc-800 space-y-2"
                  >
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold tabular-nums">
                        Version {ver.version_number} · {formatDate(ver.created_at, true)}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleRestoreVersion(versionModal.messageId, ver.id)}
                        className="px-2.5 py-1 rounded bg-blue-600 text-white hover:bg-blue-700"
                      >
                        Restore This Version
                      </button>
                    </div>
                    {ver.editor_note && (
                      <div className="text-xs text-zinc-500">Note: {ver.editor_note}</div>
                    )}
                    <pre className="p-2.5 rounded bg-zinc-100 dark:bg-zinc-900 text-xs whitespace-pre-wrap font-mono max-h-48 overflow-y-auto">
                      {ver.content}
                    </pre>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* Raw JSON Modal */}
      {rawJsonModal.open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-3xl max-h-[85vh] flex flex-col rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] shadow-xl">
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-zinc-200 dark:border-zinc-800">
              <div className="flex items-center gap-2">
                <FileText className="w-4 h-4 text-zinc-500" />
                <h3 className="text-sm font-semibold">Preserved Raw Import Data</h3>
              </div>
              <button
                type="button"
                onClick={() => setRawJsonModal({ open: false, data: null })}
                className="text-zinc-400 hover:text-zinc-600"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <pre className="flex-1 overflow-auto p-4 text-xs font-mono bg-zinc-950 text-zinc-100">
              {JSON.stringify(rawJsonModal.data, null, 2)}
            </pre>
          </div>
        </div>
      )}

      {/* Confirm True Merge Unmerge / Recover Modal */}
      {confirmUnmergeOpen && trueMergeInfo && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] p-5 space-y-3 shadow-xl">
            <div className="flex items-start gap-2.5">
              <Unlink className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
              <div>
                <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                  Unmerge &amp; Recover Original Conversations?
                </h3>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1 leading-relaxed">
                  Restores all {trueMergeInfo.sources.length} original conversations from saved snapshots with their exact messages, timestamps, tags, and IDs, and removes this unified record.
                </p>
              </div>
            </div>
            {unmergeError && (
              <div className="p-2.5 rounded border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-xs text-red-700 dark:text-red-300">
                {unmergeError}
              </div>
            )}
            <div className="p-2.5 rounded border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/60 text-xs space-y-1 max-h-40 overflow-y-auto">
              {trueMergeInfo.sources.map((src) => (
                <div key={src.id} className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium">
                    {src.position + 1}. {src.source_title}
                  </span>
                  <span className="text-zinc-500 tabular-nums shrink-0">
                    {src.original_message_count} msgs
                  </span>
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={unmerging}
                onClick={() => setConfirmUnmergeOpen(false)}
                className="px-3 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={unmerging}
                onClick={async () => {
                  setUnmerging(true);
                  setUnmergeError(null);
                  try {
                    await api.unmergeTrueMerge(trueMergeInfo.true_merge.id, true);
                    setConfirmUnmergeOpen(false);
                    await onRefreshArchive();
                    onBack();
                  } catch (err) {
                    setUnmergeError(
                      err instanceof Error ? err.message : 'Failed to recover original conversations.'
                    );
                    setUnmerging(false);
                  }
                }}
                className="px-3.5 py-1.5 text-xs font-medium rounded bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {unmerging ? 'Restoring...' : 'Confirm Unmerge & Restore'}
              </button>
            </div>
          </div>
        </div>
      )}

      {mode === 'conversation' && conversation && (
        <MessageOrderingRepairModal
          open={orderingRepairOpen}
          mode="single"
          conversationId={conversation.id}
          onClose={() => setOrderingRepairOpen(false)}
          onAppliedOrUndone={async () => {
            await loadData();
            await onRefreshArchive();
          }}
        />
      )}

      {/* Image Lightbox Modal */}
      {lightboxImage && (
        <div
          className="fixed inset-0 z-[60] flex flex-col bg-black/85 backdrop-blur-xs"
          onClick={() => setLightboxImage(null)}
        >
          <div
            className="flex items-center justify-between gap-4 px-5 py-3 bg-black/50 text-white border-b border-white/10"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="min-w-0">
              <div className="text-sm font-medium truncate">{lightboxImage.name}</div>
              <div className="text-[11px] text-zinc-300 tabular-nums">
                {lightboxImage.detectedFormat || lightboxImage.mimeType || 'Image'}
                {lightboxImage.width && lightboxImage.height
                  ? ` · ${lightboxImage.width}×${lightboxImage.height}`
                  : ''}
                {lightboxImage.size ? ` · ${formatBytes(lightboxImage.size)}` : ''}
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setLightboxActualSize((v) => !v)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-white/10 hover:bg-white/20 text-xs font-medium"
              >
                {lightboxActualSize ? (
                  <>
                    <ZoomOut className="w-3.5 h-3.5" />
                    <span>Fit Window</span>
                  </>
                ) : (
                  <>
                    <ZoomIn className="w-3.5 h-3.5" />
                    <span>Actual Size</span>
                  </>
                )}
              </button>
              <a
                href={lightboxImage.src}
                download={lightboxImage.name}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-white/10 hover:bg-white/20 text-xs font-medium"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Download</span>
              </a>
              <button
                type="button"
                onClick={() => setLightboxImage(null)}
                className="p-1.5 rounded hover:bg-white/20"
                aria-label="Close image preview"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
          <div className="flex-1 overflow-auto flex items-center justify-center p-6">
            <img
              src={lightboxImage.src}
              alt={lightboxImage.name}
              onClick={(e) => e.stopPropagation()}
              className={
                lightboxActualSize
                  ? 'max-w-none max-h-none rounded shadow-2xl bg-white/5'
                  : 'max-w-full max-h-full object-contain rounded shadow-2xl bg-white/5'
              }
            />
          </div>
        </div>
      )}

      {/* Per-Conversation Image Relink Modal */}
      {relinkModalOpen && conversation && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-lg rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] text-zinc-900 dark:text-zinc-100 shadow-xl overflow-hidden">
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-zinc-200 dark:border-zinc-800">
              <div className="flex items-center gap-2">
                <ImageIcon className="w-4 h-4 text-blue-600" />
                <h3 className="text-sm font-semibold">Restore / Relink Images</h3>
              </div>
              <button
                type="button"
                onClick={() => setRelinkModalOpen(false)}
                className="p-1 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4 text-xs">
              <p className="text-zinc-600 dark:text-zinc-400 leading-relaxed">
                Re-index existing attachment files or upload a ChatGPT export ZIP / image files (including <span className="font-mono">.dat</span> and extensionless assets) to restore inline images without altering your conversation ID, notes, or organization.
              </p>

              {relinkScan && (
                <div className="grid grid-cols-3 gap-2 text-center">
                  <div className="p-2.5 rounded border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/40">
                    <div className="text-base font-semibold tabular-nums">
                      {relinkScan.available_attachments}
                    </div>
                    <div className="text-[11px] text-zinc-500">Available</div>
                  </div>
                  <div className="p-2.5 rounded border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/40">
                    <div className="text-base font-semibold tabular-nums text-amber-600 dark:text-amber-400">
                      {relinkScan.missing_attachments}
                    </div>
                    <div className="text-[11px] text-zinc-500">Missing</div>
                  </div>
                  <div className="p-2.5 rounded border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/40">
                    <div className="text-base font-semibold tabular-nums text-blue-600 dark:text-blue-400">
                      {relinkScan.legacy_placeholder_messages}
                    </div>
                    <div className="text-[11px] text-zinc-500">Legacy Tokens</div>
                  </div>
                </div>
              )}

              {relinkError && (
                <div className="p-2.5 rounded border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-300">
                  {relinkError}
                </div>
              )}

              {relinkResult && (
                <div className="p-3 rounded border border-emerald-300 dark:border-emerald-800 bg-emerald-50/70 dark:bg-emerald-950/25 text-emerald-900 dark:text-emerald-200 space-y-1">
                  <div className="font-semibold">Relink Completed</div>
                  <div className="tabular-nums">
                    Restored {relinkResult.attachments_restored} image{relinkResult.attachments_restored === 1 ? '' : 's'} · Updated {relinkResult.messages_updated} message{relinkResult.messages_updated === 1 ? '' : 's'} · Still missing: {relinkResult.attachments_still_missing}
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  disabled={relinkBusy}
                  onClick={() => void runConversationImageRelink([])}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 font-medium disabled:opacity-50"
                >
                  {relinkBusy ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="w-3.5 h-3.5" />
                  )}
                  <span>Rescan Local Attachments</span>
                </button>
                <button
                  type="button"
                  disabled={relinkBusy}
                  onClick={() => relinkFileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded bg-blue-600 text-white hover:bg-blue-700 font-medium disabled:opacity-50"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>Upload ZIP or Image Files</span>
                </button>
                <input
                  ref={relinkFileInputRef}
                  type="file"
                  multiple
                  accept="image/*,.zip,.dat,.png,.jpg,.jpeg,.gif,.webp,.svg,.bmp,.avif,.heic,.heif,.tif,.tiff,.ico"
                  onChange={(e) => {
                    const list = e.target.files ? Array.from(e.target.files) : [];
                    e.target.value = '';
                    if (list.length > 0) {
                      void runConversationImageRelink(list);
                    }
                  }}
                  className="hidden"
                />
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
