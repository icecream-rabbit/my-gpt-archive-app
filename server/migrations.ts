import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  copyFileSyncWithRetry,
  renameSyncWithRetry,
  unlinkSyncWithRetry,
} from './fsRetry.ts';

export type OrderingTimestampStatus =
  | 'reliable'
  | 'identical'
  | 'conversation_fallback'
  | 'missing';

export type OrderingResolutionSource = 'timestamp' | 'structure' | 'ambiguous';

export interface OrderedChatGptNode {
  nodeKey: string;
  externalMessageId: string;
  parentExternalId: string | null;
  branchIndex: number;
  isActiveBranch: 0 | 1;
  ownTimestampMs: number | null;
  timestampStatus: OrderingTimestampStatus;
  resolutionSource: OrderingResolutionSource;
  confidence: 'high' | 'medium' | 'uncertain';
  isAmbiguous: boolean;
}

export interface ChatGptOrderReconstructionResult {
  orderedNodes: OrderedChatGptNode[];
  currentNode: string | null;
  activeNodeCount: number;
  totalEdgeCount: number;
  ambiguousCount: number;
  hasDistinguishingTimestamps: boolean;
}

export function toOptionalMsTimestampFloat(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val < 1e12 ? val * 1000 : val;
  }
  if (typeof val === 'string' && val.trim()) {
    const trimmed = val.trim();
    const num = Number(trimmed);
    if (Number.isFinite(num) && trimmed.length >= 9) {
      return num < 1e12 ? num * 1000 : num;
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
}

export function toOptionalMsTimestampInt(val: unknown): number | null {
  const ms = toOptionalMsTimestampFloat(val);
  return ms !== null ? Math.round(ms) : null;
}

export function toMsTimestamp(val: unknown, fallback: number): number {
  const ms = toOptionalMsTimestampFloat(val);
  return ms !== null ? Math.round(ms) : fallback;
}

/**
 * Reconstructs chronological + topological message ordering from a ChatGPT Export
 * `mapping` object without forcing Role alternation and without merging branches.
 * Priority 1: Reliable distinguishing per-message timestamps
 * Priority 2: Export parent/children tree structure & current_node
 * Flags genuinely ambiguous nodes when neither reliable timestamps nor structure suffice.
 */
export function reconstructChatGptNodeOrder(
  raw: Record<string, unknown>
): ChatGptOrderReconstructionResult {
  const mapping = (
    raw.mapping && typeof raw.mapping === 'object' ? raw.mapping : {}
  ) as Record<string, Record<string, unknown> | undefined>;

  const allKeys = Object.keys(mapping);
  if (allKeys.length === 0) {
    return {
      orderedNodes: [],
      currentNode: typeof raw.current_node === 'string' ? raw.current_node : null,
      activeNodeCount: 0,
      totalEdgeCount: 0,
      ambiguousCount: 0,
      hasDistinguishingTimestamps: false,
    };
  }

  const mappingIndex = new Map<string, number>();
  const aliasToKey = new Map<string, string>();

  allKeys.forEach((key, idx) => {
    mappingIndex.set(key, idx);
    aliasToKey.set(key, key);
  });

  for (const key of allKeys) {
    const node = mapping[key];
    if (!node || typeof node !== 'object') continue;
    if (typeof node.id === 'string' && node.id.trim() && !aliasToKey.has(node.id)) {
      aliasToKey.set(node.id, key);
    }
    const msg = node.message as Record<string, unknown> | null | undefined;
    if (msg && typeof msg === 'object' && typeof msg.id === 'string' && msg.id.trim()) {
      if (!aliasToKey.has(msg.id)) {
        aliasToKey.set(msg.id, key);
      }
    }
  }

  const resolveKey = (id: unknown): string | null => {
    if (typeof id !== 'string') return null;
    const trimmed = id.trim();
    if (!trimmed) return null;
    return aliasToKey.get(trimmed) ?? null;
  };

  const parentOf = new Map<string, string | null>();
  const rawParentOf = new Map<string, string | null>();
  const hasDanglingParent = new Set<string>();
  const childrenOf = new Map<string, string[]>();
  const childrenSetOf = new Map<string, Set<string>>();
  const declaredChildOrder = new Map<string, Map<string, number>>();
  const ownTs = new Map<string, number | null>();
  const hasMessage = new Map<string, boolean>();
  const roleMap = new Map<string, string>();

  const rawOwnTs = new Map<string, number | null>();
  for (const key of allKeys) {
    childrenOf.set(key, []);
    childrenSetOf.set(key, new Set<string>());
    declaredChildOrder.set(key, new Map<string, number>());

    const node = mapping[key];
    const pRaw =
      typeof node?.parent === 'string' && node.parent.trim() ? node.parent.trim() : null;
    rawParentOf.set(key, pRaw);

    const pKey = pRaw ? resolveKey(pRaw) : null;
    if (pKey && pKey !== key) {
      parentOf.set(key, pKey);
    } else {
      parentOf.set(key, null);
      if (pRaw && !pKey) {
        hasDanglingParent.add(key);
      }
    }

    const msg = node?.message as Record<string, unknown> | null | undefined;
    const validMsg = Boolean(msg && typeof msg === 'object');
    hasMessage.set(key, validMsg);
    if (validMsg && msg) {
      rawOwnTs.set(key, msg.create_time != null ? toOptionalMsTimestampFloat(msg.create_time) : null);
      const author = msg.author as Record<string, unknown> | undefined;
      const roleStr = typeof author?.role === 'string' ? author.role.trim().toLowerCase() : '';
      roleMap.set(key, roleStr);
    } else {
      rawOwnTs.set(key, null);
      roleMap.set(key, '');
    }
  }

  // Detect identical / conversation-level fallback timestamps across message-bearing nodes
  const convCreatedMs = toOptionalMsTimestampFloat(raw.create_time);
  const convUpdatedMs = toOptionalMsTimestampFloat(raw.update_time);
  const messageNodeKeys = allKeys.filter((k) => hasMessage.get(k));
  const tsFrequency = new Map<number, number>();
  for (const key of messageNodeKeys) {
    const t = rawOwnTs.get(key);
    if (t !== null && t !== undefined) {
      const bucket = Math.round(t);
      tsFrequency.set(bucket, (tsFrequency.get(bucket) || 0) + 1);
    }
  }
  const distinctTsBuckets = tsFrequency.size;
  const allMatchConvLevel =
    messageNodeKeys.length > 1 &&
    messageNodeKeys.every((k) => {
      const t = rawOwnTs.get(k);
      if (t === null || t === undefined) return false;
      return (
        (convCreatedMs !== null && Math.abs(t - convCreatedMs) <= 1) ||
        (convUpdatedMs !== null && Math.abs(t - convUpdatedMs) <= 1)
      );
    });
  const allNonNullIdentical =
    messageNodeKeys.length > 1 && tsFrequency.size === 1 && Array.from(tsFrequency.values())[0] > 1;
  const hasDistinguishingTimestamps =
    distinctTsBuckets >= 2 && !allMatchConvLevel && !allNonNullIdentical;

  const nodeTimestampStatus = new Map<string, OrderingTimestampStatus>();
  for (const key of allKeys) {
    const t = rawOwnTs.get(key) ?? null;
    if (t === null) {
      ownTs.set(key, null);
      nodeTimestampStatus.set(key, 'missing');
    } else if (allMatchConvLevel) {
      ownTs.set(key, null);
      nodeTimestampStatus.set(key, 'conversation_fallback');
    } else if (allNonNullIdentical || (tsFrequency.get(Math.round(t)) || 0) > 1) {
      // Keep timestamp if overall conversation has multiple distinct values, but note duplicate/identical
      ownTs.set(key, allNonNullIdentical ? null : t);
      nodeTimestampStatus.set(key, 'identical');
    } else {
      ownTs.set(key, t);
      nodeTimestampStatus.set(key, 'reliable');
    }
  }

  // Pass 1: Collect edges declared in `node.children` (preserving explicit sibling indices)
  for (const key of allKeys) {
    const node = mapping[key];
    if (!node || !Array.isArray(node.children)) continue;
    const list = childrenOf.get(key)!;
    const set = childrenSetOf.get(key)!;
    const orderMap = declaredChildOrder.get(key)!;

    node.children.forEach((rawChild, childIdx) => {
      const childKey = resolveKey(rawChild);
      if (!childKey || childKey === key) return;
      if (!set.has(childKey)) {
        set.add(childKey);
        list.push(childKey);
        orderMap.set(childKey, childIdx);
      }
      if (parentOf.get(childKey) === null) {
        parentOf.set(childKey, key);
        hasDanglingParent.delete(childKey);
      }
    });
  }

  // Pass 2: Reconstruct missing parent -> children edges from `node.parent`
  for (const key of allKeys) {
    const pKey = parentOf.get(key);
    if (!pKey || pKey === key) continue;
    const set = childrenSetOf.get(pKey)!;
    if (!set.has(key)) {
      set.add(key);
      childrenOf.get(pKey)!.push(key);
    }
  }

  // Build cycle-free forest (`acyclicChildrenOf`, `acyclicParentOf`, `roots`)
  const acyclicChildrenOf = new Map<string, string[]>();
  const acyclicParentOf = new Map<string, string | null>();
  for (const key of allKeys) {
    acyclicChildrenOf.set(key, []);
    acyclicParentOf.set(key, null);
  }

  const naturalRoots = allKeys.filter((k) => parentOf.get(k) === null);
  const forestVisited = new Set<string>();
  const roots: string[] = [];

  const exploreFromRoot = (seed: string) => {
    if (forestVisited.has(seed)) return;
    roots.push(seed);
    const stack: string[] = [seed];
    forestVisited.add(seed);

    while (stack.length > 0) {
      const curr = stack.pop()!;
      const rawChildren = childrenOf.get(curr) || [];
      const accepted: string[] = [];
      for (const ch of rawChildren) {
        if (!forestVisited.has(ch)) {
          forestVisited.add(ch);
          acyclicParentOf.set(ch, curr);
          accepted.push(ch);
        }
      }
      acyclicChildrenOf.set(curr, accepted);
      for (let i = accepted.length - 1; i >= 0; i--) {
        stack.push(accepted[i]);
      }
    }
  };

  for (const seed of naturalRoots) {
    exploreFromRoot(seed);
  }

  if (forestVisited.size < allKeys.length) {
    const unvisited = allKeys
      .filter((k) => !forestVisited.has(k))
      .sort((a, b) => {
        const ta = ownTs.get(a);
        const tb = ownTs.get(b);
        if (ta !== null && ta !== undefined && tb !== null && tb !== undefined && ta !== tb) {
          return ta - tb;
        }
        if ((ta != null) !== (tb != null)) return ta != null ? -1 : 1;
        return (mappingIndex.get(a) ?? 0) - (mappingIndex.get(b) ?? 0);
      });
    for (const seed of unvisited) {
      exploreFromRoot(seed);
    }
  }

  // Iterative post-order over the forest to compute subtree min/max timestamps & depths
  const postOrder: string[] = [];
  const depthMap = new Map<string, number>();
  for (const root of roots) {
    const stack: Array<{ key: string; expanded: boolean; depth: number }> = [
      { key: root, expanded: false, depth: 0 },
    ];
    while (stack.length > 0) {
      const item = stack.pop()!;
      if (item.expanded) {
        postOrder.push(item.key);
        continue;
      }
      depthMap.set(item.key, item.depth);
      stack.push({ key: item.key, expanded: true, depth: item.depth });
      const chs = acyclicChildrenOf.get(item.key) || [];
      for (let i = chs.length - 1; i >= 0; i--) {
        stack.push({ key: chs[i], expanded: false, depth: item.depth + 1 });
      }
    }
  }

  const subtreeMinTs = new Map<string, number | null>();
  const subtreeMaxTs = new Map<string, number | null>();
  for (const key of postOrder) {
    let minT = ownTs.get(key) ?? null;
    let maxT = ownTs.get(key) ?? null;
    for (const ch of acyclicChildrenOf.get(key) || []) {
      const cMin = subtreeMinTs.get(ch) ?? null;
      const cMax = subtreeMaxTs.get(ch) ?? null;
      if (cMin !== null && (minT === null || cMin < minT)) minT = cMin;
      if (cMax !== null && (maxT === null || cMax > maxT)) maxT = cMax;
    }
    subtreeMinTs.set(key, minT);
    subtreeMaxTs.set(key, maxT);
  }

  const effectiveTs = (key: string): number | null => ownTs.get(key) ?? subtreeMinTs.get(key) ?? null;

  const compareNodes = (a: string, b: string, parentKey: string | null): number => {
    const ta = effectiveTs(a);
    const tb = effectiveTs(b);
    if (ta !== null && tb !== null && ta !== tb) {
      return ta - tb;
    }
    if ((ta !== null) !== (tb !== null)) {
      return ta !== null ? -1 : 1;
    }
    if (parentKey) {
      const orderMap = declaredChildOrder.get(parentKey);
      const oa = orderMap?.get(a) ?? Number.MAX_SAFE_INTEGER;
      const ob = orderMap?.get(b) ?? Number.MAX_SAFE_INTEGER;
      if (oa !== ob) return oa - ob;
    }
    return (mappingIndex.get(a) ?? 0) - (mappingIndex.get(b) ?? 0);
  };

  roots.sort((a, b) => compareNodes(a, b, null));
  for (const key of allKeys) {
    const chs = acyclicChildrenOf.get(key);
    if (chs && chs.length > 1) {
      chs.sort((a, b) => compareNodes(a, b, key));
    }
  }

  let totalEdgeCount = 0;
  for (const key of allKeys) {
    totalEdgeCount += (acyclicChildrenOf.get(key) || []).length;
  }

  const componentRootOf = new Map<string, string>();
  for (const root of roots) {
    const stack = [root];
    while (stack.length > 0) {
      const curr = stack.pop()!;
      componentRootOf.set(curr, root);
      const chs = acyclicChildrenOf.get(curr) || [];
      for (let i = chs.length - 1; i >= 0; i--) {
        stack.push(chs[i]);
      }
    }
  }

  const explicitCurrentKey = resolveKey(raw.current_node);
  const activeNodeIds = new Set<string>();

  const pickBestLeafInComponent = (compRoot: string): string => {
    let bestKey = compRoot;
    let bestScore = {
      hasMsg: hasMessage.get(compRoot) ? 1 : 0,
      ts: effectiveTs(compRoot) ?? subtreeMaxTs.get(compRoot) ?? -Infinity,
      depth: depthMap.get(compRoot) ?? 0,
      mapIdx: mappingIndex.get(compRoot) ?? 0,
    };

    const stack = [compRoot];
    while (stack.length > 0) {
      const curr = stack.pop()!;
      const chs = acyclicChildrenOf.get(curr) || [];
      if (chs.length === 0) {
        const candidate = {
          hasMsg: hasMessage.get(curr) ? 1 : 0,
          ts: effectiveTs(curr) ?? subtreeMaxTs.get(curr) ?? -Infinity,
          depth: depthMap.get(curr) ?? 0,
          mapIdx: mappingIndex.get(curr) ?? 0,
        };
        const isBetter =
          candidate.hasMsg !== bestScore.hasMsg
            ? candidate.hasMsg > bestScore.hasMsg
            : candidate.ts !== bestScore.ts
            ? candidate.ts > bestScore.ts
            : candidate.depth !== bestScore.depth
            ? candidate.depth > bestScore.depth
            : candidate.mapIdx > bestScore.mapIdx;
        if (isBetter) {
          bestKey = curr;
          bestScore = candidate;
        }
      } else {
        for (let i = chs.length - 1; i >= 0; i--) {
          stack.push(chs[i]);
        }
      }
    }
    return bestKey;
  };

  const traceAncestorsToRoot = (leafKey: string): string[] => {
    const pathList: string[] = [];
    const seen = new Set<string>();
    let curr: string | null = leafKey;
    while (curr && !seen.has(curr)) {
      seen.add(curr);
      pathList.push(curr);
      curr = acyclicParentOf.get(curr) ?? null;
    }
    pathList.reverse();
    return pathList;
  };

  if (totalEdgeCount === 0) {
    for (const key of allKeys) {
      activeNodeIds.add(key);
    }
  } else {
    let activeLeafKey = explicitCurrentKey;
    if (!activeLeafKey) {
      let bestLeaf = roots[0];
      let bestLeafScore = {
        hasMsg: -1,
        ts: -Infinity,
        depth: -1,
        mapIdx: -1,
      };
      for (const r of roots) {
        const leaf = pickBestLeafInComponent(r);
        const candidate = {
          hasMsg: hasMessage.get(leaf) ? 1 : 0,
          ts: effectiveTs(leaf) ?? subtreeMaxTs.get(leaf) ?? -Infinity,
          depth: depthMap.get(leaf) ?? 0,
          mapIdx: mappingIndex.get(leaf) ?? 0,
        };
        const isBetter =
          candidate.hasMsg !== bestLeafScore.hasMsg
            ? candidate.hasMsg > bestLeafScore.hasMsg
            : candidate.ts !== bestLeafScore.ts
            ? candidate.ts > bestLeafScore.ts
            : candidate.depth !== bestLeafScore.depth
            ? candidate.depth > bestLeafScore.depth
            : candidate.mapIdx > bestLeafScore.mapIdx;
        if (isBetter) {
          bestLeaf = leaf;
          bestLeafScore = candidate;
        }
      }
      activeLeafKey = bestLeaf;
    }

    const primaryPath = traceAncestorsToRoot(activeLeafKey);
    for (const k of primaryPath) activeNodeIds.add(k);

    const activeCompRoot = componentRootOf.get(activeLeafKey) ?? primaryPath[0];
    const activeRootRole = roleMap.get(activeCompRoot) || '';
    const activeRootLooksFragment =
      hasDanglingParent.has(activeCompRoot) ||
      (hasMessage.get(activeCompRoot) === true &&
        (activeRootRole === 'assistant' ||
          activeRootRole === 'model' ||
          activeRootRole === 'tool' ||
          activeRootRole === 'function'));

    if (roots.length > 1) {
      const activeRootIdx = roots.indexOf(activeCompRoot);
      const activeMinTs = subtreeMinTs.get(activeCompRoot) ?? null;

      let thresholdTs = activeMinTs;
      let allowStitchBefore = activeRootLooksFragment;

      for (let i = activeRootIdx - 1; i >= 0; i--) {
        const compRoot = roots[i];
        const compMaxTs = subtreeMaxTs.get(compRoot) ?? null;
        const compMinTs = subtreeMinTs.get(compRoot) ?? null;
        const precedesActive =
          compMaxTs === null || thresholdTs === null || compMaxTs <= thresholdTs;

        const compLooksFragment = hasDanglingParent.has(compRoot);
        if ((allowStitchBefore || compLooksFragment) && precedesActive) {
          const leaf = pickBestLeafInComponent(compRoot);
          for (const k of traceAncestorsToRoot(leaf)) {
            activeNodeIds.add(k);
          }
          if (compMinTs !== null && (thresholdTs === null || compMinTs < thresholdTs)) {
            thresholdTs = compMinTs;
          }
          allowStitchBefore = hasDanglingParent.has(compRoot);
        }
      }

      for (let i = activeRootIdx + 1; i < roots.length; i++) {
        const compRoot = roots[i];
        const compRole = roleMap.get(compRoot) || '';
        const compIsDanglingFragment =
          hasDanglingParent.has(compRoot) ||
          (hasMessage.get(compRoot) === true &&
            (compRole === 'assistant' ||
              compRole === 'model' ||
              compRole === 'tool' ||
              compRole === 'function'));
        if (compIsDanglingFragment) {
          const leaf = pickBestLeafInComponent(compRoot);
          for (const k of traceAncestorsToRoot(leaf)) {
            activeNodeIds.add(k);
          }
        }
      }
    }
  }

  const rootsWithMessages = roots.filter(
    (r) => hasMessage.get(r) || (subtreeMinTs.get(r) !== null) || (acyclicChildrenOf.get(r) || []).length > 0
  );

  // If this is a flat/corrupted edge case where parent->child edges strongly contradict
  // complete distinct timestamps on a non-branching conversation, Priority 1 wins cleanly.
  const hasAnyBranching = Array.from(acyclicChildrenOf.values()).some((chs) => chs.length > 1);
  const allMessagesHaveDistinctTs =
    messageNodeKeys.length >= 2 &&
    hasDistinguishingTimestamps &&
    messageNodeKeys.every((k) => nodeTimestampStatus.get(k) === 'reliable');

  let contradictoryParentChildCount = 0;
  if (!hasAnyBranching && allMessagesHaveDistinctTs) {
    for (const key of messageNodeKeys) {
      const p = acyclicParentOf.get(key);
      if (p && hasMessage.get(p)) {
        const pt = ownTs.get(p);
        const ct = ownTs.get(key);
        if (pt !== null && pt !== undefined && ct !== null && ct !== undefined && ct < pt - 5000) {
          contradictoryParentChildCount++;
        }
      }
    }
  }

  const orderedNodes: OrderedChatGptNode[] = [];
  let ambiguousCount = 0;

  if (!hasAnyBranching && allMessagesHaveDistinctTs && contradictoryParentChildCount > 0) {
    // Priority 1 pure chronological override when unbranched parent links contradict reliable timestamps
    const sortedMsgs = [...messageNodeKeys].sort((a, b) => {
      const ta = ownTs.get(a) ?? 0;
      const tb = ownTs.get(b) ?? 0;
      if (ta !== tb) return ta - tb;
      return (mappingIndex.get(a) ?? 0) - (mappingIndex.get(b) ?? 0);
    });
    for (const key of sortedMsgs) {
      const node = mapping[key];
      const msg = node?.message as Record<string, unknown> | null | undefined;
      const externalMsgId =
        msg && typeof msg === 'object' && typeof msg.id === 'string' && msg.id.trim()
          ? msg.id
          : key;
      orderedNodes.push({
        nodeKey: key,
        externalMessageId: externalMsgId,
        parentExternalId: rawParentOf.get(key) ?? null,
        branchIndex: 0,
        isActiveBranch: 1,
        ownTimestampMs: rawOwnTs.get(key) !== null && rawOwnTs.get(key) !== undefined ? Math.round(rawOwnTs.get(key)!) : null,
        timestampStatus: nodeTimestampStatus.get(key) || 'reliable',
        resolutionSource: 'timestamp',
        confidence: 'high',
        isAmbiguous: false,
      });
    }
    return {
      orderedNodes,
      currentNode: explicitCurrentKey ?? (typeof raw.current_node === 'string' ? raw.current_node : null),
      activeNodeCount: sortedMsgs.length,
      totalEdgeCount,
      ambiguousCount: 0,
      hasDistinguishingTimestamps,
    };
  }

  // Identify nodes whose position is genuinely ambiguous (neither reliable timestamps nor structure resolves order)
  const ambiguousRootComponents = new Set<string>();
  if (rootsWithMessages.length > 1) {
    for (const r of rootsWithMessages) {
      if (effectiveTs(r) === null) {
        ambiguousRootComponents.add(r);
      }
    }
    // If multiple roots share the exact same non-distinguishing timestamp
    const rootTsCounts = new Map<number, string[]>();
    for (const r of rootsWithMessages) {
      const t = effectiveTs(r);
      if (t !== null) {
        const b = Math.round(t);
        const list = rootTsCounts.get(b) || [];
        list.push(r);
        rootTsCounts.set(b, list);
      }
    }
    for (const [, tiedRoots] of rootTsCounts) {
      if (tiedRoots.length > 1) {
        for (const r of tiedRoots) ambiguousRootComponents.add(r);
      }
    }
  }

  const emitted = new Set<string>();
  const rootCount = roots.length;
  const dfsStack: Array<{ key: string; branchIndex: number; siblingOrderFromStructure: boolean }> = [];
  for (let i = rootCount - 1; i >= 0; i--) {
    dfsStack.push({
      key: roots[i],
      branchIndex: rootCount > 1 ? i : 0,
      siblingOrderFromStructure: rootCount === 1,
    });
  }

  while (dfsStack.length > 0) {
    const curr = dfsStack.pop()!;
    if (emitted.has(curr.key)) continue;
    emitted.add(curr.key);

    const node = mapping[curr.key];
    const msg = node?.message as Record<string, unknown> | null | undefined;
    const externalMsgId =
      msg && typeof msg === 'object' && typeof msg.id === 'string' && msg.id.trim()
        ? msg.id
        : curr.key;

    const tsStatus = nodeTimestampStatus.get(curr.key) || 'missing';
    const ownMs = rawOwnTs.get(curr.key);
    const compRoot = componentRootOf.get(curr.key) ?? curr.key;
    const isUnlinkedAmbiguous =
      hasMessage.get(curr.key) === true &&
      (ambiguousRootComponents.has(compRoot) ||
        (!curr.siblingOrderFromStructure && tsStatus !== 'reliable' && totalEdgeCount === 0 && messageNodeKeys.length > 1));

    let resolutionSource: OrderingResolutionSource = 'structure';
    let confidence: 'high' | 'medium' | 'uncertain' = 'high';
    if (isUnlinkedAmbiguous) {
      resolutionSource = 'ambiguous';
      confidence = 'uncertain';
      ambiguousCount++;
    } else if (tsStatus === 'reliable') {
      resolutionSource = 'timestamp';
      confidence = 'high';
    } else {
      resolutionSource = 'structure';
      confidence = totalEdgeCount > 0 ? 'high' : 'medium';
    }

    orderedNodes.push({
      nodeKey: curr.key,
      externalMessageId: externalMsgId,
      parentExternalId: rawParentOf.get(curr.key) ?? null,
      branchIndex: curr.branchIndex,
      isActiveBranch: activeNodeIds.has(curr.key) ? 1 : 0,
      ownTimestampMs: ownMs !== null && ownMs !== undefined ? Math.round(ownMs) : null,
      timestampStatus: tsStatus,
      resolutionSource,
      confidence,
      isAmbiguous: isUnlinkedAmbiguous,
    });

    const chs = acyclicChildrenOf.get(curr.key) || [];
    const parentDeclared = declaredChildOrder.get(curr.key);
    for (let i = chs.length - 1; i >= 0; i--) {
      const chKey = chs[i];
      if (!emitted.has(chKey)) {
        const hasExplicitSiblingIndex = chs.length <= 1 || Boolean(parentDeclared && parentDeclared.has(chKey));
        dfsStack.push({
          key: chKey,
          branchIndex: chs.length > 1 ? i : 0,
          siblingOrderFromStructure: hasExplicitSiblingIndex,
        });
      }
    }
  }

  return {
    orderedNodes,
    currentNode: explicitCurrentKey ?? (typeof raw.current_node === 'string' ? raw.current_node : null),
    activeNodeCount: activeNodeIds.size,
    totalEdgeCount,
    ambiguousCount,
    hasDistinguishingTimestamps,
  };
}

export function repairChatGptOrderingInDb(db: DatabaseSync): {
  checked: number;
  repairedConversations: number;
  updatedMessages: number;
} {
  const convTableExists = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='conversations'")
    .get();
  const msgTableExists = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='messages'")
    .get();
  if (!convTableExists || !msgTableExists) {
    return { checked: 0, repairedConversations: 0, updatedMessages: 0 };
  }

  const convCols = new Set(
    (db.prepare('PRAGMA table_info(conversations)').all() as Array<{ name: string }>).map(
      (c) => c.name
    )
  );
  const msgCols = new Set(
    (db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>).map(
      (c) => c.name
    )
  );

  const requiredConvCols = ['id', 'source', 'is_external', 'raw_json'];
  const requiredMsgCols = [
    'id',
    'conversation_id',
    'external_message_id',
    'branch_index',
    'is_active_branch',
    'sequence_order',
  ];

  if (
    requiredConvCols.some((c) => !convCols.has(c)) ||
    requiredMsgCols.some((c) => !msgCols.has(c))
  ) {
    return { checked: 0, repairedConversations: 0, updatedMessages: 0 };
  }

  const hasTrueMergedCol = convCols.has('is_true_merged');
  const hasMessageCountCol = convCols.has('message_count');

  const selectConvSql = `
    SELECT id, raw_json${hasMessageCountCol ? ', message_count' : ''}
    FROM conversations
    WHERE source = 'chatgpt'
      AND is_external = 1
      ${hasTrueMergedCol ? 'AND COALESCE(is_true_merged, 0) = 0' : ''}
      AND raw_json IS NOT NULL
  `;

  const candidates = db.prepare(selectConvSql).all() as Array<{
    id: string;
    raw_json: string;
    message_count?: number;
  }>;

  const selectMsgsStmt = db.prepare(
    `SELECT id, external_message_id, branch_index, is_active_branch, sequence_order
     FROM messages
     WHERE conversation_id = ?
     ORDER BY sequence_order ASC, rowid ASC`
  );
  const updateMsgStmt = db.prepare(
    `UPDATE messages
     SET sequence_order = ?, branch_index = ?, is_active_branch = ?
     WHERE id = ?`
  );
  const updateConvCountStmt = hasMessageCountCol
    ? db.prepare('UPDATE conversations SET message_count = ? WHERE id = ?')
    : null;

  let checked = 0;
  let repairedConversations = 0;
  let updatedMessages = 0;

  for (const conv of candidates) {
    checked++;
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(conv.raw_json);
    } catch {
      continue;
    }
    if (
      !parsedRaw ||
      typeof parsedRaw !== 'object' ||
      !(parsedRaw as Record<string, unknown>).mapping ||
      typeof (parsedRaw as Record<string, unknown>).mapping !== 'object'
    ) {
      continue;
    }

    const dbMsgs = selectMsgsStmt.all(conv.id) as Array<{
      id: string;
      external_message_id: string | null;
      branch_index: number;
      is_active_branch: number;
      sequence_order: number;
    }>;
    if (dbMsgs.length === 0) continue;

    const { orderedNodes } = reconstructChatGptNodeOrder(parsedRaw as Record<string, unknown>);
    if (orderedNodes.length === 0) continue;

    type NodeRank = {
      pos: number;
      branchIndex: number;
      isActiveBranch: 0 | 1;
    };
    const rankQueueByExtId = new Map<string, NodeRank[]>();
    orderedNodes.forEach((n, pos) => {
      const rank: NodeRank = {
        pos,
        branchIndex: n.branchIndex,
        isActiveBranch: n.isActiveBranch,
      };
      const extQueue = rankQueueByExtId.get(n.externalMessageId) || [];
      extQueue.push(rank);
      rankQueueByExtId.set(n.externalMessageId, extQueue);

      if (n.nodeKey !== n.externalMessageId) {
        const keyQueue = rankQueueByExtId.get(n.nodeKey) || [];
        keyQueue.push(rank);
        rankQueueByExtId.set(n.nodeKey, keyQueue);
      }
    });

    const matched: Array<{
      id: string;
      pos: number;
      nextBranch: number;
      nextActive: number;
      curSeq: number;
      curBranch: number;
      curActive: number;
    }> = [];
    const unmatched: Array<{
      id: string;
      curSeq: number;
      curBranch: number;
      curActive: number;
    }> = [];

    for (const m of dbMsgs) {
      const extId = m.external_message_id ? String(m.external_message_id) : '';
      const queue = extId ? rankQueueByExtId.get(extId) : undefined;
      const rank = queue && queue.length > 0 ? queue.shift() : undefined;
      if (rank) {
        matched.push({
          id: m.id,
          pos: rank.pos,
          nextBranch: rank.branchIndex,
          nextActive: rank.isActiveBranch,
          curSeq: Number(m.sequence_order || 0),
          curBranch: Number(m.branch_index || 0),
          curActive: Number(m.is_active_branch ?? 1),
        });
      } else {
        unmatched.push({
          id: m.id,
          curSeq: Number(m.sequence_order || 0),
          curBranch: Number(m.branch_index || 0),
          curActive: Number(m.is_active_branch ?? 1),
        });
      }
    }

    if (matched.length === 0) continue;

    matched.sort((a, b) => a.pos - b.pos);

    const finalPlan = [
      ...matched.map((item, idx) => ({
        id: item.id,
        nextSeq: idx,
        nextBranch: item.nextBranch,
        nextActive: item.nextActive,
        curSeq: item.curSeq,
        curBranch: item.curBranch,
        curActive: item.curActive,
      })),
      ...unmatched.map((item, idx) => ({
        id: item.id,
        nextSeq: matched.length + idx,
        nextBranch: item.curBranch,
        nextActive: item.curActive,
        curSeq: item.curSeq,
        curBranch: item.curBranch,
        curActive: item.curActive,
      })),
    ];

    const expectedActiveCount = finalPlan.filter((p) => p.nextActive === 1).length;
    let convChanged = false;

    for (const row of finalPlan) {
      if (
        row.nextSeq !== row.curSeq ||
        row.nextBranch !== row.curBranch ||
        row.nextActive !== row.curActive
      ) {
        updateMsgStmt.run(row.nextSeq, row.nextBranch, row.nextActive, row.id);
        updatedMessages++;
        convChanged = true;
      }
    }

    if (
      updateConvCountStmt &&
      Number(conv.message_count ?? -1) !== expectedActiveCount
    ) {
      updateConvCountStmt.run(expectedActiveCount, conv.id);
      convChanged = true;
    }

    if (convChanged) {
      repairedConversations++;
    }
  }

  return { checked, repairedConversations, updatedMessages };
}

