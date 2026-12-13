import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Database,
  GitMerge,
  Layers,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatDate, formatSourceLabel } from '../lib/format';
import type { ConversationSummary, Folder, Project } from '../types/archive';

interface MergeConversationsModalProps {
  open: boolean;
  selectedIds: string[];
  knownConversations: ConversationSummary[];
  projects: Project[];
  folders: Folder[];
  onClose: () => void;
  onVirtualMerged: (mergeId: string) => Promise<void>;
  onTrueMerged: (mergedConversationId: string) => Promise<void>;
}

function suggestMergedTitle(titles: string[]): string {
  if (titles.length === 0) return 'Merged Conversation';
  const cleaned = titles.map((t) => t.trim()).filter(Boolean);
  if (cleaned.length === 0) return 'Merged Conversation';

  // Try extracting a shared meaningful prefix (e.g. "Florence 1", "Florence 2", "Florence 3" -> "Florence")
  const first = cleaned[0];
  let prefixLen = first.length;
  for (let i = 1; i < cleaned.length; i++) {
    const cur = cleaned[i];
    let j = 0;
    while (j < prefixLen && j < cur.length && first[j].toLowerCase() === cur[j].toLowerCase()) {
      j++;
    }
    prefixLen = j;
  }
  const commonPrefix = first
    .slice(0, prefixLen)
    .replace(/[\s\-_:–—(#\[]+$/g, '')
    .replace(/\b(part|pt|vol|chapter|ch)$/i, '')
    .trim();

  if (commonPrefix.length >= 3) {
    return commonPrefix;
  }
  return `${first} (Merged)`;
}

export const MergeConversationsModal: React.FC<MergeConversationsModalProps> = ({
  open,
  selectedIds,
  knownConversations,
  projects,
  folders,
  onClose,
  onVirtualMerged,
  onTrueMerged,
}) => {
  const [mergeMethod, setMergeMethod] = useState<'virtual' | 'true'>('virtual');
  const [orderedIds, setOrderedIds] = useState<string[]>([]);
  const [convMap, setConvMap] = useState<Record<string, ConversationSummary>>({});
  const [loadingDetails, setLoadingDetails] = useState(false);

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [projectId, setProjectId] = useState<string>('');
  const [folderId, setFolderId] = useState<string>('');
  const [trueMergeConfirmed, setTrueMergeConfirmed] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;

    // Always default safely to non-destructive Virtual Merge
    setMergeMethod('virtual');
    setTrueMergeConfirmed(false);
    setDescription('');
    setError(null);
    setSubmitting(false);

    const byId: Record<string, ConversationSummary> = {};
    for (const c of knownConversations) {
      byId[c.id] = c;
    }

    const initialList = selectedIds.filter((id) => Boolean(id));
    setOrderedIds(initialList);
    setConvMap(byId);

    const missing = initialList.filter((id) => !byId[id]);
    const hydrate = async () => {
      if (missing.length > 0) {
        setLoadingDetails(true);
        try {
          const fetched = await Promise.all(
            missing.map(async (id) => {
              try {
                const res = await api.getConversation(id);
                return res.conversation;
              } catch {
                return null;
              }
            })
          );
          for (const c of fetched) {
            if (c) byId[c.id] = c;
          }
          setConvMap({ ...byId });
        } finally {
          setLoadingDetails(false);
        }
      }

      const resolved = initialList
        .map((id) => byId[id])
        .filter((c): c is ConversationSummary => Boolean(c));

      // Sort initial review order chronologically by conversation created_at
      const chronoSorted = [...resolved].sort((a, b) => a.created_at - b.created_at);
      setOrderedIds(
        chronoSorted.length === initialList.length
          ? chronoSorted.map((c) => c.id)
          : initialList
      );

      setTitle(suggestMergedTitle(chronoSorted.map((c) => c.title)));

      const sharedProjects = Array.from(
        new Set(resolved.map((c) => c.project_id).filter((v): v is string => Boolean(v)))
      );
      setProjectId(sharedProjects.length === 1 ? sharedProjects[0] : '');

      const sharedFolders = Array.from(
        new Set(resolved.map((c) => c.folder_id).filter((v): v is string => Boolean(v)))
      );
      setFolderId(sharedFolders.length === 1 ? sharedFolders[0] : '');
    };

    hydrate();
  }, [open, selectedIds, knownConversations]);

  const orderedConversations = useMemo(
    () =>
      orderedIds
        .map((id) => convMap[id])
        .filter((c): c is ConversationSummary => Boolean(c)),
    [orderedIds, convMap]
  );

  const totalMessages = useMemo(
    () => orderedConversations.reduce((sum, c) => sum + Number(c.message_count || 0), 0),
    [orderedConversations]
  );

  if (!open) return null;

  const moveItem = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= orderedIds.length) return;
    const next = [...orderedIds];
    const [item] = next.splice(index, 1);
    next.splice(target, 0, item);
    setOrderedIds(next);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      setError('Please enter a final conversation title.');
      return;
    }
    if (orderedIds.length < 2) {
      setError('Select at least 2 conversations to merge.');
      return;
    }
    if (mergeMethod === 'true' && !trueMergeConfirmed) {
      setError('Please confirm that you want to perform a True Merge.');
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      if (mergeMethod === 'virtual') {
        const res = await api.createMerge({
          title: cleanTitle,
          description: description.trim() || undefined,
          conversation_ids: orderedIds,
          project_id: projectId || null,
          folder_id: folderId || null,
        });
        await onVirtualMerged(res.id);
      } else {
        const res = await api.createTrueMerge({
          title: cleanTitle,
          conversation_ids: orderedIds,
          project_id: projectId || null,
          folder_id: folderId || null,
          confirm: true,
        });
        await onTrueMerged(res.merged_conversation_id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Merge operation failed.');
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 overflow-y-auto">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-2xl rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] text-zinc-900 dark:text-zinc-100 shadow-2xl overflow-hidden my-auto"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-zinc-200 dark:border-zinc-800">
          <div className="flex items-center gap-2.5">
            <GitMerge className="w-5 h-5 text-blue-600 dark:text-blue-400" />
            <div>
              <h2 className="text-base font-semibold">
                Merge {orderedIds.length} Selected Conversations
              </h2>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Choose between a Virtual Merge (non-destructive view) or True Merge (unified database conversation).
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            aria-label="Close merge dialog"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-5 max-h-[75vh] overflow-y-auto">
          {error && (
            <div className="p-3 rounded-md border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-xs text-red-700 dark:text-red-300">
              {error}
            </div>
          )}

          {/* Method Selection */}
          <div className="space-y-2">
            <div className="text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
              1. Choose Merge Method
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {/* Virtual Merge Card */}
              <button
                type="button"
                onClick={() => {
                  setMergeMethod('virtual');
                  setTrueMergeConfirmed(false);
                }}
                className={`text-left p-3.5 rounded-lg border-2 transition-colors space-y-1.5 ${
                  mergeMethod === 'virtual'
                    ? 'border-blue-600 bg-blue-50/60 dark:bg-blue-950/25'
                    : 'border-zinc-200 dark:border-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-700'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-semibold text-sm">
                    <Layers className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                    <span>Virtual Merge</span>
                  </div>
                  <span className="text-[11px] font-medium text-blue-600 dark:text-blue-400">
                    Collection View
                  </span>
                </div>
                <p className="text-xs text-zinc-600 dark:text-zinc-300 leading-relaxed">
                  Displays selected conversations together in one continuous reader without modifying or hiding the original records.
                </p>
                <ul className="text-[11px] text-zinc-500 dark:text-zinc-400 space-y-0.5 pt-1">
                  <li>• Originals stay visible separately</li>
                  <li>• Custom section order</li>
                  <li>• Dissolve anytime in Merged Collections</li>
                </ul>
              </button>

              {/* True Merge Card */}
              <button
                type="button"
                onClick={() => setMergeMethod('true')}
                className={`text-left p-3.5 rounded-lg border-2 transition-colors space-y-1.5 ${
                  mergeMethod === 'true'
                    ? 'border-emerald-600 bg-emerald-50/60 dark:bg-emerald-950/25'
                    : 'border-zinc-200 dark:border-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-700'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-semibold text-sm">
                    <Database className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    <span>True Merge</span>
                  </div>
                  <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                    Unified Record
                  </span>
                </div>
                <p className="text-xs text-zinc-600 dark:text-zinc-300 leading-relaxed">
                  Physically combines all messages chronologically into ONE conversation in the database and hides the separate originals.
                </p>
                <ul className="text-[11px] text-zinc-500 dark:text-zinc-400 space-y-0.5 pt-1">
                  <li>• Chronological sort by message timestamp</li>
                  <li>• Deduplicates & keeps message IDs, attachments & origin</li>
                  <li>• Recovery snapshots saved to unmerge if needed</li>
                </ul>
              </button>
            </div>
          </div>

          {/* Title & Organization */}
          <div className="space-y-3">
            <div className="text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
              2. Final Conversation Title
            </div>
            <div>
              <input
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Enter final merged conversation title (e.g. Florence)..."
                className="w-full px-3 py-2 text-sm rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
              />
              {mergeMethod === 'virtual' && (
                <input
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Optional description for this virtual collection..."
                  className="mt-2 w-full px-3 py-1.5 text-xs rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                />
              )}
            </div>

            {mergeMethod === 'true' && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <div>
                  <label className="block text-[11px] font-medium text-zinc-600 dark:text-zinc-400 mb-1">
                    Project Assignment
                  </label>
                  <select
                    value={projectId}
                    onChange={(e) => setProjectId(e.target.value)}
                    className="w-full px-2.5 py-1.5 text-xs rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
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
                  <label className="block text-[11px] font-medium text-zinc-600 dark:text-zinc-400 mb-1">
                    Folder Assignment
                  </label>
                  <select
                    value={folderId}
                    onChange={(e) => setFolderId(e.target.value)}
                    className="w-full px-2.5 py-1.5 text-xs rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                  >
                    <option value="">No Folder</option>
                    {folders.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}
          </div>

          {/* Review Selected Conversations */}
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
                3. Review Selected Conversations ({orderedIds.length})
              </span>
              <span className="text-zinc-500 dark:text-zinc-400 tabular-nums">
                {totalMessages.toLocaleString()} total messages
              </span>
            </div>

            {loadingDetails ? (
              <div className="p-4 text-xs text-zinc-500 border border-zinc-200 dark:border-zinc-800 rounded-md">
                Loading selected conversation details...
              </div>
            ) : (
              <div className="border border-zinc-200 dark:border-zinc-800 rounded-md divide-y divide-zinc-200 dark:divide-zinc-800 max-h-52 overflow-y-auto">
                {orderedConversations.map((c, idx) => (
                  <div
                    key={c.id}
                    className="flex items-center justify-between gap-3 px-3 py-2 text-xs bg-zinc-50/50 dark:bg-zinc-900/30"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="font-medium truncate">
                        {idx + 1}. {c.title}
                      </div>
                      <div className="text-[11px] text-zinc-500 dark:text-zinc-400 tabular-nums">
                        {formatSourceLabel(c.source)} · {c.message_count} messages · Created{' '}
                        {formatDate(c.created_at)}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => moveItem(idx, -1)}
                        className="p-1 rounded border border-zinc-200 dark:border-zinc-700 disabled:opacity-30 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                        title="Move earlier"
                      >
                        <ArrowUp className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        disabled={idx === orderedConversations.length - 1}
                        onClick={() => moveItem(idx, 1)}
                        className="p-1 rounded border border-zinc-200 dark:border-zinc-700 disabled:opacity-30 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                        title="Move later"
                      >
                        <ArrowDown className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
              {mergeMethod === 'virtual'
                ? 'Virtual Merge uses the list order above to stitch conversations.'
                : 'True Merge sorts all active messages chronologically by message timestamp (using the order above only as a tie-breaker).'}
            </p>
          </div>

          {/* True Merge Explicit Confirmation */}
          {mergeMethod === 'true' && (
            <div className="p-3.5 rounded-lg border border-amber-300 dark:border-amber-800/70 bg-amber-50/70 dark:bg-amber-950/25 space-y-2.5 text-xs">
              <div className="flex items-start gap-2 text-amber-900 dark:text-amber-200 font-medium">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                <div>
                  Confirm True Merge into "{title.trim() || 'Untitled'}"
                </div>
              </div>
              <p className="text-zinc-700 dark:text-zinc-300 leading-relaxed">
                This will create one unified conversation record containing all {totalMessages.toLocaleString()} messages in chronological order, preserve attachments and original message IDs, and remove the {orderedIds.length} separate entries from your active list. Original metadata and snapshots remain safely backed up in Merge History so you can unmerge later.
              </p>
              <label className="flex items-start gap-2 cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={trueMergeConfirmed}
                  onChange={(e) => setTrueMergeConfirmed(e.target.checked)}
                  className="mt-0.5 rounded border-amber-500"
                />
                <span className="font-medium text-zinc-900 dark:text-zinc-100">
                  I confirm merging these {orderedIds.length} conversations into one database conversation.
                </span>
              </label>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-t border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/40">
          <div className="text-[11px] text-zinc-500 dark:text-zinc-400 flex items-center gap-1.5">
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span>
              {mergeMethod === 'virtual'
                ? 'Originals remain untouched and visible'
                : 'Transaction-safe · Snapshots saved for recovery'}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="px-3.5 py-1.5 text-xs rounded-md border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={
                submitting ||
                !title.trim() ||
                orderedIds.length < 2 ||
                (mergeMethod === 'true' && !trueMergeConfirmed)
              }
              className={`px-4 py-1.5 text-xs font-medium rounded-md text-white disabled:opacity-50 ${
                mergeMethod === 'true'
                  ? 'bg-emerald-600 hover:bg-emerald-700'
                  : 'bg-blue-600 hover:bg-blue-700'
              }`}
            >
              {submitting
                ? 'Merging...'
                : mergeMethod === 'true'
                ? 'Confirm True Merge'
                : 'Create Virtual Merge'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};
