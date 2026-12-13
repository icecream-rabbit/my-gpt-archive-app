import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownUp,
  Bot,
  CheckCircle2,
  Clock,
  GitBranch,
  Loader2,
  RotateCcw,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatDate } from '../lib/format';
import type {
  OrderingPreviewConfidence,
  OrderingPreviewResolutionSource,
  OrderingRepairPreviewResult,
  OrderingRepairSnapshotSummary,
  OrderingScanItem,
  OrderingTimestampStatus,
} from '../types/archive';

interface MessageOrderingRepairModalProps {
  open: boolean;
  mode: 'single' | 'batch';
  conversationId?: string;
  onClose: () => void;
  onAppliedOrUndone: () => Promise<void>;
}

function timestampBadgeLabel(status: OrderingTimestampStatus): {
  label: string;
  className: string;
} {
  switch (status) {
    case 'reliable':
      return {
        label: 'Reliable TS',
        className: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300',
      };
    case 'identical':
      return {
        label: 'Identical TS',
        className: 'bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300',
      };
    case 'conversation_fallback':
      return {
        label: 'Conv-Level TS',
        className: 'bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300',
      };
    default:
      return {
        label: 'Missing TS',
        className: 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400',
      };
  }
}

function resolutionBadgeLabel(source: OrderingPreviewResolutionSource): {
  label: string;
  className: string;
} {
  switch (source) {
    case 'timestamp':
      return {
        label: 'Timestamp',
        className: 'bg-blue-100 text-blue-800 dark:bg-blue-950/50 dark:text-blue-300',
      };
    case 'structure':
      return {
        label: 'Structure',
        className: 'bg-indigo-100 text-indigo-800 dark:bg-indigo-950/50 dark:text-indigo-300',
      };
    case 'ai_reconstructed':
      return {
        label: 'AI Assisted',
        className: 'bg-purple-100 text-purple-800 dark:bg-purple-950/50 dark:text-purple-300',
      };
    default:
      return {
        label: 'Uncertain',
        className: 'bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300',
      };
  }
}

function confidenceBadge(conf: OrderingPreviewConfidence): {
  label: string;
  className: string;
} {
  switch (conf) {
    case 'high':
      return { label: 'High', className: 'text-emerald-700 dark:text-emerald-400' };
    case 'medium':
      return { label: 'Medium', className: 'text-blue-700 dark:text-blue-400' };
    case 'low':
      return { label: 'Low', className: 'text-amber-700 dark:text-amber-400' };
    default:
      return { label: 'Uncertain', className: 'text-amber-700 dark:text-amber-400 font-semibold' };
  }
}

