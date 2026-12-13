import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { generateChatCompletion } from './aiProvider.ts';
import {
  reconstructChatGptNodeOrder,
  toOptionalMsTimestampFloat,
  type OrderingTimestampStatus,
} from './chatgptOrdering.ts';
import { runTransaction } from './db.ts';

export type PreviewResolutionSource =
  | 'timestamp'
  | 'structure'
  | 'ai_reconstructed'
  | 'preserved_uncertain';

export type PreviewConfidence = 'high' | 'medium' | 'low' | 'uncertain';

export interface OrderingRepairPreviewItem {
  message_id: string;
  external_message_id: string | null;
  parent_external_id: string | null;
  role: string;
  author_name: string;
  content_snippet: string;
  current_index: number;
  proposed_index: number;
  current_branch_index: number;
  proposed_branch_index: number;
  current_is_active_branch: number;
  proposed_is_active_branch: number;
  created_at: number | null;
  timestamp_status: OrderingTimestampStatus;
  resolution_source: PreviewResolutionSource;
  confidence: PreviewConfidence;
  is_ambiguous: boolean;
  moved: boolean;
}

export interface OrderingRepairPreviewResult {
  conversation_id: string;
  conversation_title: string;
  source: string;
  total_messages: number;
  moved_count: number;
  branch_changes_count: number;
  needs_repair: boolean;
  has_raw_json: boolean;
  reliable_ts_count: number;
  missing_or_identical_ts_count: number;
  ambiguous_count: number;
  ai_used: boolean;
  ai_model_used: string | null;
  ai_error: string | null;
  overall_confidence: PreviewConfidence;
  strategy_summary: string;
  warnings: string[];
  can_undo: boolean;
  latest_snapshot_id: string | null;
  items: OrderingRepairPreviewItem[];
}

export interface OrderingScanItem {
  conversation_id: string;
  title: string;
  source: string;
  message_count: number;
  moved_count: number;
  branch_changes_count: number;
  needs_repair: boolean;
  ambiguous_count: number;
  reliable_ts_count: number;
  missing_or_identical_ts_count: number;
  overall_confidence: PreviewConfidence;
  strategy_summary: string;
  can_undo: boolean;
}

export interface OrderingRepairSnapshotSummary {
  id: string;
  batch_id: string | null;
  conversation_id: string;
  conversation_title: string;
  previous_message_count: number;
  new_message_count: number;
  source_note: string;
  created_at: number;
  reverted_at: number | null;
}

export interface ProposedMessageOrderEntry {
  message_id: string;
  branch_index: number;
  is_active_branch: number;
}

interface DbMessageRow {
  id: string;
  external_message_id: string | null;
  parent_external_id: string | null;
  branch_index: number;
  is_active_branch: number;
  role: string;
  author_name: string;
  content: string;
  sequence_order: number;
  created_at: number | null;
}

interface DbConvRow {
  id: string;
  title: string;
  source: string;
  is_external: number;
  is_true_merged: number;
  created_at: number;
  updated_at: number;
  message_count: number;
  raw_json: string | null;
}

function makeSnippet(text: string, maxLen = 140): string {
  const collapsed = String(text || '').replace(/\s+/g, ' ').trim();
  if (!collapsed) return '(empty or attachment-only message)';
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1)}…` : collapsed;
}

function ensureSnapshotsTableExists(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ordering_repair_snapshots (
      id TEXT PRIMARY KEY,
      batch_id TEXT,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      conversation_title TEXT NOT NULL DEFAULT '',
      previous_order_json TEXT NOT NULL,
      new_order_json TEXT NOT NULL,
      previous_message_count INTEGER NOT NULL DEFAULT 0,
      new_message_count INTEGER NOT NULL DEFAULT 0,
      source_note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      reverted_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_ordering_snapshots_conv
      ON ordering_repair_snapshots(conversation_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_ordering_snapshots_batch
      ON ordering_repair_snapshots(batch_id, created_at DESC);
  `);
}

function classifyDbTimestamps(
  msgs: DbMessageRow[],
  convCreatedAt: number,
  convUpdatedAt: number
): {
  statusById: Map<string, OrderingTimestampStatus>;
  hasDistinguishing: boolean;
} {
  const statusById = new Map<string, OrderingTimestampStatus>();
  const freq = new Map<number, number>();
  for (const m of msgs) {
    if (m.created_at !== null && Number.isFinite(m.created_at)) {
      const bucket = Math.round(Number(m.created_at));
      freq.set(bucket, (freq.get(bucket) || 0) + 1);
    }
  }

  const allMatchConvLevel =
    msgs.length > 1 &&
    msgs.every((m) => {
      if (m.created_at === null || !Number.isFinite(m.created_at)) return false;
      const t = Number(m.created_at);
      return Math.abs(t - convCreatedAt) <= 1 || Math.abs(t - convUpdatedAt) <= 1;
    });

  const allNonNullIdentical =
    msgs.length > 1 && freq.size === 1 && Array.from(freq.values())[0] > 1;

  const hasDistinguishing = freq.size >= 2 && !allMatchConvLevel && !allNonNullIdentical;

  for (const m of msgs) {
    if (m.created_at === null || !Number.isFinite(m.created_at)) {
      statusById.set(m.id, 'missing');
    } else if (allMatchConvLevel) {
      statusById.set(m.id, 'conversation_fallback');
    } else if (allNonNullIdentical || (freq.get(Math.round(Number(m.created_at))) || 0) > 1) {
      statusById.set(m.id, 'identical');
    } else {
      statusById.set(m.id, 'reliable');
    }
  }

  return { statusById, hasDistinguishing };
}

