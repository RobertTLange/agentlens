import { describe, expect, it } from "vitest";
import type { NormalizedEvent, TraceSummary } from "@agentlens/contracts";
import {
  buildSessionTree,
  collectAncestorIds,
  filterSessionTree,
  findRootMaster,
  limitRecentTraceForest,
  matchSubagentsToParentEvents,
  pickPreferredDefaultTraceId,
} from "./subagent-tree.js";

function makeSummary(overrides: Partial<TraceSummary>): TraceSummary {
  return {
    id: "t-1",
    sourceProfile: "claude",
    path: "/tmp/t-1.jsonl",
    agent: "claude",
    parser: "claude",
    sessionId: "s-1",
    sizeBytes: 100,
    mtimeMs: 1_000,
    firstEventTs: 1_000,
    lastEventTs: 2_000,
    eventCount: 2,
    parseable: true,
    parseError: "",
    errorCount: 0,
    toolUseCount: 0,
    toolResultCount: 0,
    compactionCount: 0,
    lastCompactionTs: null,
    unmatchedToolUses: 0,
    unmatchedToolResults: 0,
    activityStatus: "idle",
    activityReason: "recent",
    activityBins: [],
    activityBinCount: 0,
    tokenTotals: {
      inputTokens: 0,
      cachedReadTokens: 0,
      cachedCreateTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0,
    },
    modelTokenSharesTop: [],
    modelTokenSharesEstimated: false,
    contextWindowPct: null,
    costEstimateUsd: null,
    eventKindCounts: {
      system: 0,
      assistant: 0,
      user: 0,
      tool_use: 0,
      tool_result: 0,
      reasoning: 0,
      compaction: 0,
      meta: 0,
    },
    topTools: [],
    residentTier: "hot",
    isMaterialized: true,
    ...overrides,
  };
}

function makeEvent(overrides: Partial<NormalizedEvent>): NormalizedEvent {
  return {
    eventId: "e-1",
    traceId: "t-master",
    index: 1,
    offset: 0,
    timestampMs: 10_000,
    sessionId: "s-master",
    eventKind: "tool_use",
    rawType: "assistant",
    role: "assistant",
    preview: "",
    textBlocks: [],
    toolUseId: "",
    parentToolUseId: "",
    toolName: "",
    toolType: "",
    toolCallId: "",
    functionName: "",
    toolArgsText: "",
    toolResultText: "",
    parentEventId: "",
    tocLabel: "",
    hasError: false,
    searchText: "",
    raw: {},
    ...overrides,
  };
}