export interface SchemaMigration {
  version: number;
  name: string;
  up: (db: DatabaseSync) => void;
}

export interface MigrationRunResult {
  dbPath: string;
  previousVersion: number;
  currentVersion: number;
  appliedVersions: number[];
  backupPath: string | null;
  verifiedQuickCheck: boolean;
}

export const LATEST_SCHEMA_VERSION = 6;

export const ARCHIVE_MIGRATIONS: SchemaMigration[] = [
  {
    version: 1,
    name: 'baseline_archive_schema',
    up: (_db) => {
      // Baseline schema is established idempotently by initSchema / CREATE TABLE IF NOT EXISTS.
    },
  },
  {
    version: 2,
    name: 'true_merge_and_updater_schema_tracking',
    up: (db) => {
      const hasConv = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='conversations'")
        .get();
      if (hasConv) {
        const convCols = new Set(
          (db.prepare('PRAGMA table_info(conversations)').all() as Array<{ name: string }>).map(
            (c) => c.name
          )
        );
        if (!convCols.has('merged_into_id')) {
          db.exec(
            'ALTER TABLE conversations ADD COLUMN merged_into_id TEXT REFERENCES conversations(id) ON DELETE SET NULL;'
          );
        }
        if (!convCols.has('is_true_merged')) {
          db.exec('ALTER TABLE conversations ADD COLUMN is_true_merged INTEGER NOT NULL DEFAULT 0;');
        }
        db.exec('CREATE INDEX IF NOT EXISTS idx_conversations_merged_into ON conversations(merged_into_id);');
      }

      const hasMsg = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='messages'")
        .get();
      if (hasMsg) {
        const msgCols = new Set(
          (db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>).map(
            (c) => c.name
          )
        );
        if (!msgCols.has('original_conversation_id')) {
          db.exec('ALTER TABLE messages ADD COLUMN original_conversation_id TEXT;');
        }
        if (!msgCols.has('original_conversation_title')) {
          db.exec('ALTER TABLE messages ADD COLUMN original_conversation_title TEXT;');
        }
        db.exec('CREATE INDEX IF NOT EXISTS idx_messages_orig_conv ON messages(original_conversation_id);');
      }
    },
  },
  {
    version: 3,
    name: 'ai_assistant_sessions_and_activity_log',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS assistant_sessions (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          permission_level TEXT NOT NULL DEFAULT 'suggest',
          provider TEXT NOT NULL DEFAULT 'ollama',
          scoped_project_ids_json TEXT NOT NULL DEFAULT '[]',
          scoped_conversation_ids_json TEXT NOT NULL DEFAULT '[]',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS assistant_messages (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES assistant_sessions(id) ON DELETE CASCADE,
          role TEXT NOT NULL,
          content TEXT NOT NULL DEFAULT '',
          activity_id TEXT,
          created_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_assistant_messages_session ON assistant_messages(session_id, created_at ASC);

        CREATE TABLE IF NOT EXISTS assistant_activities (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES assistant_sessions(id) ON DELETE CASCADE,
          user_instruction TEXT NOT NULL,
          ai_interpretation TEXT NOT NULL DEFAULT '',
          explanation TEXT NOT NULL DEFAULT '',
          permission_level TEXT NOT NULL,
          action_kind TEXT NOT NULL DEFAULT 'read_analysis',
          proposal_json TEXT NOT NULL DEFAULT '{}',
          status TEXT NOT NULL DEFAULT 'completed',
          requires_destructive_confirm INTEGER NOT NULL DEFAULT 0,
          actual_changes_json TEXT NOT NULL DEFAULT '[]',
          undo_snapshot_json TEXT NOT NULL DEFAULT 'null',
          undoable INTEGER NOT NULL DEFAULT 0,
          execution_result TEXT NOT NULL DEFAULT '',
          model_used TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_assistant_activities_session ON assistant_activities(session_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_assistant_activities_created ON assistant_activities(created_at DESC);
      `);
    },
  },
  {
    version: 4,
    name: 'sort_chat_jobs_persistence',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS sort_chat_jobs (
          job_id TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          provider TEXT NOT NULL,
          model_label TEXT,
          total INTEGER NOT NULL,
          processed INTEGER NOT NULL,
          suggested_count INTEGER NOT NULL,
          unchanged_count INTEGER NOT NULL,
          no_match_count INTEGER NOT NULL,
          error_count INTEGER NOT NULL,
          current_conversation_id TEXT,
          current_conversation_title TEXT,
          config_json TEXT NOT NULL,
          results_json TEXT NOT NULL,
          error TEXT,
          started_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          finished_at INTEGER
        );
      `);
    },
  },
  {
    version: 5,
    name: 'ordering_repair_snapshots_table',
    up: (db) => {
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
    },
  },
  {
    version: 6,
    name: 'sidebar_item_appearance_customisation',
    up: (db) => {
      const addColumnIfMissing = (table: string, column: string, definition: string) => {
        const columns = new Set(
          (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)
        );
        if (!columns.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
      };
      addColumnIfMissing('projects', 'icon', "TEXT NOT NULL DEFAULT 'Layers'");
      addColumnIfMissing('folders', 'color', "TEXT NOT NULL DEFAULT '#64748B'");
      addColumnIfMissing('folders', 'icon', "TEXT NOT NULL DEFAULT 'Folder'");
      addColumnIfMissing('tags', 'color', "TEXT NOT NULL DEFAULT '#A855F7'");
      addColumnIfMissing('tags', 'icon', "TEXT NOT NULL DEFAULT 'Tag'");
    },
  },
];

export function ensureMigrationsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL,
      checksum TEXT NOT NULL DEFAULT ''
    );
  `);
}

export function detectSchemaVersion(db: DatabaseSync): number {
  const hasMigTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
    .get();
  if (hasMigTable) {
    const row = db
      .prepare('SELECT COALESCE(MAX(version), 0) as v FROM schema_migrations')
      .get() as { v: number } | undefined;
    const tracked = Number(row?.v || 0);
    if (tracked > 0) return tracked;
  }

  const userVerRow = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  const userVer = Number(userVerRow?.user_version || 0);
  if (userVer > 0) return userVer;

  // Detect pre-existing archive DBs safely without assuming v0/empty
  const hasConv = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='conversations'")
    .get();
  return hasConv ? 1 : 0;
}

export function recordMigrationRow(db: DatabaseSync, version: number, name: string): void {
  ensureMigrationsTable(db);
  const checksum = crypto.createHash('sha256').update(`${version}:${name}`).digest('hex').slice(0, 16);
  db.prepare(
    'INSERT OR IGNORE INTO schema_migrations (version, name, applied_at, checksum) VALUES (?, ?, ?, ?)'
  ).run(version, name, Date.now(), checksum);
  db.exec(`PRAGMA user_version = ${Math.max(0, Math.floor(version))};`);
}

/**
 * Called during normal database initialization inside server/db.ts.
 * Applies all pending additive migrations safely inside transactions without deleting data.
 */
export function applyMigrationsOnOpen(
  db: DatabaseSync,
  migrations: SchemaMigration[] = ARCHIVE_MIGRATIONS
): number[] {
  ensureMigrationsTable(db);
  const current = detectSchemaVersion(db);
  const appliedRows = db.prepare('SELECT version FROM schema_migrations').all() as Array<{
    version: number;
  }>;
  const appliedSet = new Set(appliedRows.map((r) => Number(r.version)));

  // If DB already existed at v1 before schema_migrations existed, seed v1 cleanly
  if (current >= 1 && !appliedSet.has(1)) {
    recordMigrationRow(db, 1, 'baseline_archive_schema');
    appliedSet.add(1);
  }

  const ordered = [...migrations].sort((a, b) => a.version - b.version);
  const newlyApplied: number[] = [];

  for (const mig of ordered) {
    if (appliedSet.has(mig.version)) continue;
    db.exec('BEGIN IMMEDIATE;');
    try {
      mig.up(db);
      recordMigrationRow(db, mig.version, mig.name);
      db.exec('COMMIT;');
      appliedSet.add(mig.version);
      newlyApplied.push(mig.version);
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  return newlyApplied;
}

function snapshotRowCounts(db: DatabaseSync): {
  conversations: number;
  messages: number;
  settings: number;
} {
  const countTable = (table: string): number => {
    const exists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
      .get(table);
    if (!exists) return 0;
    const row = db.prepare(`SELECT COUNT(*) as c FROM ${table}`).get() as { c: number } | undefined;
    return Number(row?.c || 0);
  };
  return {
    conversations: countTable('conversations'),
    messages: countTable('messages'),
    settings: countTable('settings'),
  };
}

export function verifySqliteQuickCheck(dbPath: string): void {
  const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const quickRow = verifyDb.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined;
    const quickValue = quickRow ? String(Object.values(quickRow)[0] || '') : '';
    if (quickValue.toLowerCase() !== 'ok') {
      throw new Error(`SQLite quick_check failed for ${path.basename(dbPath)} (${quickValue || 'empty'}).`);
    }
  } finally {
    verifyDb.close();
  }
}

export function createConsistentSqliteBackup(dbPath: string, backupFilePath: string): void {
  const dir = path.dirname(backupFilePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  // Checkpoint WAL before copying so the single .sqlite file contains 100% of committed data
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    db.close();
  }

  copyFileSyncWithRetry(dbPath, backupFilePath);
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${dbPath}${suffix}`;
    if (fs.existsSync(sidecar)) {
      copyFileSyncWithRetry(sidecar, `${backupFilePath}${suffix}`);
    }
  }

  verifySqliteQuickCheck(backupFilePath);
}