export const MessageOrderingRepairModal: React.FC<MessageOrderingRepairModalProps> = ({
  open,
  mode,
  conversationId,
  onClose,
  onAppliedOrUndone,
}) => {
  const [activeView, setActiveView] = useState<'single' | 'batch'>(mode);
  const [targetConvId, setTargetConvId] = useState<string | undefined>(conversationId);

  const [loading, setLoading] = useState(false);
  const [runningAi, setRunningAi] = useState(false);
  const [applying, setApplying] = useState(false);
  const [undoing, setUndoing] = useState(false);

  const [preview, setPreview] = useState<OrderingRepairPreviewResult | null>(null);
  const [scanResult, setScanResult] = useState<{
    total_scanned: number;
    needs_repair_count: number;
    ambiguous_conversations_count: number;
    items: OrderingScanItem[];
  } | null>(null);
  const [selectedBatchIds, setSelectedBatchIds] = useState<Set<string>>(new Set());
  const [snapshots, setSnapshots] = useState<OrderingRepairSnapshotSummary[]>([]);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  const cancelInFlight = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  }, []);

  const loadSinglePreview = useCallback(
    async (convId: string, allowAiFallback = false) => {
      cancelInFlight();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      if (allowAiFallback) setRunningAi(true);
      else setLoading(true);
      setErrorMessage(null);
      try {
        const res = await api.previewOrderingRepair(
          { conversation_id: convId, allow_ai_fallback: allowAiFallback },
          { signal: ctrl.signal }
        );
        setPreview(res);
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          setStatusMessage('Ordering analysis cancelled.');
        } else {
          setErrorMessage(
            err instanceof Error ? err.message : 'Failed to inspect conversation ordering.'
          );
        }
      } finally {
        if (abortRef.current === ctrl) abortRef.current = null;
        setLoading(false);
        setRunningAi(false);
      }
    },
    [cancelInFlight]
  );

  const loadBatchScan = useCallback(async () => {
    cancelInFlight();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoading(true);
    setErrorMessage(null);
    try {
      const [scan, snapRes] = await Promise.all([
        api.scanOrderingIssues({ onlyProblems: false, limit: 500, signal: ctrl.signal }),
        api.listOrderingSnapshots(),
      ]);
      setScanResult(scan);
      setSnapshots(snapRes.snapshots);
      const needsIds = new Set(
        scan.items.filter((i) => i.needs_repair).map((i) => i.conversation_id)
      );
      setSelectedBatchIds(needsIds);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        setStatusMessage('Ordering scan cancelled.');
      } else {
        setErrorMessage(
          err instanceof Error ? err.message : 'Failed to scan archive ordering.'
        );
      }
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
      setLoading(false);
    }
  }, [cancelInFlight]);

  useEffect(() => {
    if (!open) {
      cancelInFlight();
      return;
    }
    setStatusMessage(null);
    setErrorMessage(null);
    setActiveView(mode);
    setTargetConvId(conversationId);
    if (mode === 'single' && conversationId) {
      loadSinglePreview(conversationId, false);
    } else {
      loadBatchScan();
    }
    return () => cancelInFlight();
  }, [open, mode, conversationId, loadSinglePreview, loadBatchScan, cancelInFlight]);

  if (!open) return null;

  const handleClose = () => {
    cancelInFlight();
    onClose();
  };

  const handleApplySingle = async () => {
    if (!preview || !preview.needs_repair) return;
    setApplying(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await api.applyOrderingRepair({
        conversation_id: preview.conversation_id,
        confirm: true,
        proposed_order: preview.items.map((item) => ({
          message_id: item.message_id,
          branch_index: item.proposed_branch_index,
          is_active_branch: item.proposed_is_active_branch,
        })),
        source_note: preview.strategy_summary,
      });
      await onAppliedOrUndone();
      await loadSinglePreview(preview.conversation_id, false);
      setStatusMessage(
        res.changed
          ? `Applied confirmed repair (${res.updated_messages} message position/branch update${res.updated_messages === 1 ? '' : 's'}). A snapshot was saved so you can Undo anytime.`
          : 'No ordering changes were required.'
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to apply ordering repair.');
    } finally {
      setApplying(false);
    }
  };

  const handleUndoSingle = async () => {
    if (!preview) return;
    setUndoing(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await api.undoOrderingRepair({
        snapshot_id: preview.latest_snapshot_id || undefined,
        conversation_id: preview.conversation_id,
        confirm: true,
      });
      await onAppliedOrUndone();
      await loadSinglePreview(preview.conversation_id, false);
      setStatusMessage('Restored exact previous message ordering from snapshot.');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to undo ordering repair.');
    } finally {
      setUndoing(false);
    }
  };

  const handleApplyBatch = async () => {
    const ids = Array.from(selectedBatchIds);
    if (ids.length === 0) return;
    cancelInFlight();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setApplying(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await api.applyBatchOrderingRepair(
        {
          conversation_ids: ids,
          confirm: true,
          allow_ai_fallback: false,
        },
        { signal: ctrl.signal }
      );
      await onAppliedOrUndone();
      await loadBatchScan();
      setStatusMessage(
        `Repaired ${res.repaired_count} conversation(s) (${res.skipped_count} skipped as already ordered). Snapshot batch ID saved for Undo.`
      );
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        setStatusMessage('Batch repair cancelled.');
      } else {
        setErrorMessage(err instanceof Error ? err.message : 'Batch ordering repair failed.');
      }
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
      setApplying(false);
    }
  };

  const handleUndoSnapshot = async (snap: OrderingRepairSnapshotSummary) => {
    setUndoing(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await api.undoOrderingRepair({
        snapshot_id: snap.batch_id ? undefined : snap.id,
        batch_id: snap.batch_id || undefined,
        confirm: true,
      });
      await onAppliedOrUndone();
      await loadBatchScan();
      setStatusMessage(
        `Undid repair across ${res.restored_conversations.length} conversation(s).`
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to undo repair snapshot.');
    } finally {
      setUndoing(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="w-full max-w-4xl max-h-[90vh] flex flex-col rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#12161F] text-zinc-900 dark:text-zinc-100 shadow-xl">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-zinc-200 dark:border-zinc-800">
          <div className="flex items-center gap-2.5">
            <ArrowDownUp className="w-4 h-4 text-blue-600 dark:text-blue-400" />
            <div>
              <h2 className="text-sm font-semibold">
                {activeView === 'single'
                  ? 'Inspect & Repair Message Ordering'
                  : 'Archive Message Ordering Inspector & Batch Repair'}
              </h2>
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                Non-destructive preview before any database change · Preserves all messages, IDs, attachments &amp; notes
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {mode === 'batch' && activeView === 'single' && (
              <button
                type="button"
                onClick={() => {
                  setActiveView('batch');
                  loadBatchScan();
                }}
                className="px-2.5 py-1 text-xs rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                Back to Scan List
              </button>
            )}
            <button
              type="button"
              onClick={handleClose}
              className="p-1.5 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500"
              aria-label="Close"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          {statusMessage && (
            <div className="p-3 rounded border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-200 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{statusMessage}</span>
            </div>
          )}

          {errorMessage && (
            <div className="p-3 rounded border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-300 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{errorMessage}</span>
            </div>
          )}

          {(loading || runningAi) && (
            <div className="flex items-center justify-between p-4 rounded border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/50">
              <div className="flex items-center gap-2.5 text-zinc-700 dark:text-zinc-200">
                <Loader2 className="w-4 h-4 animate-spin text-blue-600" />
                <span>
                  {runningAi
                    ? 'Running local Ollama (phi4-mini:latest) contextual analysis on ambiguous turns only...'
                    : 'Analyzing timestamps and export conversation tree...'}
                </span>
              </div>
              <button
                type="button"
                onClick={cancelInFlight}
                className="px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-200 dark:hover:bg-zinc-800"
              >
                Cancel
              </button>
            </div>
          )}

          {activeView === 'single' && preview && !loading && (
            <div className="space-y-4">
              {/* Summary Card */}
              <div className="p-3.5 rounded-md border border-zinc-200 dark:border-zinc-800 bg-zinc-50/60 dark:bg-zinc-900/40 space-y-2.5">
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div>
                    <div className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">
                      {preview.conversation_title}
                    </div>
                    <div className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                      {preview.strategy_summary}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 text-[11px]">
                    <span className="px-2 py-0.5 rounded bg-zinc-200/70 dark:bg-zinc-800">
                      Confidence:{' '}
                      <span className={confidenceBadge(preview.overall_confidence).className}>
                        {confidenceBadge(preview.overall_confidence).label}
                      </span>
                    </span>
                    {preview.ai_model_used && (
                      <span className="px-2 py-0.5 rounded bg-purple-100 text-purple-800 dark:bg-purple-950/60 dark:text-purple-300">
                        {preview.ai_model_used}
                      </span>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 pt-1 tabular-nums">
                  <div className="p-2 rounded bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
                    <div className="text-[10px] text-zinc-500">Total Messages</div>
                    <div className="font-semibold text-sm">{preview.total_messages}</div>
                  </div>
                  <div className="p-2 rounded bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
                    <div className="text-[10px] text-zinc-500">Positions Moved</div>
                    <div className="font-semibold text-sm text-blue-600 dark:text-blue-400">
                      {preview.moved_count}
                    </div>
                  </div>
                  <div className="p-2 rounded bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
                    <div className="text-[10px] text-zinc-500">Branch Updates</div>
                    <div className="font-semibold text-sm">{preview.branch_changes_count}</div>
                  </div>
                  <div className="p-2 rounded bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
                    <div className="text-[10px] text-zinc-500">Reliable Timestamps</div>
                    <div className="font-semibold text-sm text-emerald-700 dark:text-emerald-400">
                      {preview.reliable_ts_count}
                    </div>
                  </div>
                  <div className="p-2 rounded bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
                    <div className="text-[10px] text-zinc-500">Ambiguous</div>
                    <div className="font-semibold text-sm text-amber-600 dark:text-amber-400">
                      {preview.ambiguous_count}
                    </div>
                  </div>
                </div>

                {preview.warnings.length > 0 && (
                  <div className="space-y-1 pt-1">
                    {preview.warnings.map((w, idx) => (
                      <div
                        key={idx}
                        className="p-2 rounded border border-amber-200 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/20 text-amber-900 dark:text-amber-200 text-[11px]"
                      >
                        {w}
                      </div>
                    ))}
                  </div>
                )}

                {preview.ambiguous_count > 0 && targetConvId && (
                  <div className="pt-1 flex items-center justify-between gap-3 flex-wrap">
                    <span className="text-[11px] text-zinc-600 dark:text-zinc-300">
                      {preview.ambiguous_count} message(s) lack both reliable timestamps and parent/children structure.
                    </span>
                    <button
                      type="button"
                      disabled={runningAi || applying}
                      onClick={() => loadSinglePreview(targetConvId, true)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-purple-600 text-white hover:bg-purple-700 font-medium disabled:opacity-50"
                    >
                      <Bot className="w-3.5 h-3.5" />
                      <span>Reconstruct Ambiguous Turns with phi4-mini:latest</span>
                    </button>
                  </div>
                )}
              </div>

              {/* Preview Table */}
              <div className="border border-zinc-200 dark:border-zinc-800 rounded-md overflow-hidden">
                <div className="max-h-[360px] overflow-y-auto">
                  <table className="w-full text-left border-collapse">
                    <thead className="sticky top-0 bg-zinc-100 dark:bg-zinc-900 border-b border-zinc-200 dark:border-zinc-800 text-[11px] text-zinc-600 dark:text-zinc-400">
                      <tr>
                        <th className="py-2 px-2.5 w-24">Order</th>
                        <th className="py-2 px-2.5 w-24">Role</th>
                        <th className="py-2 px-2.5">Message Snippet</th>
                        <th className="py-2 px-2.5 w-28">Timestamp</th>
                        <th className="py-2 px-2.5 w-28">Evidence</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800 text-[11px]">
                      {preview.items.map((item) => {
                        const tsBadge = timestampBadgeLabel(item.timestamp_status);
                        const resBadge = resolutionBadgeLabel(item.resolution_source);
                        return (
                          <tr
                            key={item.message_id}
                            className={
                              item.moved
                                ? 'bg-blue-50/50 dark:bg-blue-950/20'
                                : item.is_ambiguous
                                ? 'bg-amber-50/40 dark:bg-amber-950/10'
                                : ''
                            }
                          >
                            <td className="py-2 px-2.5 tabular-nums whitespace-nowrap font-mono">
                              <span
                                className={
                                  item.moved
                                    ? 'font-semibold text-blue-700 dark:text-blue-400'
                                    : 'text-zinc-500'
                                }
                              >
                                #{item.current_index + 1} → #{item.proposed_index + 1}
                              </span>
                              {item.proposed_is_active_branch === 0 && (
                                <span
                                  className="ml-1 inline-flex items-center text-[10px] text-zinc-400"
                                  title="Non-active regenerated branch"
                                >
                                  <GitBranch className="w-3 h-3" />
                                </span>
                              )}
                            </td>
                            <td className="py-2 px-2.5 font-medium capitalize">
                              {item.role}
                            </td>
                            <td className="py-2 px-2.5 text-zinc-700 dark:text-zinc-300 max-w-[260px] truncate">
                              {item.content_snippet}
                            </td>
                            <td className="py-2 px-2.5 whitespace-nowrap">
                              <span
                                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium ${tsBadge.className}`}
                                title={
                                  item.created_at
                                    ? formatDate(item.created_at, true)
                                    : 'No per-message timestamp'
                                }
                              >
                                <Clock className="w-2.5 h-2.5" />
                                {tsBadge.label}
                              </span>
                            </td>
                            <td className="py-2 px-2.5 whitespace-nowrap">
                              <span
                                className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-medium ${resBadge.className}`}
                              >
                                {resBadge.label}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {activeView === 'batch' && scanResult && !loading && (
            <div className="space-y-4">
              <div className="p-3.5 rounded-md border border-zinc-200 dark:border-zinc-800 bg-zinc-50/60 dark:bg-zinc-900/40 flex items-center justify-between gap-3 flex-wrap">
                <div>
                  <div className="font-semibold text-sm">
                    Scanned {scanResult.total_scanned} conversation(s)
                  </div>
                  <div className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                    {scanResult.needs_repair_count} need message ordering or branch repair ·{' '}
                    {scanResult.ambiguous_conversations_count} contain ambiguous turns
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedBatchIds(
                        new Set(
                          scanResult.items
                            .filter((i) => i.needs_repair)
                            .map((i) => i.conversation_id)
                        )
                      )
                    }
                    className="px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    Select Needing Repair
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedBatchIds(new Set())}
                    className="px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    Clear Selection
                  </button>
                </div>
              </div>

              <div className="border border-zinc-200 dark:border-zinc-800 rounded-md overflow-hidden">
                <div className="max-h-[280px] overflow-y-auto">
                  <table className="w-full text-left border-collapse">
                    <thead className="sticky top-0 bg-zinc-100 dark:bg-zinc-900 border-b border-zinc-200 dark:border-zinc-800 text-[11px] text-zinc-600 dark:text-zinc-400">
                      <tr>
                        <th className="py-2 px-2.5 w-8"></th>
                        <th className="py-2 px-2.5">Conversation</th>
                        <th className="py-2 px-2.5 w-24">Moved</th>
                        <th className="py-2 px-2.5 w-24">Confidence</th>
                        <th className="py-2 px-2.5 w-24 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800 text-[11px]">
                      {scanResult.items.filter((i) => i.needs_repair || i.ambiguous_count > 0)
                        .length === 0 ? (
                        <tr>
                          <td colSpan={5} className="py-6 text-center text-zinc-500">
                            All scanned conversations already match reliable chronological &amp; structural order.
                          </td>
                        </tr>
                      ) : (
                        scanResult.items
                          .filter((i) => i.needs_repair || i.ambiguous_count > 0)
                          .map((item) => {
                            const checked = selectedBatchIds.has(item.conversation_id);
                            return (
                              <tr key={item.conversation_id}>
                                <td className="py-2 px-2.5">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={(e) => {
                                      const next = new Set(selectedBatchIds);
                                      if (e.target.checked) next.add(item.conversation_id);
                                      else next.delete(item.conversation_id);
                                      setSelectedBatchIds(next);
                                    }}
                                  />
                                </td>
                                <td className="py-2 px-2.5">
                                  <div className="font-medium text-zinc-900 dark:text-zinc-100 truncate max-w-[300px]">
                                    {item.title}
                                  </div>
                                  <div className="text-[10px] text-zinc-500">
                                    {item.message_count} msgs · {item.strategy_summary}
                                  </div>
                                </td>
                                <td className="py-2 px-2.5 tabular-nums">
                                  {item.moved_count} moved
                                  {item.branch_changes_count > 0
                                    ? ` · ${item.branch_changes_count} branch`
                                    : ''}
                                </td>
                                <td className="py-2 px-2.5">
                                  <span className={confidenceBadge(item.overall_confidence).className}>
                                    {confidenceBadge(item.overall_confidence).label}
                                  </span>
                                </td>
                                <td className="py-2 px-2.5 text-right">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setTargetConvId(item.conversation_id);
                                      setActiveView('single');
                                      loadSinglePreview(item.conversation_id, false);
                                    }}
                                    className="text-blue-600 dark:text-blue-400 hover:underline font-medium"
                                  >
                                    Preview
                                  </button>
                                </td>
                              </tr>
                            );
                          })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {snapshots.length > 0 && (
                <div className="space-y-2 pt-2 border-t border-zinc-200 dark:border-zinc-800">
                  <h3 className="font-semibold text-xs text-zinc-900 dark:text-zinc-100">
                    Repair Backup Snapshots (Undo History)
                  </h3>
                  <div className="max-h-40 overflow-y-auto border border-zinc-200 dark:border-zinc-800 rounded-md divide-y divide-zinc-200 dark:divide-zinc-800">
                    {snapshots.map((snap) => (
                      <div
                        key={snap.id}
                        className="flex items-center justify-between gap-2 px-3 py-2 text-[11px]"
                      >
                        <div className="min-w-0">
                          <div className="font-medium truncate">
                            {snap.conversation_title}
                            {snap.batch_id ? ' (Batch)' : ''}
                          </div>
                          <div className="text-[10px] text-zinc-500 truncate">
                            {formatDate(snap.created_at, true)} · {snap.source_note}
                          </div>
                        </div>
                        {snap.reverted_at ? (
                          <span className="text-[10px] text-zinc-400 shrink-0">Reverted</span>
                        ) : (
                          <button
                            type="button"
                            disabled={undoing}
                            onClick={() => handleUndoSnapshot(snap)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 shrink-0"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>Undo</span>
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-2 px-5 py-3.5 border-t border-zinc-200 dark:border-zinc-800 text-xs">
          <div>
            {activeView === 'single' && preview?.can_undo && (
              <button
                type="button"
                disabled={undoing || applying}
                onClick={handleUndoSingle}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>{undoing ? 'Undoing...' : 'Undo Last Repair'}</span>
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleClose}
              className="px-3 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              Cancel
            </button>
            {activeView === 'single' && preview && (
              <button
                type="button"
                disabled={!preview.needs_repair || applying || runningAi || loading}
                onClick={handleApplySingle}
                className="px-3.5 py-1.5 rounded bg-blue-600 text-white hover:bg-blue-700 font-medium disabled:opacity-40"
              >
                {applying
                  ? 'Applying...'
                  : preview.needs_repair
                  ? 'Apply Confirmed Repair'
                  : 'Already In Order'}
              </button>
            )}
            {activeView === 'batch' && (
              <button
                type="button"
                disabled={selectedBatchIds.size === 0 || applying || loading}
                onClick={handleApplyBatch}
                className="px-3.5 py-1.5 rounded bg-blue-600 text-white hover:bg-blue-700 font-medium disabled:opacity-40"
              >
                {applying
                  ? 'Applying Batch...'
                  : `Apply Selected Repairs (${selectedBatchIds.size})`}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