function analyzeDeterministic(
  db: DatabaseSync,
  conversationId: string
): OrderingRepairPreviewResult {
  ensureSnapshotsTableExists(db);

  const conv = db
    .prepare(
      `SELECT id, title, source, is_external, COALESCE(is_true_merged, 0) as is_true_merged,
              created_at, updated_at, message_count, raw_json
       FROM conversations
       WHERE id = ?`
    )
    .get(conversationId) as DbConvRow | undefined;

  if (!conv) {
    throw new Error('Conversation not found.');
  }

  const dbMsgs = db
    .prepare(
      `SELECT id, external_message_id, parent_external_id, branch_index, is_active_branch,
              role, author_name, content, sequence_order, created_at
       FROM messages
       WHERE conversation_id = ?
       ORDER BY sequence_order ASC, rowid ASC`
    )
    .all(conversationId) as unknown as DbMessageRow[];

  const latestSnap = db
    .prepare(
      `SELECT id FROM ordering_repair_snapshots
       WHERE conversation_id = ? AND reverted_at IS NULL
       ORDER BY created_at DESC
       LIMIT 1`
    )
    .get(conversationId) as { id: string } | undefined;

  const warnings: string[] = [];

  if (dbMsgs.length === 0) {
    return {
      conversation_id: conv.id,
      conversation_title: conv.title,
      source: conv.source,
      total_messages: 0,
      moved_count: 0,
      branch_changes_count: 0,
      needs_repair: false,
      has_raw_json: Boolean(conv.raw_json),
      reliable_ts_count: 0,
      missing_or_identical_ts_count: 0,
      ambiguous_count: 0,
      ai_used: false,
      ai_model_used: null,
      ai_error: null,
      overall_confidence: 'high',
      strategy_summary: 'Conversation contains no messages.',
      warnings,
      can_undo: Boolean(latestSnap),
      latest_snapshot_id: latestSnap?.id || null,
      items: [],
    };
  }

  let parsedRaw: Record<string, unknown> | null = null;
  if (conv.raw_json) {
    try {
      const obj = JSON.parse(conv.raw_json);
      if (obj && typeof obj === 'object') {
        parsedRaw = obj as Record<string, unknown>;
      }
    } catch {
      warnings.push('Preserved raw_json could not be parsed; falling back to stored message metadata.');
    }
  }

  const hasMapping = Boolean(
    parsedRaw &&
      parsedRaw.mapping &&
      typeof parsedRaw.mapping === 'object' &&
      Object.keys(parsedRaw.mapping as Record<string, unknown>).length > 0
  );

  const items: OrderingRepairPreviewItem[] = [];

  if (conv.is_true_merged === 1) {
    warnings.push(
      'This conversation is a True Merge combining multiple source conversations. Analyzing stored message timestamps only.'
    );
  }

  if (hasMapping && conv.is_true_merged === 0 && parsedRaw) {
    const recon = reconstructChatGptNodeOrder(parsedRaw);

    interface RankedSlot {
      pos: number;
      branchIndex: number;
      isActiveBranch: 0 | 1;
      timestampStatus: OrderingTimestampStatus;
      resolutionSource: PreviewResolutionSource;
      confidence: PreviewConfidence;
      isAmbiguous: boolean;
    }

    const rankQueueByExtId = new Map<string, RankedSlot[]>();
    recon.orderedNodes.forEach((n, pos) => {
      const slot: RankedSlot = {
        pos,
        branchIndex: n.branchIndex,
        isActiveBranch: n.isActiveBranch,
        timestampStatus: n.timestampStatus,
        resolutionSource: n.resolutionSource === 'ambiguous' ? 'preserved_uncertain' : n.resolutionSource,
        confidence: n.confidence,
        isAmbiguous: n.isAmbiguous,
      };
      const q1 = rankQueueByExtId.get(n.externalMessageId) || [];
      q1.push(slot);
      rankQueueByExtId.set(n.externalMessageId, q1);
      if (n.nodeKey !== n.externalMessageId) {
        const q2 = rankQueueByExtId.get(n.nodeKey) || [];
        q2.push(slot);
        rankQueueByExtId.set(n.nodeKey, q2);
      }
    });

    const matched: Array<{
      msg: DbMessageRow;
      currentIdx: number;
      slot: RankedSlot;
    }> = [];
    const unmatched: Array<{
      msg: DbMessageRow;
      currentIdx: number;
    }> = [];

    dbMsgs.forEach((m, idx) => {
      const extId = m.external_message_id ? String(m.external_message_id) : '';
      const q = extId ? rankQueueByExtId.get(extId) : undefined;
      const slot = q && q.length > 0 ? q.shift() : undefined;
      if (slot) {
        matched.push({ msg: m, currentIdx: idx, slot });
      } else {
        unmatched.push({ msg: m, currentIdx: idx });
      }
    });

    if (matched.length > 0) {
      matched.sort((a, b) => a.slot.pos - b.slot.pos);
      if (unmatched.length > 0) {
        warnings.push(
          `${unmatched.length} message(s) (such as user-added follow-ups) were not in the original export mapping and are preserved at the end.`
        );
      }

      matched.forEach((entry, proposedIdx) => {
        const m = entry.msg;
        const moved = proposedIdx !== entry.currentIdx;
        items.push({
          message_id: m.id,
          external_message_id: m.external_message_id,
          parent_external_id: m.parent_external_id,
          role: m.role,
          author_name: m.author_name,
          content_snippet: makeSnippet(m.content),
          current_index: entry.currentIdx,
          proposed_index: proposedIdx,
          current_branch_index: Number(m.branch_index || 0),
          proposed_branch_index: entry.slot.branchIndex,
          current_is_active_branch: Number(m.is_active_branch ?? 1),
          proposed_is_active_branch: entry.slot.isActiveBranch,
          created_at: m.created_at,
          timestamp_status: entry.slot.timestampStatus,
          resolution_source: entry.slot.resolutionSource,
          confidence: entry.slot.confidence,
          is_ambiguous: entry.slot.isAmbiguous,
          moved,
        });
      });

      unmatched.forEach((entry, offset) => {
        const proposedIdx = matched.length + offset;
        const m = entry.msg;
        items.push({
          message_id: m.id,
          external_message_id: m.external_message_id,
          parent_external_id: m.parent_external_id,
          role: m.role,
          author_name: m.author_name,
          content_snippet: makeSnippet(m.content),
          current_index: entry.currentIdx,
          proposed_index: proposedIdx,
          current_branch_index: Number(m.branch_index || 0),
          proposed_branch_index: Number(m.branch_index || 0),
          current_is_active_branch: Number(m.is_active_branch ?? 1),
          proposed_is_active_branch: Number(m.is_active_branch ?? 1),
          created_at: m.created_at,
          timestamp_status: m.created_at != null ? 'reliable' : 'missing',
          resolution_source: m.created_at != null ? 'timestamp' : 'structure',
          confidence: 'medium',
          is_ambiguous: false,
          moved: proposedIdx !== entry.currentIdx,
        });
      });
    }
  }

  // Fallback path when no mapping exists in raw_json (or zero external IDs matched)
  if (items.length === 0) {
    const { statusById, hasDistinguishing } = classifyDbTimestamps(
      dbMsgs,
      Number(conv.created_at || 0),
      Number(conv.updated_at || 0)
    );

    // Check if DB rows themselves form a parent_external_id tree
    const hasParentEdges =
      dbMsgs.some((m) => Boolean(m.external_message_id) && Boolean(m.parent_external_id)) &&
      dbMsgs.every((m) => Boolean(m.external_message_id));

    if (hasParentEdges) {
      const synthMapping: Record<string, Record<string, unknown>> = {};
      for (const m of dbMsgs) {
        const key = String(m.external_message_id);
        synthMapping[key] = {
          id: key,
          parent: m.parent_external_id || null,
          children: [],
          message: {
            id: key,
            author: { role: m.role },
            create_time: m.created_at != null ? Number(m.created_at) / 1000 : null,
          },
        };
      }
      const recon = reconstructChatGptNodeOrder({
        create_time: Number(conv.created_at || 0) / 1000,
        update_time: Number(conv.updated_at || 0) / 1000,
        mapping: synthMapping,
      });

      const byExtId = new Map<string, { msg: DbMessageRow; currentIdx: number }>();
      dbMsgs.forEach((m, idx) => {
        if (m.external_message_id) byExtId.set(String(m.external_message_id), { msg: m, currentIdx: idx });
      });

      recon.orderedNodes.forEach((n, proposedIdx) => {
        const found = byExtId.get(n.externalMessageId);
        if (!found) return;
        const m = found.msg;
        items.push({
          message_id: m.id,
          external_message_id: m.external_message_id,
          parent_external_id: m.parent_external_id,
          role: m.role,
          author_name: m.author_name,
          content_snippet: makeSnippet(m.content),
          current_index: found.currentIdx,
          proposed_index: proposedIdx,
          current_branch_index: Number(m.branch_index || 0),
          proposed_branch_index: n.branchIndex,
          current_is_active_branch: Number(m.is_active_branch ?? 1),
          proposed_is_active_branch: n.isActiveBranch,
          created_at: m.created_at,
          timestamp_status: n.timestampStatus,
          resolution_source:
            n.resolutionSource === 'ambiguous' ? 'preserved_uncertain' : n.resolutionSource,
          confidence: n.confidence,
          is_ambiguous: n.isAmbiguous,
          moved: proposedIdx !== found.currentIdx,
        });
      });
    } else if (hasDistinguishing) {
      // Priority 1: Reliable distinguishing per-message timestamps
      const withIdx = dbMsgs.map((m, idx) => ({ msg: m, currentIdx: idx }));
      const reliableOnly = withIdx.filter(
        (x) => statusById.get(x.msg.id) === 'reliable' || statusById.get(x.msg.id) === 'identical'
      );
      const missingOnly = withIdx.filter((x) => statusById.get(x.msg.id) === 'missing');

      reliableOnly.sort((a, b) => {
        const ta = Number(a.msg.created_at ?? 0);
        const tb = Number(b.msg.created_at ?? 0);
        if (ta !== tb) return ta - tb;
        return a.currentIdx - b.currentIdx;
      });

      const combined = [...reliableOnly, ...missingOnly];
      combined.forEach((entry, proposedIdx) => {
        const m = entry.msg;
        const tsStatus = statusById.get(m.id) || 'missing';
        const isMissingAlongsideTimestamped = tsStatus === 'missing' && dbMsgs.length > 1;
        items.push({
          message_id: m.id,
          external_message_id: m.external_message_id,
          parent_external_id: m.parent_external_id,
          role: m.role,
          author_name: m.author_name,
          content_snippet: makeSnippet(m.content),
          current_index: entry.currentIdx,
          proposed_index: proposedIdx,
          current_branch_index: Number(m.branch_index || 0),
          proposed_branch_index: Number(m.branch_index || 0),
          current_is_active_branch: Number(m.is_active_branch ?? 1),
          proposed_is_active_branch: Number(m.is_active_branch ?? 1),
          created_at: m.created_at,
          timestamp_status: tsStatus,
          resolution_source: isMissingAlongsideTimestamped ? 'preserved_uncertain' : 'timestamp',
          confidence: isMissingAlongsideTimestamped ? 'uncertain' : 'high',
          is_ambiguous: isMissingAlongsideTimestamped,
          moved: proposedIdx !== entry.currentIdx,
        });
      });
    } else {
      // Neither timestamps nor structural links can establish order -> mark ambiguous if > 1 message
      const isMulti = dbMsgs.length > 1;
      dbMsgs.forEach((m, idx) => {
        const tsStatus = statusById.get(m.id) || 'missing';
        items.push({
          message_id: m.id,
          external_message_id: m.external_message_id,
          parent_external_id: m.parent_external_id,
          role: m.role,
          author_name: m.author_name,
          content_snippet: makeSnippet(m.content),
          current_index: idx,
          proposed_index: idx,
          current_branch_index: Number(m.branch_index || 0),
          proposed_branch_index: Number(m.branch_index || 0),
          current_is_active_branch: Number(m.is_active_branch ?? 1),
          proposed_is_active_branch: Number(m.is_active_branch ?? 1),
          created_at: m.created_at,
          timestamp_status: tsStatus,
          resolution_source: isMulti ? 'preserved_uncertain' : 'structure',
          confidence: isMulti ? 'uncertain' : 'high',
          is_ambiguous: isMulti,
          moved: false,
        });
      });
      if (isMulti) {
        warnings.push(
          'Neither reliable per-message timestamps nor export parent/children structure were found. You can optionally use local AI (phi4-mini:latest) as a last resort to propose contextual ordering.'
        );
      }
    }
  }

  return summarizePreview({
    conv,
    items,
    warnings,
    aiUsed: false,
    aiModelUsed: null,
    aiError: null,
    latestSnapshotId: latestSnap?.id || null,
  });
}