export function restoreSqliteFromBackup(backupFilePath: string, dbPath: string): void {
  if (!fs.existsSync(backupFilePath)) {
    throw new Error(`Backup database file is missing: ${backupFilePath}`);
  }
  verifySqliteQuickCheck(backupFilePath);

  const tmpTarget = `${dbPath}.restore-tmp-${process.pid}-${Date.now()}`;
  copyFileSyncWithRetry(backupFilePath, tmpTarget);

  for (const suffix of ['-wal', '-shm']) {
    const targetSidecar = `${dbPath}${suffix}`;
    if (fs.existsSync(targetSidecar)) {
      unlinkSyncWithRetry(targetSidecar);
      if (fs.existsSync(targetSidecar)) {
        throw new Error(`Unable to clear stale SQLite sidecar before restore: ${targetSidecar}`);
      }
    }
  }

  renameSyncWithRetry(tmpTarget, dbPath);
  for (const suffix of ['-wal', '-shm']) {
    const backupSidecar = `${backupFilePath}${suffix}`;
    if (fs.existsSync(backupSidecar)) {
      copyFileSyncWithRetry(backupSidecar, `${dbPath}${suffix}`);
    }
  }
}

/**
 * Runs controlled migrations against a standalone SQLite database file with
 * automatic pre-migration backup, integrity verification, and atomic rollback on error.
 */
