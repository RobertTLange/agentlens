import type { NormalizedEvent, SessionActivityStatus, TraceSummary } from "@agentlens/contracts";

export interface SubagentRollup {
  totalSubagents: number;
  runningSubagents: number;
  waitingSubagents: number;
  effectiveStatus: SessionActivityStatus;
  effectiveLastTs: number;
  combinedCostUsd: number | null;
  subagentsCostUsd: number | null;
  errorCount: number;
}

export interface SessionTreeNode {
  trace: TraceSummary;
  depth: number;
  parentId: string | null;
  children: SessionTreeNode[];
  rollup: SubagentRollup;
}

export interface SessionTreeForest {
  roots: SessionTreeNode[];
  byId: Map<string, SessionTreeNode>;
  childrenByParentId: Map<string, SessionTreeNode[]>;
  parentById: Map<string, TraceSummary>;
}

const SUBAGENT_TOOL_NAMES = new Set([
  "agent",
  "task",
  "invoke_subagent",
  "spawn_agent",
  "spawn_subagent",
  "spawn_sub_agent",
  "run_subagent",
  "run_sub_agent",
  "subagent",
]);

function traceActivityTs(trace: TraceSummary): number {
  return trace.lastEventTs ?? trace.mtimeMs ?? 0;
}

function mergeActivityStatus(
  base: SessionActivityStatus,
  runningSubagents: number,
  waitingSubagents: number,
): SessionActivityStatus {
  if (base === "running" || runningSubagents > 0) return "running";
  if (base === "waiting_input" || waitingSubagents > 0) return "waiting_input";
  return base;
}

function computeRollup(trace: TraceSummary, children: SessionTreeNode[]): SubagentRollup {
  let totalSubagents = 0;
  let runningSubagents = 0;
  let waitingSubagents = 0;
  let effectiveLastTs = traceActivityTs(trace);
  let subagentsCostSum = 0;
  let hasSubagentCost = false;
  let errorCount = trace.errorCount;

  for (const child of children) {
    totalSubagents += 1 + child.rollup.totalSubagents;
    runningSubagents += (child.trace.activityStatus === "running" ? 1 : 0) + child.rollup.runningSubagents;
    waitingSubagents += (child.trace.activityStatus === "waiting_input" ? 1 : 0) + child.rollup.waitingSubagents;
    if (child.rollup.effectiveLastTs > effectiveLastTs) {
      effectiveLastTs = child.rollup.effectiveLastTs;
    }
    if (child.rollup.combinedCostUsd !== null) {
      subagentsCostSum += child.rollup.combinedCostUsd;
      hasSubagentCost = true;
    }
    errorCount += child.rollup.errorCount;
  }

  const ownCost =
    typeof trace.costEstimateUsd === "number" && Number.isFinite(trace.costEstimateUsd) && trace.costEstimateUsd >= 0
      ? trace.costEstimateUsd
      : null;
  const subagentsCostUsd = hasSubagentCost ? Number(subagentsCostSum.toFixed(6)) : null;
  const combinedCostUsd =
    ownCost !== null || subagentsCostUsd !== null
      ? Number(((ownCost ?? 0) + (subagentsCostUsd ?? 0)).toFixed(6))
      : null;

  return {
    totalSubagents,
    runningSubagents,
    waitingSubagents,
    effectiveStatus: mergeActivityStatus(trace.activityStatus, runningSubagents, waitingSubagents),
    effectiveLastTs,
    combinedCostUsd,
    subagentsCostUsd,
    errorCount,
  };
}

function sortNodesDescending(nodes: SessionTreeNode[]): SessionTreeNode[] {
  return [...nodes].sort(
    (a, b) => b.rollup.effectiveLastTs - a.rollup.effectiveLastTs || a.trace.id.localeCompare(b.trace.id),
  );
}