function summarizePreview(params: {
  conv: DbConvRow;
  items: OrderingRepairPreviewItem[];
  warnings: string[];
  aiUsed: boolean;
  aiModelUsed: string | null;
  aiError: string | null;
  latestSnapshotId: string | null;
}): OrderingRepairPreviewResult {
  const { conv, items, warnings, aiUsed, aiModelUsed, aiError, latestSnapshotId } = params;

  const movedCount = items.filter((i) => i.moved).length;
  const branchChangesCount = items.filter(
    (i) =>
      i.current_branch_index !== i.proposed_branch_index ||
      i.current_is_active_branch !== i.proposed_is_active_branch
  ).length;
  const activeProposedCount = items.filter((i) => i.proposed_is_active_branch === 1).length;
  const countMismatch =
    items.length > 0 && Number(conv.message_count ?? -1) !== activeProposedCount;

  const reliableTsCount = items.filter((i) => i.timestamp_status === 'reliable').length;
  const missingOrIdenticalTsCount = items.length - reliableTsCount;
  const ambiguousCount = items.filter((i) => i.is_ambiguous).length;

  let overallConfidence: PreviewConfidence = 'high';
  if (ambiguousCount > 0) {
    overallConfidence = 'uncertain';
  } else if (aiUsed) {
    overallConfidence = items.some((i) => i.confidence === 'low') ? 'low' : 'medium';
  } else if (items.some((i) => i.confidence === 'medium')) {
    overallConfidence = 'medium';
  }

  const parts: string[] = [];
  if (reliableTsCount > 0) {
    parts.push(`Priority 1 timestamps (${reliableTsCount}/${items.length})`);
  }
  const structureCount = items.filter((i) => i.resolution_source === 'structure').length;
  if (structureCount > 0) {
    parts.push(`Priority 2 tree structure (${structureCount}/${items.length})`);
  }
  const aiCount = items.filter((i) => i.resolution_source === 'ai_reconstructed').length;
  if (aiCount > 0) {
    parts.push(`Priority 3 AI reconstruction (${aiCount}/${items.length})`);
  }
  if (ambiguousCount > 0) {
    parts.push(`${ambiguousCount} ambiguous (uncertain)`);
  }

  const strategySummary =
    parts.length > 0
      ? parts.join(' + ')
      : 'Conversation order already matches available evidence.';

  return {
    conversation_id: conv.id,
    conversation_title: conv.title,
    source: conv.source,
    total_messages: items.length,
    moved_count: movedCount,
    branch_changes_count: branchChangesCount,
    needs_repair: movedCount > 0 || branchChangesCount > 0 || countMismatch,
    has_raw_json: Boolean(conv.raw_json),
    reliable_ts_count: reliableTsCount,
    missing_or_identical_ts_count: missingOrIdenticalTsCount,
    ambiguous_count: ambiguousCount,
    ai_used: aiUsed,
    ai_model_used: aiModelUsed,
    ai_error: aiError,
    overall_confidence: overallConfidence,
    strategy_summary: strategySummary,
    warnings,
    can_undo: Boolean(latestSnapshotId),
    latest_snapshot_id: latestSnapshotId,
    items,
  };
}