export function runDatabaseMigrationsSafely(params: {
  dbPath: string;
  backupDir: string;
  migrations?: SchemaMigration[];
}): MigrationRunResult {
  const { dbPath, backupDir, migrations = ARCHIVE_MIGRATIONS } = params;
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Database file does not exist: ${dbPath}`);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupFilePath = path.join(backupDir, `${path.basename(dbPath, '.sqlite')}-${stamp}.sqlite`);
  createConsistentSqliteBackup(dbPath, backupFilePath);

  let previousVersion = 0;
  let preCounts = { conversations: 0, messages: 0, settings: 0 };

  const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    previousVersion = detectSchemaVersion(inspectDb);
    preCounts = snapshotRowCounts(inspectDb);
  } finally {
    inspectDb.close();
  }

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA foreign_keys = ON;');

    const appliedVersions = applyMigrationsOnOpen(db, migrations);

    const quickRow = db.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined;
    const quickValue = quickRow ? String(Object.values(quickRow)[0] || '') : '';
    if (quickValue.toLowerCase() !== 'ok') {
      throw new Error(`SQLite integrity check failed after migration (${quickValue}).`);
    }

    const postCounts = snapshotRowCounts(db);
    if (
      postCounts.conversations < preCounts.conversations ||
      postCounts.messages < preCounts.messages ||
      postCounts.settings < preCounts.settings
    ) {
      throw new Error('Post-migration verification detected unexpected record count reduction.');
    }

    const currentVersion = detectSchemaVersion(db);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    db.close();
    db = null;

    return {
      dbPath,
      previousVersion,
      currentVersion,
      appliedVersions,
      backupPath: backupFilePath,
      verifiedQuickCheck: true,
    };
  } catch (err) {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
    restoreSqliteFromBackup(backupFilePath, dbPath);
    throw err;
  }
}