export function buildSessionTree(traces: TraceSummary[]): SessionTreeForest {
  const traceById = new Map<string, TraceSummary>();
  for (const trace of traces) {
    traceById.set(trace.id, trace);
  }

  const rawChildrenByParent = new Map<string, TraceSummary[]>();
  const validParentById = new Map<string, string>();
  for (const trace of traces) {
    const parentId = trace.parentTraceId;
    if (!parentId || parentId === trace.id || !traceById.has(parentId)) continue;
    // Guard against accidental cycles
    const visited = new Set<string>([trace.id]);
    let cursor: string | undefined = parentId;
    let cyclic = false;
    while (cursor) {
      if (visited.has(cursor)) {
        cyclic = true;
        break;
      }
      visited.add(cursor);
      const parentTrace = traceById.get(cursor);
      cursor = parentTrace?.parentTraceId;
    }
    if (cyclic) continue;
    validParentById.set(trace.id, parentId);
    const list = rawChildrenByParent.get(parentId);
    if (list) list.push(trace);
    else rawChildrenByParent.set(parentId, [trace]);
  }

  const byId = new Map<string, SessionTreeNode>();
  const childrenByParentId = new Map<string, SessionTreeNode[]>();
  const parentById = new Map<string, TraceSummary>();

  const buildNode = (trace: TraceSummary, depth: number, parentId: string | null): SessionTreeNode => {
    const rawChildren = rawChildrenByParent.get(trace.id) ?? [];
    const childNodes = sortNodesDescending(rawChildren.map((child) => buildNode(child, depth + 1, trace.id)));
    const rollup = computeRollup(trace, childNodes);
    const node: SessionTreeNode = {
      trace,
      depth,
      parentId,
      children: childNodes,
      rollup,
    };
    byId.set(trace.id, node);
    if (childNodes.length > 0) {
      childrenByParentId.set(trace.id, childNodes);
    }
    if (parentId) {
      const parentTrace = traceById.get(parentId);
      if (parentTrace) parentById.set(trace.id, parentTrace);
    }
    return node;
  };

  const rootTraces = traces.filter((trace) => !validParentById.has(trace.id));
  const roots = sortNodesDescending(rootTraces.map((trace) => buildNode(trace, 0, null)));
  return { roots, byId, childrenByParentId, parentById };
}

export function filterSessionTree(
  roots: SessionTreeNode[],
  predicate: (trace: TraceSummary, rollup: SubagentRollup) => boolean,
  options?: { pruneUnmatchedChildren?: "when_status_filtered" | "never" },
): { roots: SessionTreeNode[]; autoExpandedIds: Set<string> } {
  const autoExpandedIds = new Set<string>();
  const pruneUnmatched = options?.pruneUnmatchedChildren === "when_status_filtered";

  const filterNode = (node: SessionTreeNode): SessionTreeNode | null => {
    const ownMatches = predicate(node.trace, node.rollup);
    const matchedChildren: SessionTreeNode[] = [];
    for (const child of node.children) {
      const filteredChild = filterNode(child);
      if (filteredChild) matchedChildren.push(filteredChild);
    }
    if (matchedChildren.length > 0) {
      autoExpandedIds.add(node.trace.id);
      return {
        ...node,
        children: ownMatches && !pruneUnmatched ? node.children : matchedChildren,
      };
    }
    if (ownMatches) {
      return pruneUnmatched ? { ...node, children: [] } : node;
    }
    return null;
  };

  const filteredRoots: SessionTreeNode[] = [];
  for (const root of roots) {
    const kept = filterNode(root);
    if (kept) filteredRoots.push(kept);
  }
  return { roots: filteredRoots, autoExpandedIds };
}

/**
 * Limits traces to the top `maxRoots` root sessions (ranked by effective activity)
 * while preserving all attached descendants so subagents are never re-orphaned.
 */
export function limitRecentTraceForest(traces: TraceSummary[], maxRoots: number): TraceSummary[] {
  if (traces.length === 0) return [];
  const forest = buildSessionTree(traces);
  const selectedRoots = forest.roots.slice(0, Math.max(1, maxRoots));
  const includedIds = new Set<string>();
  const stack: SessionTreeNode[] = [...selectedRoots];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (includedIds.has(current.trace.id)) continue;
    includedIds.add(current.trace.id);
    for (const child of current.children) stack.push(child);
  }
  return traces.filter((trace) => includedIds.has(trace.id));
}

export function pickPreferredDefaultTraceId(traces: TraceSummary[]): string {
  if (traces.length === 0) return "";
  const forest = buildSessionTree(traces);
  return forest.roots[0]?.trace.id ?? traces[0]?.id ?? "";
}

export function collectAncestorIds(byId: Map<string, SessionTreeNode>, traceId: string): string[] {
  const ancestors: string[] = [];
  let cursor = byId.get(traceId)?.parentId ?? null;
  const seen = new Set<string>([traceId]);
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    ancestors.push(cursor);
    cursor = byId.get(cursor)?.parentId ?? null;
  }
  return ancestors;
}

export function findRootMaster(byId: Map<string, SessionTreeNode>, traceId: string): TraceSummary | null {
  const ancestors = collectAncestorIds(byId, traceId);
  const rootId = ancestors.at(-1);
  if (!rootId) return null;
  return byId.get(rootId)?.trace ?? null;
}

export function collectDescendants(node: SessionTreeNode): TraceSummary[] {
  const out: TraceSummary[] = [];
  const stack = [...node.children].reverse();
  while (stack.length > 0) {
    const current = stack.pop()!;
    out.push(current.trace);
    for (let i = current.children.length - 1; i >= 0; i -= 1) {
      stack.push(current.children[i]!);
    }
  }
  return out;
}