function extractAiOrderedIdsJson(rawText: string): {
  ordered_ids: string[];
  confidence?: string;
  notes?: string;
} | null {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  const tryParse = (str: string) => {
    try {
      const parsed = JSON.parse(str);
      if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { ordered_ids?: unknown }).ordered_ids)) {
        return parsed as { ordered_ids: string[]; confidence?: string; notes?: string };
      }
    } catch {
      // ignore
    }
    return null;
  };

  const direct = tryParse(cleaned);
  if (direct) return direct;

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return tryParse(cleaned.slice(firstBrace, lastBrace + 1));
  }
  return null;
}

export async function previewConversationOrderingRepair(
  db: DatabaseSync,
  conversationId: string,
  options?: { allowAiFallback?: boolean; signal?: AbortSignal }
): Promise<OrderingRepairPreviewResult> {
  const basePreview = analyzeDeterministic(db, conversationId);

  if (!options?.allowAiFallback || basePreview.ambiguous_count === 0) {
    return basePreview;
  }

  // Priority 3 (Last Resort Only): Reconstruct genuinely ambiguous contiguous clusters
  // using local Ollama model (default: phi4-mini:latest), leaving Priority 1/2 anchored messages untouched.
  const convRow = db
    .prepare(
      `SELECT id, title, source, is_external, COALESCE(is_true_merged, 0) as is_true_merged,
              created_at, updated_at, message_count, raw_json
       FROM conversations WHERE id = ?`
    )
    .get(conversationId) as unknown as DbConvRow;

  const fullContentByMsgId = new Map<string, string>();
  const contentRows = db
    .prepare('SELECT id, content FROM messages WHERE conversation_id = ?')
    .all(conversationId) as Array<{ id: string; content: string }>;
  for (const r of contentRows) {
    fullContentByMsgId.set(r.id, String(r.content || ''));
  }

  const nextItems = basePreview.items.map((item) => ({ ...item }));
  const warnings = [...basePreview.warnings];
  let aiUsed = false;
  let aiModelUsed: string | null = null;
  let aiError: string | null = null;

  // Group contiguous ambiguous items in chunks of max 30
  const clusters: Array<{ startIdx: number; endIdx: number }> = [];
  let idx = 0;
  while (idx < nextItems.length) {
    if (!nextItems[idx].is_ambiguous) {
      idx++;
      continue;
    }
    const startIdx = idx;
    while (
      idx < nextItems.length &&
      nextItems[idx].is_ambiguous &&
      idx - startIdx < 30
    ) {
      idx++;
    }
    clusters.push({ startIdx, endIdx: idx - 1 });
  }

  for (const cluster of clusters) {
    if (options.signal?.aborted) {
      const abortErr = new Error('Ordering analysis cancelled by user.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const beforeAnchors = nextItems
      .slice(Math.max(0, cluster.startIdx - 2), cluster.startIdx)
      .filter((i) => !i.is_ambiguous);
    const afterAnchors = nextItems
      .slice(cluster.endIdx + 1, Math.min(nextItems.length, cluster.endIdx + 3))
      .filter((i) => !i.is_ambiguous);

    const ambiguousCluster = nextItems.slice(cluster.startIdx, cluster.endIdx + 1);
    if (ambiguousCluster.length < 2) {
      continue;
    }

    const targetIds = ambiguousCluster.map((i) => i.message_id);
    const systemInstruction = [
      'You reconstruct the original chronological order of conversation messages when timestamps and structural parent links are missing.',
      'Rules:',
      '1. Do NOT force User/Assistant alternation. Consecutive messages from the same role, tool calls, or system messages are normal.',
      '2. Do NOT invent, drop, merge, or duplicate any message IDs.',
      '3. Return STRICT JSON ONLY: {"ordered_ids": ["..."], "confidence": "medium" | "low", "notes": "short reason"}',
      '4. ordered_ids MUST contain the exact same message IDs provided in ambiguous_messages, each appearing exactly once.',
    ].join('\n');

    const serializeMsg = (item: OrderingRepairPreviewItem) => ({
      id: item.message_id,
      role: item.role,
      author: item.author_name,
      excerpt: (fullContentByMsgId.get(item.message_id) || item.content_snippet).slice(0, 600),
    });

    const userPrompt = JSON.stringify(
      {
        conversation_title: basePreview.conversation_title,
        fixed_anchor_before: beforeAnchors.map(serializeMsg),
        ambiguous_messages_to_order: ambiguousCluster.map(serializeMsg),
        fixed_anchor_after: afterAnchors.map(serializeMsg),
      },
      null,
      2
    );

    try {
      const completion = await generateChatCompletion({
        db,
        providerOverride: 'ollama',
        systemInstruction,
        userPrompt,
        signal: options.signal,
      });

      const parsed = extractAiOrderedIdsJson(completion.text);
      const returnedIds = parsed?.ordered_ids?.map((x) => String(x)) || [];

      const expectedSet = new Set(targetIds);
      const returnedSet = new Set(returnedIds);
      const isExactPermutation =
        returnedIds.length === targetIds.length &&
        returnedSet.size === targetIds.length &&
        targetIds.every((id) => returnedSet.has(id)) &&
        returnedIds.every((id) => expectedSet.has(id));

      if (!isExactPermutation) {
        aiError =
          'Local AI returned an incomplete or mismatched set of message IDs; original uncertain order was preserved safely.';
        warnings.push(aiError);
        continue;
      }

      const byId = new Map(ambiguousCluster.map((item) => [item.message_id, item]));
      const aiConf: PreviewConfidence = parsed?.confidence === 'medium' ? 'medium' : 'low';

      returnedIds.forEach((msgId, offset) => {
        const item = byId.get(msgId)!;
        const nextProposedIdx = cluster.startIdx + offset;
        nextItems[nextProposedIdx] = {
          ...item,
          proposed_index: nextProposedIdx,
          resolution_source: 'ai_reconstructed',
          confidence: aiConf,
          is_ambiguous: false,
          moved: nextProposedIdx !== item.current_index,
        };
      });

      aiUsed = true;
      aiModelUsed = completion.modelLabel;
      if (parsed?.notes) {
        warnings.push(`AI reconstruction note (${completion.modelLabel}): ${String(parsed.notes).slice(0, 180)}`);
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw err;
      }
      aiError = err instanceof Error ? err.message : 'Local AI ordering fallback failed.';
      warnings.push(`AI fallback unavailable (${aiError}); uncertain message order was preserved untouched.`);
    }
  }

  return summarizePreview({
    conv: convRow,
    items: nextItems,
    warnings,
    aiUsed,
    aiModelUsed,
    aiError,
    latestSnapshotId: basePreview.latest_snapshot_id,
  });
}

export function scanArchiveOrderingIssues(
  db: DatabaseSync,
  options?: { limit?: number; onlyProblems?: boolean }
): {
  total_scanned: number;
  needs_repair_count: number;
  ambiguous_conversations_count: number;
  items: OrderingScanItem[];
} {
  ensureSnapshotsTableExists(db);
  const limit = Math.max(1, Math.min(2000, Math.floor(options?.limit || 500)));

  const convs = db
    .prepare(
      `SELECT id FROM conversations
       WHERE is_trashed = 0 AND merged_into_id IS NULL
       ORDER BY updated_at DESC
       LIMIT ?`
    )
    .all(limit) as Array<{ id: string }>;

  const items: OrderingScanItem[] = [];
  let needsRepairCount = 0;
  let ambiguousConversationsCount = 0;

  for (const row of convs) {
    const preview = analyzeDeterministic(db, row.id);
    if (preview.needs_repair) needsRepairCount++;
    if (preview.ambiguous_count > 0) ambiguousConversationsCount++;

    if (options?.onlyProblems && !preview.needs_repair && preview.ambiguous_count === 0 && !preview.can_undo) {
      continue;
    }

    items.push({
      conversation_id: preview.conversation_id,
      title: preview.conversation_title,
      source: preview.source,
      message_count: preview.total_messages,
      moved_count: preview.moved_count,
      branch_changes_count: preview.branch_changes_count,
      needs_repair: preview.needs_repair,
      ambiguous_count: preview.ambiguous_count,
      reliable_ts_count: preview.reliable_ts_count,
      missing_or_identical_ts_count: preview.missing_or_identical_ts_count,
      overall_confidence: preview.overall_confidence,
      strategy_summary: preview.strategy_summary,
      can_undo: preview.can_undo,
    });
  }

  return {
    total_scanned: convs.length,
    needs_repair_count: needsRepairCount,
    ambiguous_conversations_count: ambiguousConversationsCount,
    items,
  };
}

export function applyConversationOrderingRepair(
  db: DatabaseSync,
  params: {
    conversationId: string;
    proposedOrder?: ProposedMessageOrderEntry[];
    batchId?: string | null;
    sourceNote?: string;
  }
): {
  ok: boolean;
  changed: boolean;
  snapshot_id: string | null;
  conversation_id: string;
  updated_messages: number;
  new_active_count: number;
} {
  ensureSnapshotsTableExists(db);

  const conv = db
    .prepare('SELECT id, title, message_count FROM conversations WHERE id = ?')
    .get(params.conversationId) as
    | { id: string; title: string; message_count: number }
    | undefined;
  if (!conv) {
    throw new Error('Conversation not found.');
  }

  const currentMsgs = db
    .prepare(
      `SELECT id, sequence_order, branch_index, is_active_branch
       FROM messages
       WHERE conversation_id = ?
       ORDER BY sequence_order ASC, rowid ASC`
    )
    .all(params.conversationId) as Array<{
    id: string;
    sequence_order: number;
    branch_index: number;
    is_active_branch: number;
  }>;

  if (currentMsgs.length === 0) {
    return {
      ok: true,
      changed: false,
      snapshot_id: null,
      conversation_id: conv.id,
      updated_messages: 0,
      new_active_count: 0,
    };
  }

  let targetPlan: ProposedMessageOrderEntry[];
  let sourceNote = params.sourceNote || '';

  if (Array.isArray(params.proposedOrder) && params.proposedOrder.length > 0) {
    const existingSet = new Set(currentMsgs.map((m) => m.id));
    const seen = new Set<string>();
    for (const entry of params.proposedOrder) {
      const id = String(entry.message_id || '');
      if (!existingSet.has(id) || seen.has(id)) {
        throw new Error(
          'Proposed message ordering does not match the exact existing messages in this conversation. Aborting safely without modifying data.'
        );
      }
      seen.add(id);
    }
    if (seen.size !== currentMsgs.length) {
      throw new Error(
        'Proposed message ordering omitted one or more existing messages. Aborting safely without modifying data.'
      );
    }
    targetPlan = params.proposedOrder.map((e) => ({
      message_id: String(e.message_id),
      branch_index: Math.max(0, Math.floor(Number(e.branch_index || 0))),
      is_active_branch: Number(e.is_active_branch) === 0 ? 0 : 1,
    }));
    if (!sourceNote) sourceNote = 'User-confirmed preview order';
  } else {
    const preview = analyzeDeterministic(db, params.conversationId);
    targetPlan = preview.items.map((item) => ({
      message_id: item.message_id,
      branch_index: item.proposed_branch_index,
      is_active_branch: item.proposed_is_active_branch,
    }));
    if (!sourceNote) sourceNote = preview.strategy_summary;
  }

  const currentById = new Map(currentMsgs.map((m) => [m.id, m]));
  let updatedCount = 0;
  targetPlan.forEach((entry, seqIdx) => {
    const cur = currentById.get(entry.message_id)!;
    if (
      Number(cur.sequence_order) !== seqIdx ||
      Number(cur.branch_index) !== entry.branch_index ||
      Number(cur.is_active_branch) !== entry.is_active_branch
    ) {
      updatedCount++;
    }
  });

  const newActiveCount = targetPlan.filter((p) => p.is_active_branch === 1).length;
  const countChanged = Number(conv.message_count ?? 0) !== newActiveCount;

  if (updatedCount === 0 && !countChanged) {
    return {
      ok: true,
      changed: false,
      snapshot_id: null,
      conversation_id: conv.id,
      updated_messages: 0,
      new_active_count: newActiveCount,
    };
  }

  const snapshotId = crypto.randomUUID();
  const now = Date.now();

  runTransaction(db, () => {
    const prevSnapshot = currentMsgs.map((m) => ({
      id: m.id,
      sequence_order: Number(m.sequence_order),
      branch_index: Number(m.branch_index),
      is_active_branch: Number(m.is_active_branch),
    }));
    const newSnapshot = targetPlan.map((p, seqIdx) => ({
      id: p.message_id,
      sequence_order: seqIdx,
      branch_index: p.branch_index,
      is_active_branch: p.is_active_branch,
    }));

    db.prepare(
      `INSERT INTO ordering_repair_snapshots (
         id, batch_id, conversation_id, conversation_title,
         previous_order_json, new_order_json,
         previous_message_count, new_message_count,
         source_note, created_at, reverted_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
    ).run(
      snapshotId,
      params.batchId || null,
      conv.id,
      conv.title,
      JSON.stringify(prevSnapshot),
      JSON.stringify(newSnapshot),
      Number(conv.message_count || 0),
      newActiveCount,
      sourceNote,
      now
    );

    const updStmt = db.prepare(
      `UPDATE messages
       SET sequence_order = ?, branch_index = ?, is_active_branch = ?
       WHERE id = ? AND conversation_id = ?`
    );
    targetPlan.forEach((entry, seqIdx) => {
      updStmt.run(seqIdx, entry.branch_index, entry.is_active_branch, entry.message_id, conv.id);
    });

    db.prepare('UPDATE conversations SET message_count = ? WHERE id = ?').run(
      newActiveCount,
      conv.id
    );
  });

  return {
    ok: true,
    changed: true,
    snapshot_id: snapshotId,
    conversation_id: conv.id,
    updated_messages: updatedCount,
    new_active_count: newActiveCount,
  };
}

export async function applyBatchOrderingRepair(
  db: DatabaseSync,
  params: {
    conversationIds: string[];
    allowAiFallback?: boolean;
    signal?: AbortSignal;
  }
): Promise<{
  ok: boolean;
  batch_id: string;
  repaired_count: number;
  skipped_count: number;
  cancelled: boolean;
  snapshot_ids: string[];
}> {
  ensureSnapshotsTableExists(db);
  const batchId = crypto.randomUUID();
  let repairedCount = 0;
  let skippedCount = 0;
  let cancelled = false;
  const snapshotIds: string[] = [];

  for (const convId of params.conversationIds) {
    if (params.signal?.aborted) {
      cancelled = true;
      break;
    }
    const preview = await previewConversationOrderingRepair(db, convId, {
      allowAiFallback: Boolean(params.allowAiFallback),
      signal: params.signal,
    });
    if (!preview.needs_repair) {
      skippedCount++;
      continue;
    }
    const res = applyConversationOrderingRepair(db, {
      conversationId: convId,
      proposedOrder: preview.items.map((item) => ({
        message_id: item.message_id,
        branch_index: item.proposed_branch_index,
        is_active_branch: item.proposed_is_active_branch,
      })),
      batchId,
      sourceNote: `Batch repair: ${preview.strategy_summary}`,
    });
    if (res.changed && res.snapshot_id) {
      repairedCount++;
      snapshotIds.push(res.snapshot_id);
    } else {
      skippedCount++;
    }
  }

  return {
    ok: true,
    batch_id: batchId,
    repaired_count: repairedCount,
    skipped_count: skippedCount,
    cancelled,
    snapshot_ids: snapshotIds,
  };
}

export function listOrderingSnapshots(
  db: DatabaseSync,
  conversationId?: string,
  limit = 50
): OrderingRepairSnapshotSummary[] {
  ensureSnapshotsTableExists(db);
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  if (conversationId) {
    return db
      .prepare(
        `SELECT id, batch_id, conversation_id, conversation_title,
                previous_message_count, new_message_count, source_note, created_at, reverted_at
         FROM ordering_repair_snapshots
         WHERE conversation_id = ?
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(conversationId, safeLimit) as unknown as OrderingRepairSnapshotSummary[];
  }
  return db
    .prepare(
      `SELECT id, batch_id, conversation_id, conversation_title,
              previous_message_count, new_message_count, source_note, created_at, reverted_at
       FROM ordering_repair_snapshots
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .all(safeLimit) as unknown as OrderingRepairSnapshotSummary[];
}

export function undoOrderingRepair(
  db: DatabaseSync,
  params: { snapshotId?: string; batchId?: string; conversationId?: string }
): {
  ok: boolean;
  reverted_snapshots: number;
  restored_conversations: string[];
} {
  ensureSnapshotsTableExists(db);

  let targets: Array<{
    id: string;
    conversation_id: string;
    previous_order_json: string;
    previous_message_count: number;
  }> = [];

  if (params.snapshotId) {
    const row = db
      .prepare(
        `SELECT id, conversation_id, previous_order_json, previous_message_count
         FROM ordering_repair_snapshots
         WHERE id = ? AND reverted_at IS NULL`
      )
      .get(params.snapshotId) as
      | {
          id: string;
          conversation_id: string;
          previous_order_json: string;
          previous_message_count: number;
        }
      | undefined;
    if (row) targets = [row];
  } else if (params.batchId) {
    targets = db
      .prepare(
        `SELECT id, conversation_id, previous_order_json, previous_message_count
         FROM ordering_repair_snapshots
         WHERE batch_id = ? AND reverted_at IS NULL
         ORDER BY created_at DESC`
      )
      .all(params.batchId) as unknown as typeof targets;
  } else if (params.conversationId) {
    const row = db
      .prepare(
        `SELECT id, conversation_id, previous_order_json, previous_message_count
         FROM ordering_repair_snapshots
         WHERE conversation_id = ? AND reverted_at IS NULL
         ORDER BY created_at DESC
         LIMIT 1`
      )
      .get(params.conversationId) as
      | {
          id: string;
          conversation_id: string;
          previous_order_json: string;
          previous_message_count: number;
        }
      | undefined;
    if (row) targets = [row];
  }

  if (targets.length === 0) {
    throw new Error('No active ordering repair snapshot found to undo.');
  }

  const now = Date.now();
  const restoredConvs = new Set<string>();

  runTransaction(db, () => {
    const updMsg = db.prepare(
      `UPDATE messages
       SET sequence_order = ?, branch_index = ?, is_active_branch = ?
       WHERE id = ? AND conversation_id = ?`
    );
    const updConv = db.prepare('UPDATE conversations SET message_count = ? WHERE id = ?');
    const markSnap = db.prepare('UPDATE ordering_repair_snapshots SET reverted_at = ? WHERE id = ?');

    for (const snap of targets) {
      const prevRows = JSON.parse(snap.previous_order_json) as Array<{
        id: string;
        sequence_order: number;
        branch_index: number;
        is_active_branch: number;
      }>;
      for (const r of prevRows) {
        updMsg.run(r.sequence_order, r.branch_index, r.is_active_branch, r.id, snap.conversation_id);
      }
      updConv.run(snap.previous_message_count, snap.conversation_id);
      markSnap.run(now, snap.id);
      restoredConvs.add(snap.conversation_id);
    }
  });

  return {
    ok: true,
    reverted_snapshots: targets.length,
    restored_conversations: Array.from(restoredConvs),
  };
}

export function clearOrderingHistoryNotice(): void {
  // No-op helper for module symmetry
}

export function sanitizeTimestampDisplay(ts: number | null): string {
  if (ts == null) return 'Missing';
  const f = toOptionalMsTimestampFloat(ts);
  return f ? new Date(f).toISOString() : 'Missing';
}