describe("subagent-tree", () => {
  it("groups multi-level subagents, bubbles running status, and rolls up costs", () => {
    const master = makeSummary({ id: "m1", lastEventTs: 10_000, costEstimateUsd: 0.5, activityStatus: "idle" });
    const child = makeSummary({
      id: "c1",
      parentTraceId: "m1",
      lastEventTs: 12_000,
      costEstimateUsd: 0.2,
      activityStatus: "idle",
    });
    const grandchild = makeSummary({
      id: "gc1",
      parentTraceId: "c1",
      lastEventTs: 20_000,
      costEstimateUsd: 0.1,
      activityStatus: "running",
    });
    const other = makeSummary({ id: "m2", lastEventTs: 15_000, costEstimateUsd: 0.3, activityStatus: "idle" });

    const forest = buildSessionTree([other, master, child, grandchild]);
    expect(forest.roots.map((r) => r.trace.id)).toEqual(["m1", "m2"]);
    expect(forest.roots[0]!.rollup).toMatchObject({
      totalSubagents: 2,
      runningSubagents: 1,
      effectiveStatus: "running",
      effectiveLastTs: 20_000,
      combinedCostUsd: 0.8,
      subagentsCostUsd: 0.3,
    });
    expect(collectAncestorIds(forest.byId, "gc1")).toEqual(["c1", "m1"]);
    expect(findRootMaster(forest.byId, "gc1")?.id).toBe("m1");
  });

  it("retains ancestor path and marks auto-expanded IDs when a subagent matches a filter", () => {
    const master = makeSummary({ id: "m1", title: "Master session" });
    const child = makeSummary({ id: "c1", parentTraceId: "m1", title: "Inspect billing bug" });
    const forest = buildSessionTree([master, child]);

    const filtered = filterSessionTree(forest.roots, (trace) => (trace.title ?? "").includes("billing"));
    expect(filtered.roots.map((r) => r.trace.id)).toEqual(["m1"]);
    expect(filtered.roots[0]!.children.map((c) => c.trace.id)).toEqual(["c1"]);
    expect(filtered.autoExpandedIds.has("m1")).toBe(true);
  });

  it("matches subagents to parent tool_use events by parentToolUseId, sessionId, and spawn timestamp", () => {
    const parentEvents = [
      makeEvent({ eventId: "e-call-1", toolUseId: "toolu_exact", toolName: "Agent", timestampMs: 10_000 }),
      makeEvent({ eventId: "e-call-2", toolCallId: "ag_call_2", toolName: "invoke_subagent", timestampMs: 20_000 }),
      makeEvent({ eventId: "e-res-2", eventKind: "tool_result", toolCallId: "ag_call_2", toolResultText: '{"conversationId":"ag-conv-222"}', timestampMs: 21_000 }),
      makeEvent({ eventId: "e-call-3", toolName: "spawn_subagent", timestampMs: 30_000 }),
    ];
    const sub1 = makeSummary({ id: "s1", parentTraceId: "t-master", parentToolUseId: "toolu_exact" });
    const sub2 = makeSummary({ id: "s2", parentTraceId: "t-master", sessionId: "ag-conv-222" });
    const sub3 = makeSummary({ id: "s3", parentTraceId: "t-master", firstEventTs: 32_000 });
    const sub4 = makeSummary({ id: "s4", parentTraceId: "t-master", firstEventTs: 99_000 });

    const matched = matchSubagentsToParentEvents(parentEvents, [sub1, sub2, sub3, sub4]);
    expect(matched.byParentEventId.get("e-call-1")?.map((s) => s.id)).toEqual(["s1"]);
    expect(matched.byParentEventId.get("e-call-2")?.map((s) => s.id)).toEqual(["s2"]);
    expect(matched.byParentEventId.get("e-call-3")?.map((s) => s.id)).toEqual(["s3"]);
    expect(matched.unmatched.map((s) => s.id)).toEqual(["s4"]);
  });

  it("does not falsely match Claude/Cursor subagents by shared parentSessionId in unrelated tool results", () => {
    const parentEvents = [
      makeEvent({
        eventId: "e-unrelated",
        eventKind: "tool_result",
        toolResultText: "echo sess-shared-master",
        timestampMs: 10_000,
      }),
      makeEvent({ eventId: "e-codex-spawn", toolName: "spawn_agent", timestampMs: 20_000 }),
    ];
    const sharedChild = makeSummary({
      id: "sub-claude",
      parentTraceId: "t-master",
      sessionId: "sess-shared-master",
      parentSessionId: "sess-shared-master",
      firstEventTs: 99_000,
    });
    const codexChild = makeSummary({
      id: "sub-codex",
      agent: "codex",
      parentTraceId: "t-master",
      sessionId: "thread-child-99",
      parentSessionId: "thread-master-1",
      firstEventTs: 22_000,
    });
    const matched = matchSubagentsToParentEvents(parentEvents, [sharedChild, codexChild]);
    expect(matched.byParentEventId.get("e-unrelated")).toBeUndefined();
    expect(matched.unmatched.map((s) => s.id)).toEqual(["sub-claude"]);
    expect(matched.byParentEventId.get("e-codex-spawn")?.map((s) => s.id)).toEqual(["sub-codex"]);
  });

  it("preserves old master roots with newer subagents under limitRecentTraceForest and picks master as default", () => {
    const oldMaster = makeSummary({ id: "m-old", lastEventTs: 1_000 });
    const newerChild = makeSummary({ id: "c-new", parentTraceId: "m-old", lastEventTs: 50_000 });
    const otherRoot = makeSummary({ id: "m-mid", lastEventTs: 20_000 });

    const limited = limitRecentTraceForest([newerChild, otherRoot, oldMaster], 1);
    expect(limited.map((t) => t.id).sort()).toEqual(["c-new", "m-old"]);
    expect(pickPreferredDefaultTraceId([newerChild, oldMaster])).toBe("m-old");
  });

  it("prunes unrelated idle siblings when filtering by running status", () => {
    const master = makeSummary({ id: "m1", activityStatus: "idle" });
    const runningChild = makeSummary({ id: "c-run", parentTraceId: "m1", activityStatus: "running" });
    const idleChild = makeSummary({ id: "c-idle", parentTraceId: "m1", activityStatus: "idle" });
    const forest = buildSessionTree([master, runningChild, idleChild]);
    const filtered = filterSessionTree(
      forest.roots,
      (trace) => trace.activityStatus === "running",
      { pruneUnmatchedChildren: "when_status_filtered" },
    );
    expect(filtered.roots[0]?.trace.id).toBe("m1");
    expect(filtered.roots[0]?.children.map((c) => c.trace.id)).toEqual(["c-run"]);
  });
});