export interface MatchedSubagentLinks {
  byParentEventId: Map<string, TraceSummary[]>;
  unmatched: TraceSummary[];
}

function isSubagentSpawnTool(event: NormalizedEvent): boolean {
  if (event.eventKind !== "tool_use") return false;
  const name = (event.toolName || event.functionName || event.toolType).trim().toLowerCase();
  return SUBAGENT_TOOL_NAMES.has(name);
}

/**
 * Matches direct subagent traces to the spawning tool_use event in their master trace:
 * 1. Exact parentToolUseId -> toolUseId / toolCallId match (Claude .meta.json, Codex)
 * 2. Child sessionId appearing in a paired tool_result / tool_use payload (Antigravity invoke_subagent)
 * 3. Nearest preceding subagent-spawn tool_use within 30s of child firstEventTs
 */
export function matchSubagentsToParentEvents(
  parentEvents: NormalizedEvent[],
  directChildren: TraceSummary[],
): MatchedSubagentLinks {
  const byParentEventId = new Map<string, TraceSummary[]>();
  const unmatched: TraceSummary[] = [];
  if (directChildren.length === 0) return { byParentEventId, unmatched };

  const toolUseById = new Map<string, NormalizedEvent>();
  const spawnToolUses: NormalizedEvent[] = [];
  const resultToolUseByEventId = new Map<string, NormalizedEvent>();
  const searchableParentEvents: Array<{ targetEvent: NormalizedEvent; haystack: string }> = [];

  for (const event of parentEvents) {
    if (event.eventKind === "tool_use") {
      if (event.toolUseId) toolUseById.set(event.toolUseId, event);
      if (event.toolCallId) toolUseById.set(event.toolCallId, event);
      if (isSubagentSpawnTool(event)) {
        spawnToolUses.push(event);
        searchableParentEvents.push({
          targetEvent: event,
          haystack: `${event.toolResultText}\n${event.toolArgsText}\n${event.preview}`,
        });
      }
    } else if (event.eventKind === "tool_result") {
      const parentCall =
        (event.toolCallId ? toolUseById.get(event.toolCallId) : undefined) ??
        (event.toolUseId ? toolUseById.get(event.toolUseId) : undefined);
      if (parentCall) resultToolUseByEventId.set(event.eventId, parentCall);
      searchableParentEvents.push({
        targetEvent: parentCall ?? event,
        haystack: `${event.toolResultText}\n${event.toolArgsText}\n${event.preview}`,
      });
    }
  }

  const attach = (eventId: string, child: TraceSummary): void => {
    const list = byParentEventId.get(eventId);
    if (list) list.push(child);
    else byParentEventId.set(eventId, [child]);
  };

  const claimedSpawnEventIds = new Set<string>();

  for (const child of directChildren) {
    // 1. Direct parentToolUseId match
    if (child.parentToolUseId) {
      const exact = toolUseById.get(child.parentToolUseId);
      if (exact) {
        attach(exact.eventId, child);
        claimedSpawnEventIds.add(exact.eventId);
        continue;
      }
    }

    // 2. Child sessionId mentioned in a tool_result or spawn tool_use.
    // Skip when child shares parentSessionId (Claude/Cursor subagents share master sessionId).
    let matchedBySessionId: NormalizedEvent | null = null;
    const hasDistinctChildSessionId =
      Boolean(child.sessionId) &&
      child.sessionId.length >= 6 &&
      child.sessionId !== child.parentSessionId;
    if (hasDistinctChildSessionId) {
      for (const candidate of searchableParentEvents) {
        if (!candidate.haystack.includes(child.sessionId)) continue;
        matchedBySessionId = candidate.targetEvent;
        break;
      }
    }
    if (matchedBySessionId) {
      attach(matchedBySessionId.eventId, child);
      claimedSpawnEventIds.add(matchedBySessionId.eventId);
      continue;
    }

    // 3. Nearest preceding unclaimed subagent spawn tool_use within 30s
    const childStart = child.firstEventTs ?? child.lastEventTs ?? null;
    if (childStart !== null && spawnToolUses.length > 0) {
      let best: NormalizedEvent | null = null;
      let bestDelta = 30_001;
      for (const spawn of spawnToolUses) {
        if (claimedSpawnEventIds.has(spawn.eventId)) continue;
        if (spawn.timestampMs === null) continue;
        const delta = childStart - spawn.timestampMs;
        if (delta >= -2_000 && delta <= 30_000 && Math.abs(delta) < bestDelta) {
          best = spawn;
          bestDelta = Math.abs(delta);
        }
      }
      if (best) {
        attach(best.eventId, child);
        claimedSpawnEventIds.add(best.eventId);
        continue;
      }
    }

    unmatched.push(child);
  }

  return { byParentEventId, unmatched };
}
