import React, { useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  CheckCircle2,
  Database,
  Download,
  ExternalLink,
  GitMerge,
  Layers,
  Pencil,
  Plus,
  RotateCcw,
  Trash2,
  Unlink,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatDate, formatSourceLabel } from '../lib/format';
import type { ConversationSummary, TrueMergeRecord, VirtualMerge } from '../types/archive';

interface MergesViewProps {
  merges: VirtualMerge[];
  trueMerges: TrueMergeRecord[];
  allConversations: ConversationSummary[];
  initialSelectedMergeId?: string | null;
  onRefresh: () => Promise<void>;
  onOpenMergeReader: (mergeId: string) => void;
  onOpenConversation: (conversationId: string) => void;
  onOpenExport: (scope: 'merge' | 'conversation', id: string) => void;
  onStartMergeModal: (conversationIds: string[]) => void;
}

export const MergesView: React.FC<MergesViewProps> = ({
  merges,
  trueMerges,
  allConversations,
  initialSelectedMergeId,
  onRefresh,
  onOpenMergeReader,
  onOpenConversation,
  onOpenExport,
  onStartMergeModal,
}) => {
  const [activeTab, setActiveTab] = useState<'virtual' | 'true'>(
    initialSelectedMergeId ? 'virtual' : merges.length === 0 && trueMerges.length > 0 ? 'true' : 'virtual'
  );
  const [selectedMergeId, setSelectedMergeId] = useState<string | null>(
    initialSelectedMergeId || merges[0]?.id || null
  );
  const [selectedTrueMergeId, setSelectedTrueMergeId] = useState<string | null>(
    trueMerges[0]?.id || null
  );

  // Virtual Merge create & management state
  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [pickedIds, setPickedIds] = useState<string[]>([]);
  const [editingTitle, setEditingTitle] = useState<string | null>(null);
  const [addConvId, setAddConvId] = useState('');
  const [confirmDissolveId, setConfirmDissolveId] = useState<string | null>(null);

  // True Merge recovery & picker state
  const [confirmUnmergeId, setConfirmUnmergeId] = useState<string | null>(null);
  const [unmergingId, setUnmergingId] = useState<string | null>(null);
  const [unmergeError, setUnmergeError] = useState<string | null>(null);
  const [truePickerOpen, setTruePickerOpen] = useState(false);
  const [truePickerIds, setTruePickerIds] = useState<string[]>([]);

  const activeMerge = merges.find((m) => m.id === selectedMergeId) || merges[0] || null;
  const activeTrueMerge =
    trueMerges.find((tm) => tm.id === selectedTrueMergeId) || trueMerges[0] || null;

  const handleCreateMerge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim() || pickedIds.length < 2) return;
    const res = await api.createMerge({
      title: newTitle.trim(),
      description: newDesc.trim(),
      conversation_ids: pickedIds,
    });
    setCreateOpen(false);
    setNewTitle('');
    setNewDesc('');
    setPickedIds([]);
    await onRefresh();
    setSelectedMergeId(res.id);
  };

  const handleMoveItem = async (merge: VirtualMerge, index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= merge.items.length) return;
    const ordered = merge.items.map((i) => i.conversation_id);
    const [moved] = ordered.splice(index, 1);
    ordered.splice(target, 0, moved);
    await api.reorderMerge(merge.id, ordered);
    await onRefresh();
  };

  const handleDissolve = async (mergeId: string) => {
    await api.dissolveMerge(mergeId);
    setConfirmDissolveId(null);
    if (selectedMergeId === mergeId) setSelectedMergeId(null);
    await onRefresh();
  };

  const handleUnmergeTrueMerge = async (trueMergeId: string) => {
    setUnmergingId(trueMergeId);
    setUnmergeError(null);
    try {
      await api.unmergeTrueMerge(trueMergeId, true);
      setConfirmUnmergeId(null);
      await onRefresh();
    } catch (err) {
      setUnmergeError(
        err instanceof Error ? err.message : 'Failed to unmerge and restore conversations.'
      );
    } finally {
      setUnmergingId(null);
    }
  };

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden">
      <div className="shrink-0 border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] px-6 py-4 flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-base font-semibold">Merged Conversations</h1>
            <div
              role="tablist"
              aria-label="Merge Type"
              className="inline-flex items-center p-0.5 rounded-md border border-zinc-200 dark:border-zinc-700 bg-zinc-100/80 dark:bg-zinc-900 text-xs"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'virtual'}
                onClick={() => setActiveTab('virtual')}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded font-medium transition-colors whitespace-nowrap ${
                  activeTab === 'virtual'
                    ? 'bg-white dark:bg-[#1E2534] text-zinc-900 dark:text-zinc-100 shadow-xs'
                    : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100'
                }`}
              >
                <Layers className="w-3.5 h-3.5" />
                <span>Virtual Merges ({merges.length})</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'true'}
                onClick={() => setActiveTab('true')}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded font-medium transition-colors whitespace-nowrap ${
                  activeTab === 'true'
                    ? 'bg-white dark:bg-[#1E2534] text-zinc-900 dark:text-zinc-100 shadow-xs'
                    : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100'
                }`}
              >
                <Database className="w-3.5 h-3.5" />
                <span>True Merges &amp; Recovery ({trueMerges.length})</span>
              </button>
            </div>
          </div>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            {activeTab === 'virtual'
              ? 'Virtual Merge combines split chats into one continuous reading view without modifying or hiding originals.'
              : 'True Merge combines chats physically into one unified conversation while preserving recovery snapshots.'}
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {activeTab === 'virtual' ? (
            <button
              type="button"
              onClick={() => setCreateOpen(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New Virtual Merge</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                setTruePickerIds([]);
                setTruePickerOpen(true);
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md bg-emerald-600 text-white hover:bg-emerald-700 whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Combine Conversations</span>
            </button>
          )}
        </div>
      </div>

      {activeTab === 'virtual' ? (
        <div className="flex-1 flex overflow-hidden">
          {/* Left List of Virtual Merges */}
          <div className="w-80 shrink-0 border-r border-zinc-200 dark:border-zinc-800 bg-[#F9F9F8] dark:bg-[#0B0E14] overflow-y-auto p-3 space-y-1.5">
            {merges.length === 0 ? (
              <div className="p-6 text-center text-xs text-zinc-500 space-y-2">
                <GitMerge className="w-7 h-7 mx-auto text-zinc-400" />
                <p>No virtual merge collections yet.</p>
                <p>Select multiple conversations in your archive or click "New Virtual Merge".</p>
              </div>
            ) : (
              merges.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setSelectedMergeId(m.id)}
                  className={`w-full text-left p-3 rounded-md border transition-colors ${
                    activeMerge?.id === m.id
                      ? 'border-blue-600 bg-white dark:bg-[#12161F]'
                      : 'border-zinc-200 dark:border-zinc-800 bg-white/70 dark:bg-[#12161F]/60 hover:bg-white dark:hover:bg-[#12161F]'
                  }`}
                >
                  <div className="font-medium text-sm truncate">{m.title}</div>
                  <div className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-1 tabular-nums">
                    {m.items.length} parts · {m.total_messages ?? 0} messages · {formatDate(m.updated_at)}
                  </div>
                </button>
              ))
            )}
          </div>

          {/* Right Virtual Merge Details & Ordering */}
          <div className="flex-1 overflow-y-auto p-6 bg-white dark:bg-[#12161F]">
            {!activeMerge ? (
              <div className="h-full flex items-center justify-center text-sm text-zinc-500">
                Select or create a virtual merge collection to manage its sequence.
              </div>
            ) : (
              <div className="max-w-3xl space-y-6">
                <div className="flex flex-wrap items-start justify-between gap-4 pb-4 border-b border-zinc-200 dark:border-zinc-800">
                  <div className="space-y-1 flex-1 min-w-0">
                    {editingTitle !== null ? (
                      <form
                        onSubmit={async (e) => {
                          e.preventDefault();
                          if (editingTitle.trim()) {
                            await api.updateMerge(activeMerge.id, { title: editingTitle.trim() });
                            await onRefresh();
                          }
                          setEditingTitle(null);
                        }}
                      >
                        <input
                          autoFocus
                          value={editingTitle}
                          onChange={(e) => setEditingTitle(e.target.value)}
                          onBlur={() => setEditingTitle(null)}
                          className="px-2.5 py-1 text-base font-semibold rounded border border-blue-500 bg-white dark:bg-zinc-900 w-full max-w-md outline-none"
                        />
                      </form>
                    ) : (
                      <div className="flex items-center gap-2">
                        <h2 className="text-lg font-semibold truncate">{activeMerge.title}</h2>
                        <button
                          type="button"
                          onClick={() => setEditingTitle(activeMerge.title)}
                          className="p-1 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-400"
                          title="Rename merge"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )}
                    <p className="text-xs text-zinc-500 dark:text-zinc-400 tabular-nums">
                      {activeMerge.items.length} source conversations · {activeMerge.total_messages ?? 0} total messages · Originals are never altered
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => onOpenMergeReader(activeMerge.id)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700"
                    >
                      <BookOpen className="w-3.5 h-3.5" />
                      <span>Open Continuous Reader</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onOpenExport('merge', activeMerge.id)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Export</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDissolveId(activeMerge.id)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-red-300 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30"
                    >
                      <Unlink className="w-3.5 h-3.5" />
                      <span>Dissolve Merge</span>
                    </button>
                  </div>
                </div>

                {confirmDissolveId === activeMerge.id && (
                  <div className="p-4 rounded-md border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 flex flex-wrap items-center justify-between gap-3 text-xs">
                    <div>
                      <span className="font-semibold text-red-800 dark:text-red-300">
                        Dissolve "{activeMerge.title}"?
                      </span>
                      <span className="text-red-700 dark:text-red-400 ml-1">
                        Only the virtual merge container will be removed. All original conversations remain safely in your archive.
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setConfirmDissolveId(null)}
                        className="px-3 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDissolve(activeMerge.id)}
                        className="px-3 py-1 rounded bg-red-600 text-white hover:bg-red-700"
                      >
                        Confirm Dissolve
                      </button>
                    </div>
                  </div>
                )}

                {/* Ordered Sequence */}
                <div className="space-y-2">
                  <h3 className="text-xs font-semibold text-zinc-600 dark:text-zinc-400">
                    Source Conversation Sequence (Manual Order)
                  </h3>
                  <div className="border border-zinc-200 dark:border-zinc-800 rounded-md divide-y divide-zinc-200 dark:divide-zinc-800">
                    {activeMerge.items.map((item, idx) => (
                      <div
                        key={item.id}
                        className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-zinc-50 dark:hover:bg-zinc-900/40"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <span className="w-6 h-6 rounded bg-zinc-100 dark:bg-zinc-800 text-xs font-mono tabular-nums flex items-center justify-center shrink-0">
                            {idx + 1}
                          </span>
                          <div className="min-w-0">
                            <div className="text-sm font-medium truncate">
                              {item.conversation?.title || item.conversation_id}
                            </div>
                            <div className="text-[11px] text-zinc-500 tabular-nums">
                              {item.conversation?.message_count ?? 0} messages · Created{' '}
                              {formatDate(item.conversation?.created_at)}
                              {item.conversation?.external_id && (
                                <span className="font-mono ml-2">
                                  ID: {item.conversation.external_id.slice(0, 12)}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={() => handleMoveItem(activeMerge, idx, -1)}
                            className="p-1.5 rounded border border-zinc-200 dark:border-zinc-700 disabled:opacity-30 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                            title="Move Up"
                          >
                            <ArrowUp className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={idx === activeMerge.items.length - 1}
                            onClick={() => handleMoveItem(activeMerge, idx, 1)}
                            className="p-1.5 rounded border border-zinc-200 dark:border-zinc-700 disabled:opacity-30 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                            title="Move Down"
                          >
                            <ArrowDown className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              await api.removeMergeItem(activeMerge.id, item.conversation_id);
                              await onRefresh();
                            }}
                            className="p-1.5 rounded border border-zinc-200 dark:border-zinc-700 text-zinc-500 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30"
                            title="Remove from merge (keeps original conversation)"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Add another conversation to merge */}
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (!addConvId) return;
                      await api.addMergeItem(activeMerge.id, addConvId);
                      setAddConvId('');
                      await onRefresh();
                    }}
                    className="pt-2 flex items-center gap-2"
                  >
                    <select
                      value={addConvId}
                      onChange={(e) => setAddConvId(e.target.value)}
                      className="flex-1 px-3 py-2 text-xs rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                    >
                      <option value="">Add another conversation to this merge...</option>
                      {allConversations
                        .filter(
                          (c) =>
                            !c.is_trashed &&
                            !activeMerge.items.some((it) => it.conversation_id === c.id)
                        )
                        .map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.title} ({c.message_count} msgs · {formatDate(c.created_at)})
                          </option>
                        ))}
                    </select>
                    <button
                      type="submit"
                      disabled={!addConvId}
                      className="px-3.5 py-2 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                    >
                      Add Part
                    </button>
                  </form>
                </div>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="flex-1 flex overflow-hidden">
          {/* Left List of True Merges */}
          <div className="w-80 shrink-0 border-r border-zinc-200 dark:border-zinc-800 bg-[#F9F9F8] dark:bg-[#0B0E14] overflow-y-auto p-3 space-y-1.5">
            {trueMerges.length === 0 ? (
              <div className="p-6 text-center text-xs text-zinc-500 space-y-2">
                <Database className="w-7 h-7 mx-auto text-zinc-400" />
                <p>No True Merges recorded yet.</p>
                <p>
                  Select multiple conversations in your archive, click "Merge Selected", and choose True Merge to permanently unify them into one conversation.
                </p>
              </div>
            ) : (
              trueMerges.map((tm) => (
                <button
                  key={tm.id}
                  type="button"
                  onClick={() => {
                    setSelectedTrueMergeId(tm.id);
                    setConfirmUnmergeId(null);
                    setUnmergeError(null);
                  }}
                  className={`w-full text-left p-3 rounded-md border transition-colors ${
                    activeTrueMerge?.id === tm.id
                      ? 'border-emerald-600 bg-white dark:bg-[#12161F]'
                      : 'border-zinc-200 dark:border-zinc-800 bg-white/70 dark:bg-[#12161F]/60 hover:bg-white dark:hover:bg-[#12161F]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-sm truncate">{tm.title}</span>
                    <span
                      className={`text-[10px] px-1.5 py-0.5 rounded border shrink-0 ${
                        tm.status === 'active'
                          ? 'border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 bg-emerald-50/70 dark:bg-emerald-950/30'
                          : 'border-zinc-300 dark:border-zinc-700 text-zinc-500'
                      }`}
                    >
                      {tm.status === 'active' ? 'Active' : 'Unmerged'}
                    </span>
                  </div>
                  <div className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-1 tabular-nums">
                    {tm.source_count} sources · {tm.total_messages} messages · {formatDate(tm.created_at)}
                  </div>
                </button>
              ))
            )}
          </div>

          {/* Right True Merge Details & Recovery */}
          <div className="flex-1 overflow-y-auto p-6 bg-white dark:bg-[#12161F]">
            {!activeTrueMerge ? (
              <div className="h-full flex items-center justify-center text-sm text-zinc-500">
                Select a True Merge entry to inspect its original conversation snapshots or restore originals.
              </div>
            ) : (
              <div className="max-w-3xl space-y-6">
                <div className="flex flex-wrap items-start justify-between gap-4 pb-4 border-b border-zinc-200 dark:border-zinc-800">
                  <div className="space-y-1 flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-lg font-semibold truncate">{activeTrueMerge.title}</h2>
                      <span
                        className={`text-[11px] px-2 py-0.5 rounded border font-medium ${
                          activeTrueMerge.status === 'active'
                            ? 'border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 bg-emerald-50/70 dark:bg-emerald-950/30'
                            : 'border-zinc-300 dark:border-zinc-700 text-zinc-500'
                        }`}
                      >
                        {activeTrueMerge.status === 'active'
                          ? 'Active Unified Conversation'
                          : `Unmerged on ${formatDate(activeTrueMerge.unmerged_at)}`}
                      </span>
                    </div>
                    <p className="text-xs text-zinc-500 dark:text-zinc-400 tabular-nums">
                      {activeTrueMerge.source_count} original conversations combined · {activeTrueMerge.total_messages} messages kept
                      {activeTrueMerge.duplicate_skipped_count > 0
                        ? ` · ${activeTrueMerge.duplicate_skipped_count} duplicate messages skipped`
                        : ''}
                      {' · '}Merged {formatDate(activeTrueMerge.created_at, true)}
                    </p>
                  </div>

                  {activeTrueMerge.status === 'active' && (
                    <div className="flex items-center gap-2 shrink-0 flex-wrap">
                      <button
                        type="button"
                        onClick={() => onOpenConversation(activeTrueMerge.merged_conversation_id)}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md bg-emerald-600 text-white hover:bg-emerald-700"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        <span>Open Unified Chat</span>
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          onOpenExport('conversation', activeTrueMerge.merged_conversation_id)
                        }
                        className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>Export</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setUnmergeError(null);
                          setConfirmUnmergeId(activeTrueMerge.id);
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-amber-300 dark:border-amber-800 text-amber-700 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/30"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Unmerge / Recover Originals</span>
                      </button>
                    </div>
                  )}
                </div>

                {confirmUnmergeId === activeTrueMerge.id && activeTrueMerge.status === 'active' && (
                  <div className="p-4 rounded-md border border-amber-300 dark:border-amber-800 bg-amber-50/75 dark:bg-amber-950/30 space-y-3 text-xs">
                    <div>
                      <span className="font-semibold text-amber-900 dark:text-amber-200">
                        Recover all {activeTrueMerge.source_count} original conversations from "{activeTrueMerge.title}"?
                      </span>
                      <p className="text-amber-800 dark:text-amber-300 mt-1 leading-relaxed">
                        Restores every original conversation with its exact original message IDs, contents, timestamps, tags, and deduplicated overlaps, and removes the unified merged conversation.
                      </p>
                    </div>
                    {unmergeError && (
                      <div className="p-2.5 rounded border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-300">
                        {unmergeError}
                      </div>
                    )}
                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        disabled={unmergingId === activeTrueMerge.id}
                        onClick={() => setConfirmUnmergeId(null)}
                        className="px-3 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={unmergingId === activeTrueMerge.id}
                        onClick={() => void handleUnmergeTrueMerge(activeTrueMerge.id)}
                        className="px-3.5 py-1.5 rounded bg-emerald-600 text-white font-medium hover:bg-emerald-700 disabled:opacity-50"
                      >
                        {unmergingId === activeTrueMerge.id
                          ? 'Restoring...'
                          : 'Confirm Unmerge & Restore'}
                      </button>
                    </div>
                  </div>
                )}

                <div className="space-y-2">
                  <h3 className="text-xs font-semibold text-zinc-600 dark:text-zinc-400">
                    Original Source Conversations &amp; Recovery Snapshots
                  </h3>
                  <div className="border border-zinc-200 dark:border-zinc-800 rounded-md divide-y divide-zinc-200 dark:divide-zinc-800">
                    {activeTrueMerge.sources.map((src) => (
                      <div
                        key={src.id}
                        className="flex items-center justify-between gap-3 px-4 py-3"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <span className="w-6 h-6 rounded bg-zinc-100 dark:bg-zinc-800 text-xs font-mono tabular-nums flex items-center justify-center shrink-0">
                            {src.position + 1}
                          </span>
                          <div className="min-w-0">
                            <div className="text-sm font-medium truncate">
                              {src.source_title}
                            </div>
                            <div className="text-[11px] text-zinc-500 tabular-nums">
                              {formatSourceLabel(src.source_platform)} · {src.original_message_count} messages
                              <span className="font-mono ml-2">
                                ID: {src.source_conversation_id.slice(0, 12)}
                              </span>
                            </div>
                          </div>
                        </div>

                        {activeTrueMerge.status === 'unmerged' ? (
                          <button
                            type="button"
                            onClick={() => onOpenConversation(src.source_conversation_id)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800 shrink-0"
                          >
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                            <span>Open Restored</span>
                          </button>
                        ) : (
                          <span className="text-[11px] text-zinc-500 shrink-0">
                            Snapshot preserved
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Create Virtual Merge Modal */}
      {createOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <form
            onSubmit={handleCreateMerge}
            className="w-full max-w-xl max-h-[85vh] flex flex-col rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] shadow-xl"
          >
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-zinc-200 dark:border-zinc-800">
              <h3 className="text-sm font-semibold">Create Virtual Merge Collection</h3>
              <button type="button" onClick={() => setCreateOpen(false)} className="text-zinc-400">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-5 space-y-3">
              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
                  Collection Title
                </label>
                <input
                  required
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="e.g. Florence Complete Saga (Parts 1–5)"
                  className="w-full px-3 py-2 text-sm rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
                  Description (optional)
                </label>
                <input
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                  placeholder="Notes about this combined thread..."
                  className="w-full px-3 py-2 text-sm rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
                  Select Conversations in Order ({pickedIds.length} selected, min 2)
                </label>
                <div className="border border-zinc-200 dark:border-zinc-800 rounded max-h-64 overflow-y-auto divide-y divide-zinc-200 dark:divide-zinc-800">
                  {allConversations
                    .filter((c) => !c.is_trashed)
                    .map((c) => {
                      const orderIdx = pickedIds.indexOf(c.id);
                      const checked = orderIdx >= 0;
                      return (
                        <label
                          key={c.id}
                          className="flex items-center justify-between gap-3 px-3 py-2 text-xs cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-900/40"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => {
                                setPickedIds((prev) =>
                                  checked ? prev.filter((id) => id !== c.id) : [...prev, c.id]
                                );
                              }}
                            />
                            <span className="truncate font-medium">{c.title}</span>
                          </div>
                          <span className="text-zinc-400 tabular-nums shrink-0">
                            {checked ? `Part ${orderIdx + 1} · ` : ''}
                            {c.message_count} msgs
                          </span>
                        </label>
                      );
                    })}
                </div>
              </div>
            </div>
            <div className="flex justify-end gap-2 px-5 py-3.5 border-t border-zinc-200 dark:border-zinc-800">
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="px-3 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!newTitle.trim() || pickedIds.length < 2}
                className="px-4 py-1.5 text-xs font-medium rounded bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40"
              >
                Create Virtual Merge
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Select Conversations to Launch Merge Modal */}
      {truePickerOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-xl max-h-[85vh] flex flex-col rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] shadow-xl">
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-zinc-200 dark:border-zinc-800">
              <h3 className="text-sm font-semibold">Select Conversations to Merge</h3>
              <button
                type="button"
                onClick={() => setTruePickerOpen(false)}
                className="text-zinc-400"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-5 space-y-3">
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Pick 2 or more conversations, then choose between Virtual Merge or True Merge in the next step.
              </p>
              <div className="border border-zinc-200 dark:border-zinc-800 rounded max-h-72 overflow-y-auto divide-y divide-zinc-200 dark:divide-zinc-800">
                {allConversations
                  .filter((c) => !c.is_trashed)
                  .map((c) => {
                    const checked = truePickerIds.includes(c.id);
                    return (
                      <label
                        key={c.id}
                        className="flex items-center justify-between gap-3 px-3 py-2 text-xs cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-900/40"
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => {
                              setTruePickerIds((prev) =>
                                checked ? prev.filter((id) => id !== c.id) : [...prev, c.id]
                              );
                            }}
                          />
                          <span className="truncate font-medium">{c.title}</span>
                        </div>
                        <span className="text-zinc-400 tabular-nums shrink-0">
                          {c.message_count} msgs · {formatDate(c.created_at)}
                        </span>
                      </label>
                    );
                  })}
              </div>
            </div>
            <div className="flex justify-end gap-2 px-5 py-3.5 border-t border-zinc-200 dark:border-zinc-800">
              <button
                type="button"
                onClick={() => setTruePickerOpen(false)}
                className="px-3 py-1.5 text-xs rounded border border-zinc-300 dark:border-zinc-700"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={truePickerIds.length < 2}
                onClick={() => {
                  const ids = [...truePickerIds];
                  setTruePickerOpen(false);
                  setTruePickerIds([]);
                  onStartMergeModal(ids);
                }}
                className="px-4 py-1.5 text-xs font-medium rounded bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40"
              >
                Continue ({truePickerIds.length} Selected)
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
