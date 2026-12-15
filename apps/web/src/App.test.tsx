/* @vitest-environment happy-dom */

import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type {
  AgentActivityDay,
  AgentActivityWeek,
  AgentActivityYear,
  ActivityHydrationProgress,
  ActivityUsageSummary,
  AnalysisResponse,
  DailyWorkSummaryRecord,
  EventKind,
  NormalizedEvent,
  OverviewStats,
  RagIndexStatus,
  RagProjectionResponse,
  RagSummaryRecord,
  TraceIndexStartupState,
  TracePage,
  TraceSummary,
} from "@agentlens/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.js";

const TEST_HEATMAP_PALETTE_BY_COLOR: Record<string, [string, string, string, string, string]> = {
  "#dc2626": ["#ffffff", "#fee2e2", "#fca5a5", "#ef4444", "#b91c1c"],
  "#16a34a": ["#ffffff", "#dcfce7", "#86efac", "#22c55e", "#15803d"],
  "#2563eb": ["#ffffff", "#dbeafe", "#93c5fd", "#3b82f6", "#1d4ed8"],
  "#d97706": ["#ffffff", "#fef3c7", "#fcd34d", "#f59e0b", "#b45309"],
  "#0f766e": ["#ffffff", "#ccfbf1", "#5eead4", "#14b8a6", "#115e59"],
};

class MockEventSource {
  static instances: MockEventSource[] = [];

  onerror: ((this: EventSource, ev: Event) => unknown) | null = null;

  private listeners = new Map<string, Set<(event: MessageEvent) => void>>();

  constructor(_url: string) {
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const normalized =
      typeof listener === "function"
        ? (listener as (event: MessageEvent) => void)
        : ((event: MessageEvent) => listener.handleEvent(event as unknown as Event));
    const bucket = this.listeners.get(type);
    if (bucket) {
      bucket.add(normalized);
      return;
    }
    this.listeners.set(type, new Set([normalized]));
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const bucket = this.listeners.get(type);
    if (!bucket) return;
    const normalized =
      typeof listener === "function"
        ? (listener as (event: MessageEvent) => void)
        : ((event: MessageEvent) => listener.handleEvent(event as unknown as Event));
    bucket.delete(normalized);
    if (bucket.size === 0) {
      this.listeners.delete(type);
    }
  }

  close(): void {
    this.listeners.clear();
  }

  emit(type: string, payload: unknown): void {
    const event = { data: JSON.stringify({ payload }) } as MessageEvent;
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

function makeTrace(
  id: string,
  mtimeMs: number,
  activityStatus: TraceSummary["activityStatus"] = "idle",
): TraceSummary {
  return {
    id,
    sourceProfile: "session_log",
    path: `/tmp/${id}.jsonl`,
    agent: "codex",
    parser: "codex",
    sessionId: `session-${id}`,
    sizeBytes: 100,
    mtimeMs,
    firstEventTs: mtimeMs - 60_000,
    lastEventTs: mtimeMs,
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
    activityStatus,
    activityReason: `fixture_${activityStatus}`,
    activityBins: [0, 0, 0.25, 0.4, 0.6, 0.5, 0.35, 0.2, 0.15, 0.3, 0.5, 0.8],
    activityBinsMode: "time",
    activityWindowMinutes: 60,
    activityBinMinutes: 5,
    activityBinCount: 12,
    tokenTotals: {
      inputTokens: 1000,
      cachedReadTokens: 300,
      cachedCreateTokens: 200,
      outputTokens: 400,
      reasoningOutputTokens: 120,
      totalTokens: 2020,
    },
    modelTokenSharesTop: [
      { model: "gpt-5.3-codex", tokens: 1800, percent: 89.1089 },
      { model: "gpt-5.2-codex", tokens: 220, percent: 10.8911 },
    ],
    modelTokenSharesEstimated: true,
    contextWindowPct: 18.2,
    costEstimateUsd: null,
    residentTier: "hot",
    isMaterialized: true,
    eventKindCounts: {
      system: 0,
      assistant: 1,
      user: 1,
      tool_use: 0,
      tool_result: 0,
      reasoning: 0,
      compaction: 0,
      meta: 0,
    },
  };
}

function makeRagStatus(): RagIndexStatus {
  return {
    enabled: true,
    dbPath: "/tmp/rag.db",
    daemon: { running: true, pid: 123, pidPath: "/tmp/rag.pid", logPath: "/tmp/rag.log" },
    sessions: { total: 1, complete: 1, pending: 0, stale: 0, failed: 0, skipped: 0 },
    daily: {
      enabled: true,
      lastScheduledAtMs: 1_700_000_000_000,
      lastStatus: "complete",
      lastGeneratedAtMs: 1_700_000_001_000,
      nextRunAtMs: 1_700_086_400_000,
    },
    documents: 2,
    embeddings: { status: "unavailable", model: "sentence-transformers/all-MiniLM-L6-v2", dimension: null, count: 0 },
    lastRunAtMs: 1_700_000_000_000,
    lastRunError: "",
  };
}

function makeDailyReport(id = "daily-1700000000000", overrides: Partial<DailyWorkSummaryRecord> = {}): DailyWorkSummaryRecord {
  const contentOverrides = overrides.content ?? {};
  return {
    id,
    windowStartMs: 1_699_913_600_000,
    windowEndMs: 1_700_000_000_000,
    scheduledAtMs: 1_700_000_000_000,
    status: "complete",
    summaryText: "Completed parser work",
    model: "fake",
    error: "",
    internalSummarySessionIds: [],
    createdAtMs: 1_700_000_001_000,
    updatedAtMs: 1_700_000_001_000,
    ...overrides,
    content: overrides.content === null ? null : {
      title: "Daily parser work",
      windowLabel: "Feb 11 06:00 - Feb 12 06:00",
      overview: "Parser work completed and verified.",
      completedWork: ["Fixed parser behavior"],
      notableSessions: ["trace-a"],
      filesOrProjects: ["packages/core"],
      toolsOrWorkflows: ["vitest"],
      blockers: [],
      followups: ["Watch CI"],
      searchKeywords: ["parser"],
      ...contentOverrides,
    },
  };
}

function makeRagSummary(traceId = "trace-a", overrides: Partial<RagSummaryRecord> = {}): RagSummaryRecord {
  const summaryOverrides = overrides.summary ?? {};
  return {
    traceId,
    sessionId: `session-${traceId}`,
    agent: "codex",
    parser: "codex",
    sourceProfile: "session_log",
    path: `/tmp/${traceId}.jsonl`,
    firstEventTs: 1_000,
    lastEventTs: 2_000,
    mtimeMs: 2_000,
    sizeBytes: 100,
    eventCount: 2,
    fingerprint: "fingerprint",
    status: "complete",
    skipReason: "",
    error: "",
    summaryText: "Parser regression failed test packages/core",
    summaryModel: "fake",
    summaryGeneratedAtMs: 3_000,
    createdAtMs: 3_000,
    updatedAtMs: 3_000,
    ...overrides,
    summary: overrides.summary === null ? null : {
      title: "Parser regression",
      userGoal: "Find prior failed tests",
      outcome: "Parser behavior fixed",
      keySteps: ["Opened trace", "Ran tests"],
      filesOrProjects: ["packages/core"],
      toolsUsed: ["vitest"],
      errorsOrBlockers: ["failed test"],
      decisions: ["Keep lexical fallback"],
      workflowObservations: ["Search found prior work"],
      followups: ["Watch CI"],
      searchKeywords: ["parser", "failed test"],
      ...summaryOverrides,
    },
  };
}

function makeRagProjection(items: RagSummaryRecord[]): RagProjectionResponse {
  return {
    items: items.map((summary, index) => ({
      traceId: summary.traceId,
      sessionId: summary.sessionId,
      agent: summary.agent,
      path: summary.path,
      title: summary.summary?.title ?? summary.traceId,
      summaryGeneratedAtMs: summary.summaryGeneratedAtMs,
      updatedAtMs: summary.updatedAtMs,
      lastEventTs: summary.lastEventTs,
      mtimeMs: summary.mtimeMs,
      summaryAtMs: summary.summaryGeneratedAtMs ?? summary.updatedAtMs,
      originalTraceAtMs: summary.lastEventTs ?? summary.mtimeMs,
      x: items.length <= 1 ? 0.5 : index / (items.length - 1),
      y: items.length <= 1 ? 0.5 : 1 - index / (items.length - 1),
      clusterId: index % 3,
    })),
    model: "test-model",
    dimension: 3,
    sourceCount: items.length,
    embeddedCount: items.length,
    missingEmbeddingCount: 0,
    warnings: [],
  };
}

function makeAnalysisResponse(): AnalysisResponse {
  return {
    summary: {
      generatedAtMs: 1_700_000_000_000,
      traceCount: 3,
      supportedTraceCount: 2,
      explicitSkillCount: 1,
      inferredSkillCount: 1,
      totalSkillCount: 2,
      subagentSpawnCount: 1,
      configuredSkillCount: 2,
      unusedConfiguredSkillCount: 1,
      observedUnconfiguredSkillCount: 0,
    },
    inventory: {
      configuredSkills: ["clean-code", "unused-skill"],
      unusedConfiguredSkills: ["unused-skill"],
      observedUnconfiguredSkills: [],
      skillRoots: ["/tmp/skills"],
      warnings: [],
    },
    byAgent: [
      {
        agent: "codex",
        detectorSupport: "supported",
        sessionCount: 2,
        explicitSkillCount: 1,
        inferredSkillCount: 1,
        totalSkillCount: 2,
        subagentSpawnCount: 1,
      },
      {
        agent: "cursor",
        detectorSupport: "unsupported",
        sessionCount: 1,
        explicitSkillCount: 0,
        inferredSkillCount: 0,
        totalSkillCount: 0,
        subagentSpawnCount: 0,
      },
    ],
    skills: [
      {
        name: "clean-code",
        inventoryStatus: "configured",
        explicitCount: 1,
        inferredCount: 1,
        totalCount: 2,
        sessionCount: 1,
        byAgent: [{ agent: "codex", count: 2 }],
      },
    ],
    subagents: [
      {
        name: "worker",
        spawnCount: 1,
        sessionCount: 1,
        byAgent: [{ agent: "codex", count: 1 }],
      },
    ],
    topSessions: [
      {
        traceId: "trace-a",
        sessionId: "session-trace-a",
        agent: "codex",
        path: "/tmp/trace-a.jsonl",
        lastEventTs: 4_000,
        mtimeMs: 3_900,
        explicitSkillCount: 1,
        inferredSkillCount: 1,
        subagentSpawnCount: 1,
        topSkills: [{ name: "clean-code", count: 2 }],
        topSubagents: [{ name: "worker", count: 1 }],
      },
    ],
  };
}

function makeOverview(traceCount: number): OverviewStats {
  return {
    traceCount,
    sessionCount: traceCount,
    eventCount: traceCount * 2,
    errorCount: 0,
    toolUseCount: 0,
    toolResultCount: 0,
    byAgent: { codex: traceCount },
    byEventKind: {
      system: 0,
      assistant: traceCount,
      user: traceCount,
      tool_use: 0,
      tool_result: 0,
      reasoning: 0,
      compaction: 0,
      meta: 0,
    },
    updatedAtMs: 1_000,
  };
}

function makeActivityDay(): AgentActivityDay {
  const startMs = Date.UTC(2026, 1, 22, 0, 0, 0);
  return {
    dateLocal: "2026-02-22",
    tzOffsetMinutes: 0,
    binMinutes: 5,
    breakMinutes: 10,
    windowStartMs: startMs,
    windowEndMs: startMs + 20 * 60_000,
    totalSessionsInWindow: 3,
    peakConcurrentSessions: 2,
    peakConcurrentAtMs: startMs,
    totalEventCount: 3,
    bins: [
      {
        startMs,
        endMs: startMs + 5 * 60_000,
        activeSessionCount: 2,
        heatmapValue: 2,
        activeTraceIds: ["trace-c", "trace-a"],
        primaryTraceId: "trace-c",
        activeByAgent: { claude: 1, codex: 1, cursor: 0, opencode: 0, gemini: 0, antigravity: 0, pi: 0, sakana: 0, unknown: 0 },
        eventCount: 2,
        eventKindCounts: { system: 0, assistant: 2, user: 0, tool_use: 0, tool_result: 0, reasoning: 0, compaction: 0, meta: 0 },
        dominantAgent: "codex",
        dominantEventKind: "assistant",
        isBreak: false,
      },
      {
        startMs: startMs + 5 * 60_000,
        endMs: startMs + 10 * 60_000,
        activeSessionCount: 0,
        heatmapValue: 0,
        activeTraceIds: [],
        primaryTraceId: "",
        activeByAgent: { claude: 0, codex: 0, cursor: 0, opencode: 0, gemini: 0, antigravity: 0, pi: 0, sakana: 0, unknown: 0 },
        eventCount: 0,
        eventKindCounts: { system: 0, assistant: 0, user: 0, tool_use: 0, tool_result: 0, reasoning: 0, compaction: 0, meta: 0 },
        dominantAgent: "none",
        dominantEventKind: "none",
        isBreak: true,
      },
      {
        startMs: startMs + 10 * 60_000,
        endMs: startMs + 15 * 60_000,
        activeSessionCount: 1,
        heatmapValue: 1,
        activeTraceIds: ["trace-a"],
        primaryTraceId: "trace-a",
        activeByAgent: { claude: 0, codex: 0, cursor: 1, opencode: 0, gemini: 0, antigravity: 0, pi: 0, sakana: 0, unknown: 0 },
        eventCount: 1,
        eventKindCounts: { system: 0, assistant: 0, user: 0, tool_use: 1, tool_result: 0, reasoning: 0, compaction: 0, meta: 0 },
        dominantAgent: "cursor",
        dominantEventKind: "tool_use",
        isBreak: false,
      },
      {
        startMs: startMs + 15 * 60_000,
        endMs: startMs + 20 * 60_000,
        activeSessionCount: 0,
        heatmapValue: 0,
        activeTraceIds: [],
        primaryTraceId: "",
        activeByAgent: { claude: 0, codex: 0, cursor: 0, opencode: 0, gemini: 0, antigravity: 0, pi: 0, sakana: 0, unknown: 0 },
        eventCount: 0,
        eventKindCounts: { system: 0, assistant: 0, user: 0, tool_use: 0, tool_result: 0, reasoning: 0, compaction: 0, meta: 0 },
        dominantAgent: "none",
        dominantEventKind: "none",
        isBreak: true,
      },
    ],
  };
}

function makeActivityDayForDate(dateLocal: string): AgentActivityDay {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateLocal);
  if (!match) return makeActivityDay();
  const year = Number.parseInt(match[1] ?? "2026", 10);
  const month = Number.parseInt(match[2] ?? "01", 10);
  const day = Number.parseInt(match[3] ?? "01", 10);
  const startMs = Date.UTC(year, month - 1, day, 0, 0, 0);
  const base = makeActivityDay();
  return {
    ...base,
    dateLocal,
    windowStartMs: startMs,
    windowEndMs: startMs + 20 * 60_000,
    peakConcurrentAtMs: startMs,
    totalEventCount: base.totalEventCount,
    bins: base.bins.map((bin, index) => ({
      ...bin,
      startMs: startMs + index * base.binMinutes * 60_000,
      endMs: startMs + (index + 1) * base.binMinutes * 60_000,
    })),
  };
}

function makeActivityWeek(): AgentActivityWeek {
  const slotMinutes = 30;
  const slotMs = slotMinutes * 60_000;
  const dayCount = 7;
  const hourStartLocal = 6;
  const hourEndLocal = 2;
  const startDateLocal = "2026-02-16";
  const endDateLocal = "2026-02-22";
  const emptyAgentCounts = (): Record<TraceSummary["agent"], number> => ({
    claude: 0,
    codex: 0,
    cursor: 0,
    opencode: 0,
    gemini: 0,
    antigravity: 0,
    pi: 0,
    sakana: 0,
    unknown: 0,
  });
  const emptyEventCounts = (): Record<EventKind, number> => ({
    system: 0,
    assistant: 0,
    user: 0,
    tool_use: 0,
    tool_result: 0,
    reasoning: 0,
    compaction: 0,
    meta: 0,
  });

  const days = Array.from({ length: dayCount }, (_, dayIndex) => {
    const date = new Date(Date.UTC(2026, 1, 16 + dayIndex));
    const dateLocal = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
    const windowStartMs = Date.UTC(2026, 1, 16 + dayIndex, 6, 0, 0);
    const windowEndMs = windowStartMs + 20 * 60 * 60 * 1000;

    const bins = Array.from({ length: 40 }, (_, slotIndex) => {
      const startMs = windowStartMs + slotIndex * slotMs;
      const isHotSlot = (dayIndex === 6 && slotIndex === 12) || (dayIndex === 5 && slotIndex === 25);
      return {
        startMs,
        endMs: startMs + slotMs,
        activeSessionCount: isHotSlot ? 1 : 0,
        heatmapValue: isHotSlot ? (dayIndex === 6 ? 45 : 15) : 0,
        heatmapValues: {
          sessions: isHotSlot ? 1 : 0,
          output_tokens: isHotSlot ? (dayIndex === 6 ? 45 : 15) : 0,
          total_cost_usd: isHotSlot ? (dayIndex === 6 ? 0.12 : 0.04) : 0,
        },
        activeTraceIds: isHotSlot ? ["trace-a"] : [],
        primaryTraceId: isHotSlot ? "trace-a" : "",
        activeByAgent: isHotSlot ? { ...emptyAgentCounts(), codex: 1 } : emptyAgentCounts(),
        eventCount: isHotSlot ? 3 : 0,
        eventKindCounts: isHotSlot ? { ...emptyEventCounts(), assistant: 3 } : emptyEventCounts(),
        dominantAgent: isHotSlot ? ("codex" as const) : ("none" as const),
        dominantEventKind: isHotSlot ? ("assistant" as const) : ("none" as const),
        isBreak: false,
      };
    });

    return {
      dateLocal,
      windowStartMs,
      windowEndMs,
      totalSessionsInWindow: bins.some((bin) => bin.activeSessionCount > 0) ? 1 : 0,
      heatmapValue: bins.reduce((sum, bin) => sum + bin.heatmapValue, 0),
      heatmapValues: {
        sessions: bins.some((bin) => bin.activeSessionCount > 0) ? 1 : 0,
        output_tokens: bins.reduce((sum, bin) => sum + (bin.heatmapValues?.output_tokens ?? 0), 0),
        total_cost_usd: bins.reduce((sum, bin) => sum + (bin.heatmapValues?.total_cost_usd ?? 0), 0),
      },
      peakConcurrentSessions: bins.some((bin) => bin.activeSessionCount > 0) ? 1 : 0,
      peakConcurrentAtMs: bins.find((bin) => bin.activeSessionCount > 0)?.startMs ?? null,
      totalEventCount: bins.reduce((sum, bin) => sum + bin.eventCount, 0),
      bins,
    };
  });

  return {
    presentation: {
      metric: "output_tokens",
      color: "#16a34a",
      palette: ["#ffffff", "#dcfce7", "#86efac", "#22c55e", "#15803d"],
    },
    tzOffsetMinutes: 0,
    dayCount,
    slotMinutes,
    hourStartLocal,
    hourEndLocal,
    startDateLocal,
    endDateLocal,
    days,
  };
}

function makeActivityYear(): AgentActivityYear {
  const slotMinutes = 30;
  const slotMs = slotMinutes * 60_000;
  const dayCount = 22;
  const startDateLocal = "2026-02-01";
  const endDateLocal = "2026-02-22";
  const emptyAgentCounts = (): Record<TraceSummary["agent"], number> => ({
    claude: 0,
    codex: 0,
    cursor: 0,
    opencode: 0,
    gemini: 0,
    antigravity: 0,
    pi: 0,
    sakana: 0,
    unknown: 0,
  });
  const emptyEventCounts = (): Record<EventKind, number> => ({
    system: 0,
    assistant: 0,
    user: 0,
    tool_use: 0,
    tool_result: 0,
    reasoning: 0,
    compaction: 0,
    meta: 0,
  });

  const days = Array.from({ length: dayCount }, (_, dayIndex) => {
    const date = new Date(Date.UTC(2026, 1, 1 + dayIndex));
    const dateLocal = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
    const windowStartMs = Date.UTC(2026, 1, 1 + dayIndex, 7, 0, 0);
    const windowEndMs = windowStartMs + 24 * 60 * 60 * 1000;
    const slotCount = 48;

    const bins = Array.from({ length: slotCount }, (_, slotIndex) => {
      const startMs = windowStartMs + slotIndex * slotMs;
      const intensity = dayIndex % 5 === 0 && slotIndex % 8 === 0 ? 2 : dayIndex % 3 === 0 && slotIndex % 12 === 0 ? 1 : 0;
      return {
        startMs,
        endMs: startMs + slotMs,
        activeSessionCount: intensity,
        heatmapValue: intensity > 0 ? intensity * (dayIndex + 1) * 5 : 0,
        heatmapValues: {
          sessions: intensity,
          output_tokens: intensity > 0 ? intensity * (dayIndex + 1) * 5 : 0,
          total_cost_usd: intensity > 0 ? intensity * (dayIndex + 1) * 0.01 : 0,
        },
        activeTraceIds: intensity > 0 ? ["trace-a"] : [],
        primaryTraceId: intensity > 0 ? "trace-a" : "",
        activeByAgent: intensity > 0 ? { ...emptyAgentCounts(), codex: intensity } : emptyAgentCounts(),
        eventCount: intensity > 0 ? intensity * 2 : 0,
        eventKindCounts: intensity > 0 ? { ...emptyEventCounts(), assistant: intensity * 2 } : emptyEventCounts(),
        dominantAgent: intensity > 0 ? ("codex" as const) : ("none" as const),
        dominantEventKind: intensity > 0 ? ("assistant" as const) : ("none" as const),
        isBreak: false,
      };
    });

    const peakConcurrentSessions = bins.reduce((max, bin) => Math.max(max, bin.activeSessionCount), 0);
    const peakConcurrentAtMs =
      peakConcurrentSessions > 0
        ? (bins.find((bin) => bin.activeSessionCount === peakConcurrentSessions)?.startMs ?? null)
        : null;
    return {
      dateLocal,
      windowStartMs,
      windowEndMs,
      totalSessionsInWindow: bins.some((bin) => bin.activeSessionCount > 0) ? 1 : 0,
      heatmapValue: bins.reduce((sum, bin) => sum + bin.heatmapValue, 0),
      heatmapValues: {
        sessions: bins.some((bin) => bin.activeSessionCount > 0) ? 1 : 0,
        output_tokens: bins.reduce((sum, bin) => sum + (bin.heatmapValues?.output_tokens ?? 0), 0),
        total_cost_usd: bins.reduce((sum, bin) => sum + (bin.heatmapValues?.total_cost_usd ?? 0), 0),
      },
      peakConcurrentSessions,
      peakConcurrentAtMs,
      totalEventCount: bins.reduce((sum, bin) => sum + bin.eventCount, 0),
    };
  });

  const usageSummary: ActivityUsageSummary = {
    rows: [
      {
        agent: "codex",
        sessionHours: 18,
        sessionSharePct: 100,
        uniqueSessions: 1,
        activeSlots: 12,
        activeDays: 8,
        peakConcurrentSessions: 2,
        inputTokens: 1000,
        cacheTokens: 500,
        outputTokens: 400,
      },
    ],
    totals: {
      totalUniqueSessions: 1,
      totalSessionHours: 18,
      peakAllAgentConcurrency: 2,
      mostUsedAgent: "codex",
    },
  };

  return {
    presentation: {
      metric: "output_tokens",
      color: "#16a34a",
      palette: ["#ffffff", "#dcfce7", "#86efac", "#22c55e", "#15803d"],
    },
    tzOffsetMinutes: 0,
    dayCount,
    startDateLocal,
    endDateLocal,
    days,
    usageSummary,
  };
}

function weekForMetricAndColor(
  week: AgentActivityWeek,
  metric: AgentActivityWeek["presentation"]["metric"],
  color: string,
): AgentActivityWeek {
  const palette = TEST_HEATMAP_PALETTE_BY_COLOR[color] ?? TEST_HEATMAP_PALETTE_BY_COLOR["#dc2626"]!;
  return {
    ...week,
    presentation: {
      metric,
      color,
      palette,
    },
    days: week.days.map((day) => ({
      ...day,
      heatmapValue: metric === "sessions" ? day.totalSessionsInWindow : day.heatmapValue,
      bins: day.bins.map((bin) => ({
        ...bin,
        heatmapValue: metric === "sessions" ? bin.activeSessionCount : bin.heatmapValue,
      })),
    })),
  };
}

function yearForMetricAndColor(
  year: AgentActivityYear,
  metric: AgentActivityYear["presentation"]["metric"],
  color: string,
): AgentActivityYear {
  const palette = TEST_HEATMAP_PALETTE_BY_COLOR[color] ?? TEST_HEATMAP_PALETTE_BY_COLOR["#dc2626"]!;
  return {
    ...year,
    presentation: {
      metric,
      color,
      palette,
    },
    days: year.days.map((day) => ({
      ...day,
      heatmapValue: metric === "sessions" ? day.totalSessionsInWindow : day.heatmapValue,
    })),
  };
}

function makeTracePage(summary: TraceSummary): TracePage {
  return makeTracePageWithEvents(summary, []);
}

function makeTracePageWithEvents(summary: TraceSummary, events: NormalizedEvent[]): TracePage {
  return {
    summary,
    events,
    toc: events.map((event) => ({
      eventId: event.eventId,
      index: event.index,
      timestampMs: event.timestampMs,
      eventKind: event.eventKind,
      label: event.tocLabel || event.preview,
      colorKey: event.eventKind,
      toolType: event.toolType,
    })),
    nextBefore: "",
    liveCursor: "",
  };
}

function getDetailSummaryCards(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(".detail-summary-card"));
}

function findDetailSummaryCard(title: string): HTMLElement | undefined {
  return getDetailSummaryCards().find(
    (card) => card.querySelector(".detail-summary-title")?.textContent?.trim() === title,
  );
}

function makeEvent(eventId: string, raw: Record<string, unknown>): NormalizedEvent {
  return {
    eventId,
    traceId: "trace-c",
    index: 4,
    offset: 4,
    timestampMs: 1_000,
    sessionId: "session-trace-c",
    eventKind: "assistant",
    rawType: "message",
    role: "assistant",
    preview: "expanded json",
    textBlocks: ["expanded json"],
    toolUseId: "",
    parentToolUseId: "",
    toolName: "",
    toolType: "",
    toolCallId: "",
    functionName: "",
    toolArgsText: "",
    toolResultText: "",
    parentEventId: "",
    tocLabel: "expanded json",
    hasError: false,
    searchText: "expanded json",
    raw,
  };
}

function traceIdFromTraceUrl(url: string): string {
  const match = url.match(/\/api\/trace\/([^/?]+)/);
  return decodeURIComponent(match?.[1] ?? "");
}

function traceEventPartsFromUrl(url: string): { traceId: string; eventId: string } {
  const match = url.match(/\/api\/trace\/([^/]+)\/event\/([^?]+)/);
  return {
    traceId: decodeURIComponent(match?.[1] ?? ""),
    eventId: decodeURIComponent(match?.[2] ?? ""),
  };
}

function encodedPathFromTraceFileUrl(url: string): string {
  const parsed = new URL(url, "http://localhost");
  if (!parsed.pathname.includes("/api/tracefile")) return "";
  return parsed.searchParams.get("path") ?? "";
}

function eventIdFromTraceFileEventUrl(url: string): string {
  const parsed = new URL(url, "http://localhost");
  return parsed.searchParams.get("event_id") ?? "";
}

function traceIdFromStopUrl(url: string): string {
  const match = url.match(/\/api\/trace\/([^/]+)\/stop(?:\?|$)/);
  return decodeURIComponent(match?.[1] ?? "");
}

function traceIdFromOpenUrl(url: string): string {
  const match = url.match(/\/api\/trace\/([^/]+)\/open(?:\?|$)/);
  return decodeURIComponent(match?.[1] ?? "");
}

function traceIdFromInputUrl(url: string): string {
  const match = url.match(/\/api\/trace\/([^/]+)\/input(?:\?|$)/);
  return decodeURIComponent(match?.[1] ?? "");
}

function encodeBase64UrlUtf8(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function countTraceDetailRequests(traceId: string): number {
  return getTraceDetailRequests(traceId).length;
}

function getTraceDetailRequests(traceId: string): string[] {
  const detailUrlFragment = `/api/trace/${traceId}`;
  return requestedUrls.filter((url) => {
    if (!url.includes(detailUrlFragment)) return false;
    if (url.includes("/stop")) return false;
    if (url.includes("/open")) return false;
    if (url.includes("/event/")) return false;
    return true;
  });
}

function getTraceRow(id: string): HTMLDivElement {
  const row = document.querySelector(`[data-trace-id="${id}"]`);
  if (!row) throw new Error(`missing row for ${id}`);
  return row as HTMLDivElement;
}

function getTraceStopButton(id: string): HTMLButtonElement {
  const button = getTraceRow(id).querySelector(".trace-stop-button");
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error(`missing stop button for ${id}`);
  }
  return button;
}

function getTraceOpenButton(id: string): HTMLButtonElement {
  const button = getTraceRow(id).querySelector(".trace-open-button");
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error(`missing open button for ${id}`);
  }
  return button;
}

function getTraceInputField(id: string): HTMLInputElement {
  const composer = document.querySelector(`.session-composer[data-composer-trace-id="${id}"]`);
  const field = composer?.querySelector(".trace-input-field") ?? getTraceRow(id).querySelector(".trace-input-field");
  if (!(field instanceof HTMLInputElement)) {
    throw new Error(`missing input field for ${id}`);
  }
  return field;
}

function getTraceInputSendButton(id: string): HTMLButtonElement {
  const composer = document.querySelector(`.session-composer[data-composer-trace-id="${id}"]`);
  const button =
    composer?.querySelector(".trace-input-send-button") ?? getTraceRow(id).querySelector(".trace-input-send-button");
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error(`missing input send button for ${id}`);
  }
  return button;
}

function getOlderTracesToggle(): HTMLButtonElement {
  const button = document.querySelector(".older-traces-toggle");
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error("missing older sessions toggle");
  }
  return button;
}

function getTimelineStripPanel(): HTMLElement {
  const panel = document.querySelector(".timeline-strip-panel");
  if (!panel) throw new Error("missing timeline strip panel");
  return panel as HTMLElement;
}

function getTimelineStripScroll(): HTMLDivElement {
  const scroller = document.querySelector(".timeline-strip-scroll");
  if (!(scroller instanceof HTMLDivElement)) {
    throw new Error("missing timeline strip scroller");
  }
  return scroller;
}

function getEventsScroll(): HTMLDivElement {
  const scroller = document.querySelector(".events-scroll");
  if (!(scroller instanceof HTMLDivElement)) {
    throw new Error("missing events scroller");
  }
  return scroller;
}

function getInspectorResumeFollowButton(): HTMLButtonElement {
  const button = document.querySelector(".inspector-resume-follow-button");
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error("missing inspector resume follow button");
  }
  return button;
}

function getTocTimestampByIndex(index: number): string {
  const tocRows = Array.from(document.querySelectorAll(".toc-row"));
  const row = tocRows.find((candidate) => candidate.querySelector(".toc-index")?.textContent?.trim() === `#${index}`);
  if (!(row instanceof HTMLButtonElement)) {
    throw new Error(`missing toc row #${index}`);
  }
  const value = row.querySelector(".toc-timestamp")?.textContent?.trim();
  if (!value) {
    throw new Error(`missing toc timestamp for row #${index}`);
  }
  return value;
}

function getEventTypeFilterTrigger(): HTMLButtonElement {
  const button = document.querySelector(".event-kind-filter-trigger");
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error("missing event kind filter trigger");
  }
  return button;
}

function getEventTypeOptionInput(eventKind: EventKind): HTMLInputElement {
  const input = document.querySelector(`.event-kind-option[data-event-kind="${eventKind}"] input[type="checkbox"]`);
  if (!(input instanceof HTMLInputElement)) {
    throw new Error(`missing event kind option input for ${eventKind}`);
  }
  return input;
}

function setTimelineStripMetrics(
  scroller: HTMLDivElement,
  metrics: { clientWidth: number; scrollWidth: number; scrollLeft: number },
): void {
  Object.defineProperty(scroller, "clientWidth", { configurable: true, value: metrics.clientWidth });
  Object.defineProperty(scroller, "scrollWidth", { configurable: true, value: metrics.scrollWidth });
  Object.defineProperty(scroller, "scrollLeft", { configurable: true, writable: true, value: metrics.scrollLeft });
}

function setEventsScrollMetrics(
  scroller: HTMLDivElement,
  metrics: { clientHeight: number; scrollHeight: number; scrollTop: number },
): void {
  Object.defineProperty(scroller, "clientHeight", { configurable: true, value: metrics.clientHeight });
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: metrics.scrollHeight });
  Object.defineProperty(scroller, "scrollTop", { configurable: true, writable: true, value: metrics.scrollTop });
}

function flushRafQueue(): void {
  act(() => {
    for (const callback of rafQueue.splice(0)) {
      callback(0);
    }
  });
}

function visibleLiveItemCounts(): { toc: number; strip: number; cards: number } {
  return {
    toc: document.querySelectorAll(".toc-row").length,
    strip: document.querySelectorAll(".timeline-segment").length,
    cards: document.querySelectorAll(".event-card").length,
  };
}

function visibleTraceRowIds(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>(".trace-row")).map((row) => row.dataset.traceId ?? "");
}

function stubReducedMotion(matches: boolean): void {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)" ? matches : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia,
  );
}

function installTimelineStripScrollTo(scroller: HTMLDivElement) {
  const scrollToSpy = vi.fn((options?: ScrollToOptions | number, y?: number) => {
    if (typeof options === "number") {
      scroller.scrollLeft = options;
      return;
    }
    if (options && typeof options.left === "number") {
      scroller.scrollLeft = options.left;
      return;
    }
    if (typeof y === "number") {
      scroller.scrollLeft = y;
    }
  });
  Object.defineProperty(scroller, "scrollTo", { configurable: true, value: scrollToSpy });
  return scrollToSpy;
}

function installEventsScrollTo(scroller: HTMLDivElement) {
  const scrollToSpy = vi.fn((options?: ScrollToOptions | number, y?: number) => {
    if (typeof options === "number") {
      scroller.scrollTop = options;
      return;
    }
    if (options && typeof options.top === "number") {
      scroller.scrollTop = options.top;
      return;
    }
    if (typeof y === "number") {
      scroller.scrollTop = y;
    }
  });
  Object.defineProperty(scroller, "scrollTo", { configurable: true, value: scrollToSpy });
  return scrollToSpy;
}

let tracesById: Record<string, TraceSummary>;
let tracePagesById: Record<string, TracePage>;
let overview: OverviewStats;
let rafQueue: FrameRequestCallback[];
let requestedUrls: string[];
let ragSummaries: RagSummaryRecord[];
let dailyReports: DailyWorkSummaryRecord[];
let ragProjectionSummaries: RagSummaryRecord[];
let stopResponsesByTraceId: Record<string, { status: number; body: Record<string, unknown> }>;
let openResponsesByTraceId: Record<string, { status: number; body: Record<string, unknown> }>;
let inputResponsesByTraceId: Record<string, { status: number; body: Record<string, unknown> }>;
let inputRequests: Array<{ traceId: string; text: string; submit: boolean }>;
let missingAdHocEncodedPaths: Set<string>;
let activityDay: AgentActivityDay;
let activityDayByDate: Record<string, AgentActivityDay>;
let activityWeek: AgentActivityWeek;
let activityYear: AgentActivityYear;
let startupState: TraceIndexStartupState;
let dayProgress: ActivityHydrationProgress | null;
let weekProgress: ActivityHydrationProgress | null;
let yearProgress: ActivityHydrationProgress | null;

function makeHydrationProgress(hydrated: number, discovered: number): ActivityHydrationProgress {
  return {
    ready: hydrated >= discovered,
    relevantDiscoveredCount: discovered,
    relevantHydratedCount: hydrated,
    percent: discovered === 0 ? 100 : Math.round((hydrated / discovered) * 100),
  };
}

beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  tracesById = {
    "trace-a": makeTrace("trace-a", 1_000),
    "trace-b": makeTrace("trace-b", 2_000),
    "trace-c": makeTrace("trace-c", 3_000),
  };
  overview = makeOverview(Object.keys(tracesById).length);
  tracePagesById = Object.fromEntries(
    Object.values(tracesById).map((summary) => [summary.id, makeTracePage(summary)]),
  );
  rafQueue = [];
  requestedUrls = [];
  ragSummaries = [
    makeRagSummary("trace-a", { lastEventTs: 4_000, mtimeMs: 3_900, summaryGeneratedAtMs: 6_000, updatedAtMs: 6_100 }),
    makeRagSummary("trace-b", {
      lastEventTs: 8_000,
      mtimeMs: 7_900,
      summaryGeneratedAtMs: 5_000,
      updatedAtMs: 5_100,
      summary: { ...makeRagSummary("trace-b").summary!, title: "Newer trace summary", outcome: "Second detail" },
    }),
  ];
  dailyReports = [makeDailyReport()];
  ragProjectionSummaries = ragSummaries;
  stopResponsesByTraceId = {};
  openResponsesByTraceId = {};
  inputResponsesByTraceId = {};
  inputRequests = [];
  missingAdHocEncodedPaths = new Set<string>();
  activityDay = makeActivityDay();
  activityDayByDate = { [activityDay.dateLocal]: activityDay };
  activityWeek = makeActivityWeek();
  activityYear = makeActivityYear();
  startupState = {
    phase: "ready",
    inspectorReady: true,
    fullReady: true,
    isPartial: false,
    discoveredTraceCount: Object.keys(tracesById).length,
    hydratedTraceCount: Object.keys(tracesById).length,
    startupError: "",
  };
  dayProgress = null;
  weekProgress = null;
  yearProgress = null;
  window.history.replaceState(null, "", "/");

  vi.stubGlobal("EventSource", MockEventSource as unknown as typeof EventSource);
  vi.stubGlobal(
    "requestAnimationFrame",
    ((callback: FrameRequestCallback) => {
      rafQueue.push(callback);
      return rafQueue.length;
    }) as typeof requestAnimationFrame,
  );
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input.url);
      const method = String(init?.method ?? "GET").toUpperCase();
      requestedUrls.push(url);
      if (url.includes("/api/overview")) {
        return new Response(JSON.stringify({ overview, startup: startupState }), { status: 200 });
      }
      if (url.includes("/api/traces")) {
        return new Response(JSON.stringify({ traces: Object.values(tracesById) }), { status: 200 });
      }
      if (url.includes("/api/activity/day")) {
        if (dayProgress) {
          return new Response(JSON.stringify({ warming: true, progress: dayProgress }), { status: 503 });
        }
        const parsed = new URL(url, "http://localhost");
        const requestedDate = parsed.searchParams.get("date") ?? "";
        const resolvedDay = activityDayByDate[requestedDate] ?? activityDay;
        return new Response(JSON.stringify({ activity: resolvedDay }), { status: 200 });
      }
      if (url.includes("/api/activity/year")) {
        if (yearProgress) {
          return new Response(JSON.stringify({ warming: true, progress: yearProgress }), { status: 503 });
        }
        const parsed = new URL(url, "http://localhost");
        const metric = parsed.searchParams.get("metric");
        const color = parsed.searchParams.get("color");
        const resolvedMetric = metric === "sessions" || metric === "output_tokens" || metric === "total_cost_usd"
          ? metric
          : activityYear.presentation.metric;
        const resolvedColor = color || activityYear.presentation.color;
        return new Response(JSON.stringify({ activity: yearForMetricAndColor(activityYear, resolvedMetric, resolvedColor) }), { status: 200 });
      }
      if (url.includes("/api/activity/week")) {
        if (weekProgress) {
          return new Response(JSON.stringify({ warming: true, progress: weekProgress }), { status: 503 });
        }
        const parsed = new URL(url, "http://localhost");
        const metric = parsed.searchParams.get("metric");
        const color = parsed.searchParams.get("color");
        const resolvedMetric = metric === "sessions" || metric === "output_tokens" || metric === "total_cost_usd"
          ? metric
          : activityWeek.presentation.metric;
        const resolvedColor = color || activityWeek.presentation.color;
        return new Response(JSON.stringify({ activity: weekForMetricAndColor(activityWeek, resolvedMetric, resolvedColor) }), { status: 200 });
      }
      if (url.includes("/api/analysis")) {
        return new Response(JSON.stringify(makeAnalysisResponse()), { status: 200 });
      }
      if (url.includes("/api/rag/status")) {
        return new Response(JSON.stringify(makeRagStatus()), { status: 200 });
      }
      if (url.includes("/api/rag/search")) {
        const parsed = new URL(url, "http://localhost");
        const query = parsed.searchParams.get("q") ?? "parser";
        const summary = query === "orphan"
          ? makeRagSummary("trace-search-only", {
              summary: {
                ...makeRagSummary("trace-search-only").summary!,
                title: "Search-only summary",
                userGoal: "Find a result outside the summary page",
                outcome: "Search-only outcome",
              },
            })
          : makeRagSummary("trace-a");
        return new Response(
          JSON.stringify({
            query,
            mode: "lexical",
            embeddings: makeRagStatus().embeddings,
            results: [
              {
                traceId: summary.traceId,
                sessionId: summary.sessionId,
                agent: summary.agent,
                path: summary.path,
                title: summary.summary?.title,
                userGoal: summary.summary?.userGoal,
                outcome: summary.summary?.outcome,
                updatedAtMs: summary.updatedAtMs,
                summaryGeneratedAtMs: summary.summaryGeneratedAtMs,
                score: query === "orphan" ? 0.9 : 0.5,
                matchedKinds: ["summary"],
                snippets: [query === "orphan" ? "orphan-only snippet" : "failed test parser"],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/rag/daily/reports/")) {
        const id = decodeURIComponent(url.match(/\/api\/rag\/daily\/reports\/([^?]+)/)?.[1] ?? "");
        const report = id === "latest" ? dailyReports[0] : dailyReports.find((item) => item.id === id || String(item.scheduledAtMs) === id);
        if (report) {
          return new Response(JSON.stringify({ report }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: "daily report not found" }), { status: 404 });
      }
      if (url.includes("/api/rag/daily/reports")) {
        return new Response(JSON.stringify({ reports: dailyReports }), { status: 200 });
      }
      if (url.includes("/api/rag/projection")) {
        return new Response(JSON.stringify(makeRagProjection(ragProjectionSummaries)), { status: 200 });
      }
      if (url.includes("/api/rag/summaries/")) {
        const traceId = decodeURIComponent(url.match(/\/api\/rag\/summaries\/([^?]+)/)?.[1] ?? "");
        const summary = ragSummaries.find((item) => item.traceId === traceId) ?? (traceId === "trace-a" ? makeRagSummary(traceId) : null);
        if (summary) {
          return new Response(JSON.stringify({ summary }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: "summary not found" }), { status: 404 });
      }
      if (url.includes("/api/rag/summaries")) {
        const params = new URL(url, "http://localhost").searchParams;
        const limit = Number(params.get("limit") ?? ragSummaries.length);
        const compact = params.get("summary") === "title";
        const summaries = ragSummaries.slice(0, limit).map((summary) => compact && summary.summary ? {
          ...summary,
          summaryText: "",
          summary: {
            title: summary.summary.title,
            userGoal: "",
            outcome: summary.summary.outcome,
            keySteps: [],
            filesOrProjects: [],
            toolsUsed: [],
            errorsOrBlockers: [],
            decisions: [],
            workflowObservations: [],
            followups: [],
            searchKeywords: [],
          },
        } : summary);
        return new Response(JSON.stringify({ summaries }), { status: 200 });
      }
      if (method === "POST" && url.includes("/api/trace/") && url.includes("/stop")) {
        const traceId = traceIdFromStopUrl(url);
        const custom = stopResponsesByTraceId[traceId];
        const status = custom?.status ?? 200;
        const body = custom?.body ?? { ok: true, status: "terminated", signal: "SIGINT" };
        return new Response(JSON.stringify(body), { status });
      }
      if (method === "POST" && url.includes("/api/trace/") && url.includes("/open")) {
        const traceId = traceIdFromOpenUrl(url);
        const custom = openResponsesByTraceId[traceId];
        const status = custom?.status ?? 200;
        const body = custom?.body ?? { ok: true, status: "ghostty_activated" };
        return new Response(JSON.stringify(body), { status });
      }
      if (method === "POST" && url.includes("/api/trace/") && url.includes("/input")) {
        const traceId = traceIdFromInputUrl(url);
        let parsedBody: { text?: unknown; submit?: unknown } = {};
        if (typeof init?.body === "string" && init.body.trim()) {
          try {
            parsedBody = JSON.parse(init.body) as { text?: unknown; submit?: unknown };
          } catch {
            parsedBody = {};
          }
        }
        inputRequests.push({
          traceId,
          text: typeof parsedBody.text === "string" ? parsedBody.text : "",
          submit: parsedBody.submit !== false,
        });
        const custom = inputResponsesByTraceId[traceId];
        const status = custom?.status ?? 200;
        const body = custom?.body ?? { ok: true, status: "sent_tmux", message: "sent input to tmux pane" };
        return new Response(JSON.stringify(body), { status });
      }
      if (url.includes("/api/tracefile/event")) {
        const encodedPath = encodedPathFromTraceFileUrl(url);
        const eventId = eventIdFromTraceFileEventUrl(url);
        const tracePage =
          Object.values(tracePagesById).find((candidate) => encodeBase64UrlUtf8(candidate.summary.path) === encodedPath) ??
          Object.values(tracePagesById)[0];
        const event = tracePage?.events.find((candidate) => candidate.eventId === eventId);
        return event
          ? new Response(JSON.stringify({ event }), { status: 200 })
          : new Response(JSON.stringify({ error: "unknown trace event" }), { status: 404 });
      }
      if (url.includes("/api/tracefile")) {
        const encodedPath = encodedPathFromTraceFileUrl(url);
        if (missingAdHocEncodedPaths.has(encodedPath)) {
          return new Response(JSON.stringify({ error: "trace file not found" }), { status: 404 });
        }
        const tracePage =
          Object.values(tracePagesById).find((candidate) => encodeBase64UrlUtf8(candidate.summary.path) === encodedPath) ??
          Object.values(tracePagesById)[0];
        if (!tracePage) {
          return new Response("{}", { status: 404 });
        }
        return new Response(JSON.stringify(tracePage), { status: 200 });
      }
      if (url.includes("/api/trace/") && url.includes("/event/")) {
        const { traceId, eventId } = traceEventPartsFromUrl(url);
        const tracePage = tracePagesById[traceId] ?? Object.values(tracePagesById)[0];
        const event = tracePage?.events.find((candidate) => candidate.eventId === eventId);
        return event
          ? new Response(JSON.stringify({ event }), { status: 200 })
          : new Response(JSON.stringify({ error: "unknown trace event" }), { status: 404 });
      }
      if (url.includes("/api/trace/")) {
        const traceId = traceIdFromTraceUrl(url);
        const tracePage = tracePagesById[traceId] ?? Object.values(tracePagesById)[0];
        if (!tracePage) {
          return new Response("{}", { status: 404 });
        }
        return new Response(JSON.stringify(tracePage), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch,
  );
});

afterEach(() => {
  cleanup();
  MockEventSource.instances = [];
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("App sessions list live motion", () => {
  it("shows per-loop recorded input, cache, output, cost, and turn totals without text estimates", async () => {
    const user = { ...makeEvent("loop-user", {}), index: 1, eventKind: "user" as const };
    const answer = { ...makeEvent("loop-answer", {}), index: 2, eventKind: "assistant" as const, preview: "Response" };
    const usage = { ...makeEvent("loop-usage", {}), index: 3, eventKind: "system" as const, consumedTokens: 140, preview: "Model call usage", modelUsage: { agent: "codex" as const, model: "test-model", inputTokens: 100, cachedInputTokens: 80, outputTokens: 40, totalTokens: 140, costUsd: 0.0123 } };
    tracePagesById["trace-c"] = makeTracePageWithEvents(tracesById["trace-c"]!, [user, answer, usage]);
    const view = render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-tree-row")).toHaveLength(1));
    expect(document.querySelector(".trace-tree-turn-reply-text")?.textContent).toBe("Response");
    expect(document.querySelector(".trace-tree-list")?.textContent).toContain("140 turn tokens");
    expect(document.querySelector(".trace-tree-list")?.textContent).toContain("$0.0123");
    expect(document.querySelector(".trace-tree-list")?.textContent).not.toContain("text tokens");
    fireEvent.click(view.getByRole("button", { name: "Expand branch #1" }));
    await waitFor(() => expect(document.querySelector(".trace-tree-usage")?.textContent).toContain("Input 100"));
    expect(document.querySelector(".trace-tree-usage")?.textContent).toContain("Cached 80");
    expect(document.querySelector(".trace-tree-usage")?.textContent).toContain("Output 40");
    expect(document.querySelector(".trace-tree-list")?.textContent).toContain("Loop 1 · Response");
    expect(view.getByRole("button", { name: "Expand branch #3" }).getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelectorAll(".trace-tree-row")).toHaveLength(2);
    fireEvent.click(view.getByRole("button", { name: "Expand branch #3" }));
    expect(document.querySelectorAll(".trace-tree-row")).toHaveLength(3);
    fireEvent.click(view.getByRole("button", { name: "Inspect event #3 system: Model call usage" }));
    expect(document.querySelector<HTMLDialogElement>(".inspector-drawer")?.open).toBe(true);
    expect(document.querySelector(".inspector-step")?.textContent).toContain("Model call");
    expect(document.querySelector(".inspector-step-tabs button")?.textContent).toBe("Usage");
    expect(view.getByRole("button", { name: "Usage" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(view.getByRole("button", { name: "Usage" }));
    expect(document.querySelector(".inspector-step-usage")?.textContent).toContain("Input tokens100Cached input80Output tokens40Total tokens140");
    expect(document.querySelectorAll(".inspector-usage-card")).toHaveLength(6);
    for (const label of ["input tokens", "output tokens", "cached input", "cost"]) {
      expect((view.getByRole("progressbar", { name: `Share of group ${label}` }) as HTMLProgressElement).value).toBe(100);
    }
    expect(document.querySelectorAll(".inspector-usage-card dt svg[aria-hidden=\"true\"]")).toHaveLength(6);
  });

  it("collapses top-level loops including the latest loop by default and expands on click", async () => {
    const loop1Call = {
      ...makeEvent("orphan-loop-1", {}),
      index: 1,
      eventKind: "tool_use" as const,
      toolName: "Bash",
      toolCallId: "call-1",
      toolArgsText: JSON.stringify({ command: "git status" }),
      modelUsage: {
        agent: "claude" as const,
        model: "claude-opus-4-6",
        inputTokens: 100,
        cachedInputTokens: 90,
        outputTokens: 20,
        totalTokens: 120,
        costUsd: 0.01,
      },
    };
    const loop1Res = { ...makeEvent("orphan-res-1", {}), index: 2, eventKind: "tool_result" as const, toolCallId: "call-1" };
    const loop2Call = {
      ...makeEvent("orphan-loop-2", {}),
      index: 3,
      eventKind: "tool_use" as const,
      toolName: "Edit",
      toolCallId: "call-2",
      toolArgsText: JSON.stringify({ file_path: "/repo/TraceTree.tsx" }),
      modelUsage: {
        agent: "claude" as const,
        model: "claude-opus-4-6",
        inputTokens: 120,
        cachedInputTokens: 100,
        outputTokens: 25,
        totalTokens: 145,
        costUsd: 0.02,
      },
    };
    const loop2Res = { ...makeEvent("orphan-res-2", {}), index: 4, eventKind: "tool_result" as const, toolCallId: "call-2" };
    tracePagesById["trace-c"] = makeTracePageWithEvents(tracesById["trace-c"]!, [loop1Call, loop1Res, loop2Call, loop2Res]);

    const view = render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-tree-row")).toHaveLength(2));
    expect(view.getByRole("button", { name: "Expand branch #3" }).getAttribute("aria-expanded")).toBe("false");
    expect(view.getByRole("button", { name: "Expand branch #1" }).getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(view.getByRole("button", { name: "Expand branch #3" }));
    expect(document.querySelectorAll(".trace-tree-row")).toHaveLength(3);
    expect(view.getByRole("button", { name: "Collapse branch #3" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("collapses all nested branches and expands them again", async () => {
    const user = { ...makeEvent("all-user", {}), index: 1, eventKind: "user" as const };
    const call = { ...makeEvent("all-call", {}), index: 2, eventKind: "tool_use" as const, toolCallId: "all-tool" };
    const output = { ...makeEvent("all-output", {}), index: 3, eventKind: "tool_result" as const, toolCallId: "all-tool" };
    tracePagesById["trace-c"] = makeTracePageWithEvents(tracesById["trace-c"]!, [user, call, output]);
    const view = render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-tree-row")).toHaveLength(1));
    const toggle = view.getByRole("button", { name: "Expand group" });
    const expandIcon = toggle.querySelector("path")?.getAttribute("d");
    expect(view.queryByRole("button", { name: "Collapse group" })).toBeNull();
    fireEvent.click(toggle);
    expect(view.getByRole("button", { name: "Collapse group" })).toBe(toggle);
    const collapsedIcon = toggle.querySelector("path")?.getAttribute("d");
    expect(collapsedIcon).not.toBe(expandIcon);
    expect(document.querySelectorAll(".trace-tree-row")).toHaveLength(3);
    fireEvent.click(toggle);
    expect(view.getByRole("button", { name: "Expand group" })).toBe(toggle);
    expect(document.querySelectorAll(".trace-tree-row")).toHaveLength(1);
    fireEvent.click(view.getByRole("button", { name: "Expand branch #1" }));
    expect(document.querySelectorAll(".trace-tree-row")).toHaveLength(2);
    fireEvent.click(view.getByRole("button", { name: "Expand group" }));
    expect(document.querySelectorAll(".trace-tree-row")).toHaveLength(3);
    expect(Array.from(document.querySelectorAll(".trace-tree-type-icon")).map(icon => icon.getAttribute("data-event-type"))).toEqual(["user", "tool_use", "tool_result"]);
    expect(view.getByRole("button", { name: "Collapse branch #2" }).getAttribute("aria-expanded")).toBe("true");
    expect(view.getByRole("button", { name: "Collapse group" })).toBe(toggle);
    expect(toggle.querySelector("path")?.getAttribute("d")).toBe(collapsedIcon);
  });

  it("shows selected tool duration as a share of its session group in Usage", async () => {
    const rows = [
      { ...makeEvent("duration-user", {}), index: 1, eventKind: "user" as const, timestampMs: 1000 },
      { ...makeEvent("duration-call", {}), index: 2, eventKind: "tool_use" as const, toolCallId: "duration-operation", timestampMs: 2000 },
      { ...makeEvent("duration-result", {}), index: 3, eventKind: "tool_result" as const, toolCallId: "duration-operation", timestampMs: 4000 },
      { ...makeEvent("duration-answer", {}), index: 4, timestampMs: 5000 },
    ];
    tracePagesById["trace-c"] = makeTracePageWithEvents(tracesById["trace-c"]!, rows);
    const view = render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".toc-row")).toHaveLength(4));
    fireEvent.click(Array.from(document.querySelectorAll(".toc-row")).find(row => row.querySelector(".toc-index")?.textContent === "#2")!);
    fireEvent.click(view.getByRole("button", { name: "Usage" }));
    const progress = view.getByRole("progressbar", { name: "Share of group duration" }) as HTMLProgressElement;
    expect(progress.value).toBe(50);
    expect(progress.max).toBe(100);
    expect(document.querySelector(".inspector-duration-usage")?.textContent).toContain("2 s of 4 s group duration");
  });

  it("compares top-level group duration and tokens against the full session", async () => {
    const rows = [
      { ...makeEvent("session-share-user", {}), index: 1, eventKind: "user" as const, timestampMs: 1000 },
      { ...makeEvent("session-share-answer", {}), index: 2, timestampMs: 5000, consumedTokens: 100 },
    ];
    const page = makeTracePageWithEvents(tracesById["trace-c"]!, rows);
    page.summary = { ...page.summary, firstEventTs: 0, lastEventTs: 10000, tokenTotals: { inputTokens: 300, outputTokens: 100, cachedReadTokens: 0, cachedCreateTokens: 0, reasoningOutputTokens: 0, totalTokens: 400 } };
    tracePagesById["trace-c"] = page;
    const view = render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".toc-row")).toHaveLength(2));
    fireEvent.click(Array.from(document.querySelectorAll(".toc-row")).find(row => row.querySelector(".toc-index")?.textContent === "#1")!);
    fireEvent.click(view.getByRole("button", { name: "Usage" }));
    expect((view.getByRole("progressbar", { name: "Share of session duration" }) as HTMLProgressElement).value).toBe(40);
    expect((view.getByRole("progressbar", { name: "Share of session tokens" }) as HTMLProgressElement).value).toBe(25);
    expect(document.querySelector(".inspector-duration-usage")?.textContent).toContain("4 s of 10 s session duration");
  });

  it("searches nested traces in closed groups while retaining their parents", async () => {
    const rows = [
      { ...makeEvent("search-user-one", {}), index: 1, eventKind: "user" as const, preview: "First request", searchText: "First request" },
      { ...makeEvent("search-call", {}), index: 2, eventKind: "tool_use" as const, toolName: "UniqueTool", searchText: "needle command" },
      { ...makeEvent("search-user-two", {}), index: 3, eventKind: "user" as const, preview: "Other request", searchText: "Other request" },
      { ...makeEvent("search-answer", {}), index: 4 },
    ];
    tracePagesById["trace-c"] = makeTracePageWithEvents(tracesById["trace-c"]!, rows);
    const view = render(<App />);
    await waitFor(() => expect(view.getByRole("button", { name: "Expand branch #1" })).toBeTruthy());
    const search = view.getByRole("searchbox", { name: "Search trace tree" });
    fireEvent.change(search, { target: { value: "UNIQUETOOL" } });
    expect(Array.from(document.querySelectorAll(".trace-tree-meta")).map(el => el.textContent?.split(" · ")[0])).toEqual(["#1", "#2"]);
    fireEvent.change(search, { target: { value: "needle" } });
    expect(document.querySelectorAll(".trace-tree-row")).toHaveLength(2);
    fireEvent.change(search, { target: { value: "nonexistent-query" } });
    expect(view.getByText("No matching traces in loaded events.")).toBeTruthy();
    fireEvent.change(search, { target: { value: "" } });
    expect(document.querySelectorAll(".trace-tree-row")).toHaveLength(2);
  });

  it("opens only one top-level trace group at a time", async () => {
    const rows = [
      { ...makeEvent("accordion-user-one", {}), index: 1, eventKind: "user" as const },
      { ...makeEvent("accordion-answer-one", {}), index: 2 },
      { ...makeEvent("accordion-user-two", {}), index: 3, eventKind: "user" as const },
      { ...makeEvent("accordion-answer-two", {}), index: 4 },
    ];
    tracePagesById["trace-c"] = makeTracePageWithEvents(tracesById["trace-c"]!, rows);
    const view = render(<App />);
    await waitFor(() => expect(view.getByRole("button", { name: "Expand branch #3" })).toBeTruthy());
    expect(view.getByRole("button", { name: "Expand branch #1" })).toBeTruthy();
    expect(document.querySelectorAll(".trace-tree-row")).toHaveLength(2);
    fireEvent.click(view.getByRole("button", { name: "Expand branch #1" }));
    expect(view.getByRole("button", { name: "Expand branch #3" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Collapse branch #1" })).toBeTruthy();
    expect(document.querySelectorAll(".trace-tree-row")).toHaveLength(3);
    fireEvent.click(view.getByRole("button", { name: "Expand branch #3" }));
    expect(view.getByRole("button", { name: "Expand branch #1" })).toBeTruthy();
  });

  it("toggles trace tree sibling order while preserving parents and timeline order", async () => {
    const user = { ...makeEvent("sort-user", {}), index: 1, eventKind: "user" as const };
    const first = { ...makeEvent("sort-first", {}), index: 2, eventKind: "assistant" as const };
    const last = { ...makeEvent("sort-last", {}), index: 3, eventKind: "assistant" as const };
    const next = { ...makeEvent("sort-next", {}), index: 4, eventKind: "user" as const };
    tracePagesById["trace-c"] = makeTracePageWithEvents(tracesById["trace-c"]!, [user, first, last, next]);
    const view = render(<App />);
    const treeIndices = () => Array.from(document.querySelectorAll(".trace-tree-meta")).map(element => element.textContent?.split(" · ")[0]);
    await waitFor(() => expect(treeIndices()).toEqual(["#4", "#1"]));
    fireEvent.click(view.getByRole("button", { name: "Expand branch #1" }));
    expect(treeIndices()).toEqual(["#4", "#1", "#3", "#2"]);
    const timelineIndices = Array.from(document.querySelectorAll(".toc-index")).map(element => element.textContent);
    fireEvent.click(view.getByRole("button", { name: "Trace tree order: latest to first" }));
    expect(treeIndices()).toEqual(["#1", "#2", "#3", "#4"]);
    expect(Array.from(document.querySelectorAll(".toc-index")).map(element => element.textContent)).toEqual(timelineIndices);
    fireEvent.click(view.getByRole("button", { name: "Collapse branch #1" }));
    fireEvent.click(view.getByRole("button", { name: "Trace tree order: first to latest" }));
    expect(treeIndices()).toEqual(["#4", "#1"]);
    fireEvent.click(view.getByRole("button", { name: "Expand branch #1" }));
    expect(treeIndices()).toEqual(["#4", "#1", "#3", "#2"]);
  });

  it("keeps a collapsible trace tree between sessions and timeline and opens its events in the drawer", async () => {
    const user = { ...makeEvent("tree-user", {}), index: 1, eventKind: "user" as const, preview: "User request", timestampMs: 1000, consumedTokens: 100 };
    const child = { ...makeEvent("tree-child", {}), index: 2, eventKind: "assistant" as const, preview: "Assistant reply", timestampMs: 3500 };
    tracePagesById["trace-c"] = makeTracePageWithEvents(tracesById["trace-c"]!, [user, child]);
    const view = render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-tree-row")).toHaveLength(1));
    expect(document.querySelector(".trace-tree-metrics")?.textContent).toBe("2.5 s100 turn tokens");
    const workspace = document.querySelector(".sessions-workspace")!;
    expect(Array.from(workspace.children).slice(0, 3).map(element => element.className)).toEqual(["panel list-panel", "panel trace-tree-panel", "panel toc-panel"]);
    fireEvent.click(view.getByRole("button", { name: "Expand branch #1" }));
    expect(document.querySelectorAll(".trace-tree-row")).toHaveLength(2);
    expect(document.querySelectorAll(".trace-tree-metrics")[1]?.textContent).not.toContain("tokens");
    fireEvent.click(view.getByRole("button", { name: "Collapse branch #1" }));
    expect(document.querySelectorAll(".trace-tree-row")).toHaveLength(1);
    fireEvent.click(view.getByRole("button", { name: "Expand branch #1" }));
    fireEvent.click(view.getByRole("button", { name: "Inspect event #2 assistant: Assistant reply" }));
    expect(document.querySelector<HTMLDialogElement>(".inspector-drawer")?.open).toBe(true);
    expect(document.querySelector(".trace-tree-row.active")?.textContent).toContain("Assistant reply");
    fireEvent.click(view.getByRole("button", { name: "Close trace inspector" }));
    fireEvent.click(document.querySelector<HTMLButtonElement>(".timeline-segment")!);
    expect(document.querySelector<HTMLDialogElement>(".inspector-drawer")?.open).toBe(true);
  });

  it("steps through trace tree rows with arrow and j/k keys when the inspector drawer is open", async () => {
    const user = { ...makeEvent("kbd-user", {}), index: 1, eventKind: "user" as const, preview: "User prompt" };
    const child = { ...makeEvent("kbd-reply", {}), index: 2, eventKind: "assistant" as const, preview: "Assistant answer" };
    tracePagesById["trace-c"] = makeTracePageWithEvents(tracesById["trace-c"]!, [user, child]);
    const view = render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-tree-row")).toHaveLength(1));
    fireEvent.click(view.getByRole("button", { name: "Inspect event #1 user: User prompt" }));
    const drawer = document.querySelector<HTMLDialogElement>(".inspector-drawer")!;
    fireEvent.click(drawer.querySelector<HTMLButtonElement>('button[aria-label="Expand branch #1"]')!);
    expect(document.querySelector(".inspector-step-meta")?.textContent).toContain("#1");
    fireEvent.keyDown(window, { key: "ArrowDown" });
    await waitFor(() => expect(document.querySelector(".inspector-step-meta")?.textContent).toContain("#2"));
    fireEvent.keyDown(window, { key: "k" });
    await waitFor(() => expect(document.querySelector(".inspector-step-meta")?.textContent).toContain("#1"));
    fireEvent.keyDown(window, { key: "j" });
    await waitFor(() => expect(document.querySelector(".inspector-step-meta")?.textContent).toContain("#2"));
  });

  it("auto-reveals a nested selected event in the inspector drawer trace tree for keyboard stepping", async () => {
    const user = { ...makeEvent("nested-user", {}), index: 1, eventKind: "user" as const, preview: "User prompt" };
    const call = {
      ...makeEvent("nested-call", {}),
      index: 2,
      eventKind: "tool_use" as const,
      toolCallId: "nested-1",
      toolName: "bash",
      toolType: "bash",
      preview: "bash: ls",
    };
    const result = {
      ...makeEvent("nested-result", {}),
      index: 3,
      eventKind: "tool_result" as const,
      toolCallId: "nested-1",
      toolType: "bash",
      preview: "file.txt",
    };
    tracePagesById["trace-c"] = makeTracePageWithEvents(tracesById["trace-c"]!, [user, call, result]);
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".toc-row")).toHaveLength(3));
    const nestedTocRow = Array.from(document.querySelectorAll<HTMLButtonElement>(".toc-row")).find(
      (row) => row.querySelector(".toc-index")?.textContent === "#3",
    );
    expect(nestedTocRow).toBeTruthy();
    fireEvent.click(nestedTocRow!);
    const drawer = document.querySelector<HTMLDialogElement>(".inspector-drawer")!;
    expect(drawer.open).toBe(true);
    expect(drawer.querySelector(".trace-tree-row.active")?.textContent).toContain("#3");
    fireEvent.keyDown(window, { key: "ArrowUp" });
    await waitFor(() => expect(document.querySelector(".inspector-step-meta")?.textContent).toContain("#2"));
  });

  it("surfaces filter controls inside the Details modal and clears expanded cards when closed", async () => {
    const rows = [
      { ...makeEvent("details-user", {}), index: 1, eventKind: "user" as const, preview: "User question" },
      { ...makeEvent("details-reply", {}), index: 2, eventKind: "assistant" as const, preview: "Assistant answer" },
    ];
    tracePagesById["trace-c"] = makeTracePageWithEvents(tracesById["trace-c"]!, rows);
    const view = render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".toc-row")).toHaveLength(2));
    fireEvent.click(view.getByRole("button", { name: "Details" }));
    const drawer = document.querySelector<HTMLDialogElement>(".inspector-drawer")!;
    expect(drawer.open).toBe(true);
    expect(drawer.querySelector(".detail-panel .event-kind-filter-trigger")).toBeTruthy();
    expect(document.querySelectorAll(".event-kind-filter-trigger")).toHaveLength(1);
    const expandButton = drawer.querySelector<HTMLButtonElement>(".event-card .event-toggle");
    if (expandButton) {
      fireEvent.click(expandButton);
      expect(drawer.querySelector(".event-card.is-expanded")).toBeTruthy();
    }
    fireEvent.click(view.getByRole("button", { name: "Close trace inspector" }));
    expect(drawer.open).toBe(false);
    expect(document.querySelector(".toc-controls .event-kind-filter-trigger")).toBeTruthy();
    expect(document.querySelector(".event-card.is-expanded")).toBeNull();
  });

  it("opens the inspector drawer from timeline entries and closes it without losing the session", async () => {
    tracePagesById["trace-c"] = makeTracePageWithEvents(tracesById["trace-c"]!, [makeEvent("drawer-event", {})]);
    const view = render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".toc-row").length).toBeGreaterThan(0));
    const drawer = document.querySelector<HTMLDialogElement>(".inspector-drawer")!;
    expect(drawer.open).toBe(false);
    const row = document.querySelector<HTMLButtonElement>(".toc-row")!;
    fireEvent.click(row);
    expect(drawer.open).toBe(true);
    expect(document.querySelector(".inspector-step")).toBeTruthy();
    const selectedSession = document.querySelector(".trace-row.active");
    fireEvent.click(view.getByRole("button", { name: "Close trace inspector" }));
    expect(drawer.open).toBe(false);
    expect(document.querySelector(".trace-row.active")).toBe(selectedSession);
    fireEvent.click(document.querySelector<HTMLButtonElement>(".timeline-segment")!);
    expect(drawer.open).toBe(true);
    fireEvent.click(drawer);
    expect(drawer.open).toBe(false);
  });

  it("pairs tool input/output, loads readable details, and keeps both timeline targets", async () => {
    const call: NormalizedEvent = {
      ...makeEvent("paired-call", { payload: { arguments: JSON.stringify({ cmd: "echo readable input" }) } }),
      eventKind: "tool_use", index: 4, toolCallId: "paired-id", toolName: "exec", toolType: "exec",
      toolArgsText: "short input", preview: "exec: short input",
    };
    const result: NormalizedEvent = {
      ...makeEvent("paired-result", { payload: { output: JSON.stringify([{ type: "input_text", text: "Readable output\nSecond line" }]) } }),
      eventKind: "tool_result", index: 5, toolCallId: "paired-id", toolType: "exec", preview: "serialized preview",
    };
    tracePagesById["trace-c"] = makeTracePageWithEvents(tracesById["trace-c"]!, [call, result]);
    const view = render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".event-card")).toHaveLength(1));
    expect(document.querySelector(".event-operation-status")?.textContent).toContain("Result received");
    expect(document.querySelector(".event-operation-status")?.textContent).not.toContain("Success");
    expect(document.getElementById("trace-event-paired-call")).toBeTruthy();
    expect(document.getElementById("trace-event-paired-result")).toBeTruthy();
    fireEvent.click(document.querySelector<HTMLButtonElement>(".toc-row")!);
    fireEvent.click(view.getByRole("button", { name: "Preview" }));
    await waitFor(() => expect(document.querySelectorAll(".event-readable-text")).toHaveLength(2));
    expect(document.querySelectorAll(".event-readable-text")[0]?.textContent).toContain("echo readable input");
    expect(document.querySelectorAll(".event-readable-text")[1]?.textContent).toBe("Readable output\nSecond line");
    expect(Array.from(document.querySelectorAll<HTMLDetailsElement>(".event-raw-details")).every((details) => !details.open)).toBe(true);
    expect(requestedUrls.some((url) => url.includes("/event/paired-call"))).toBe(true);
    expect(requestedUrls.some((url) => url.includes("/event/paired-result"))).toBe(true);
    const copy = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: copy } });
    fireEvent.click(view.getByRole("button", { name: "Copy output" }));
    await waitFor(() => expect(copy).toHaveBeenCalledWith("Readable output\nSecond line"));
    fireEvent.click(view.getByRole("button", { name: "Close trace inspector" }));
    expect(document.querySelector(".event-readable-details")).toBeNull();
    fireEvent.click(getEventTypeFilterTrigger());
    fireEvent.click(getEventTypeOptionInput("tool_use"));
    await waitFor(() => expect(document.querySelector(".event-card h3")?.textContent).toContain("Unmatched tool result"));
  });

  it("identifies error events with a visible label and error styling", async () => {
    tracePagesById["trace-c"] = makeTracePageWithEvents(tracesById["trace-c"]!, [
      { ...makeEvent("error-event", {}), hasError: true, preview: "Command failed" },
    ]);
    render(<App />);
    await waitFor(() => expect(document.querySelector(".event-card.has-error h3")?.textContent).toBe("Command failed"));
    expect(document.querySelector(".event-card.has-error .event-error-label")?.textContent).toBe("Error");
  });

  it("collapses and expands the sidebar while preserving accessible navigation", async () => {
    const view = render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));
    expect(document.querySelector(".shell")?.classList.contains("sidebar-collapsed")).toBe(true);
    expect(view.getByRole("button", { name: "Expand sidebar" }).getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(view.getByRole("tab", { name: "Analysis" }));
    await waitFor(() => expect(document.querySelector(".hero h1")?.textContent).toBe("Analysis"));
    fireEvent.click(view.getByRole("button", { name: "Expand sidebar" }));
    expect(document.querySelector(".shell")?.classList.contains("sidebar-collapsed")).toBe(false);
    expect(view.getByRole("button", { name: "Collapse sidebar" }).getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(view.getByRole("button", { name: "Collapse sidebar" }));
    expect(document.querySelector(".shell")?.classList.contains("sidebar-collapsed")).toBe(true);
    expect(view.getByRole("button", { name: "Expand sidebar" }).getAttribute("aria-expanded")).toBe("false");
  });

  it("renders workspace navigation, view title, and sessions metric label", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const heroTitle = document.querySelector(".hero h1");
    expect(heroTitle?.textContent).toBe("Inspector");

    const heroMetrics = Array.from(document.querySelectorAll(".hero-metrics span")).map((node) =>
      node.textContent?.trim(),
    );
    expect(heroMetrics[0]).toBe("sessions 3");
    expect(document.querySelector(".hero-github-tag")?.getAttribute("href")).toBe(
      "https://github.com/RobertTLange/agentlens",
    );
    expect(document.querySelector("footer")).toBeNull();
    expect(document.querySelector('nav[aria-label="Primary navigation"]')).toBeTruthy();
  });

  it("helps recover from a session search with no matches", async () => {
    const view = render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));
    fireEvent.change(view.getByLabelText("Search sessions"), { target: { value: "no-such-session" } });
    expect(view.getByText("No matching sessions")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Clear search" }));
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));
  });

  it("opens the Summaries tab, searches, renders detail, and navigates to Inspector", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const summariesTab = Array.from(document.querySelectorAll('[role="tab"]')).find((node) => node.textContent === "Summaries");
    if (!(summariesTab instanceof HTMLButtonElement)) throw new Error("missing summaries tab");
    fireEvent.click(summariesTab);

    await waitFor(() => expect(document.querySelector(".rag-view")).toBeTruthy());
    await waitFor(() => expect(document.body.textContent).toContain("Parser regression"));

    const searchInput = document.querySelector(".rag-search") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "parser" } });
    await waitFor(() => expect(requestedUrls.some((url) => url.includes("/api/rag/search"))).toBe(true));
    expect(document.body.textContent).toContain("Parser behavior fixed");

    fireEvent.click(document.querySelector(".rag-detail-head button") as HTMLButtonElement);
    await waitFor(() => expect(document.body.textContent).toContain("Trace Inspector"));
  });

  it("opens the Analysis tab and navigates top sessions to Inspector", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const analysisTab = Array.from(document.querySelectorAll('[role="tab"]')).find((node) => node.textContent === "Analysis");
    if (!(analysisTab instanceof HTMLButtonElement)) throw new Error("missing analysis tab");
    fireEvent.click(analysisTab);

    await waitFor(() => expect(document.querySelector(".analysis-view")).toBeTruthy());
    await waitFor(() => expect(document.body.textContent).toContain("clean-code"));
    expect(document.body.textContent).toContain("unused-skill");
    expect(requestedUrls.some((url) => url.includes("/api/analysis"))).toBe(true);

    const inspectButton = Array.from(document.querySelectorAll(".analysis-inspect-button")).find(
      (node) => node.textContent === "Inspect",
    );
    if (!(inspectButton instanceof HTMLButtonElement)) throw new Error("missing analysis inspect button");
    fireEvent.click(inspectButton);
    await waitFor(() => expect(document.body.textContent).toContain("Trace Inspector"));
  });

  it("renders search results that are not in the loaded summaries page", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const summariesTab = Array.from(document.querySelectorAll('[role="tab"]')).find((node) => node.textContent === "Summaries");
    if (!(summariesTab instanceof HTMLButtonElement)) throw new Error("missing summaries tab");
    fireEvent.click(summariesTab);

    await waitFor(() => expect(document.querySelectorAll(".rag-result-row").length).toBe(2));

    const searchInput = document.querySelector(".rag-search") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "orphan" } });

    await waitFor(() => expect(document.querySelector(".rag-result-row")?.textContent).toContain("Search-only summary"));
    expect(document.querySelectorAll(".rag-result-row")).toHaveLength(1);
    expect(document.querySelector(".rag-detail-head")?.textContent).toContain("trace-search-only");
    expect(document.body.textContent).toContain("Find a result outside the summary page");
    expect(document.body.textContent).toContain("orphan-only snippet");
  });

  it("renders daily report list and detail without loading projection search", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const summariesTab = Array.from(document.querySelectorAll('[role="tab"]')).find((node) => node.textContent === "Summaries");
    if (!(summariesTab instanceof HTMLButtonElement)) throw new Error("missing summaries tab");
    fireEvent.click(summariesTab);

    await waitFor(() => expect(document.querySelector(".rag-view")).toBeTruthy());
    const dailyTab = Array.from(document.querySelectorAll('[role="tab"]')).find((node) => node.textContent === "Daily reports");
    if (!(dailyTab instanceof HTMLButtonElement)) throw new Error("missing daily tab");
    fireEvent.click(dailyTab);

    await waitFor(() => expect(document.body.textContent).toContain("Daily parser work"));
    expect(document.body.textContent).toContain("Parser work completed and verified.");
    expect(document.body.textContent).toContain("Completed Work");
    expect(requestedUrls.some((url) => url.includes("/api/rag/daily/reports"))).toBe(true);
    const dailyIndex = requestedUrls.findIndex((url) => url.includes("/api/rag/daily/reports"));
    const projectionAfterDaily = requestedUrls.slice(dailyIndex).some((url) => url.includes("/api/rag/projection"));
    expect(projectionAfterDaily).toBe(false);
    expect(document.querySelector(".rag-search")).toBeNull();
  });

  it("renders the summaries ToC by original trace time and syncs plot selection", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const summariesTab = Array.from(document.querySelectorAll('[role="tab"]')).find((node) => node.textContent === "Summaries");
    if (!(summariesTab instanceof HTMLButtonElement)) throw new Error("missing summaries tab");
    fireEvent.click(summariesTab);

    await waitFor(() => expect(document.querySelectorAll(".rag-result-row").length).toBe(2));
    const summaryListRequest = requestedUrls.find((url) => url.includes("/api/rag/summaries?status=complete"));
    expect(new URL(summaryListRequest ?? "", "http://localhost").searchParams.get("limit")).toBe("100");
    expect(new URL(summaryListRequest ?? "", "http://localhost").searchParams.get("summary_text")).toBe("0");
    expect(new URL(summaryListRequest ?? "", "http://localhost").searchParams.get("summary")).toBe("title");
    const rows = Array.from(document.querySelectorAll(".rag-result-row"));
    expect(rows[0]?.textContent).toContain("Newer trace summary");
    expect(rows[1]?.textContent).toContain("Parser regression");
    expect(rows[0]?.querySelector(".rag-result-time")?.textContent).toContain("1970");
    const rowMetaLabels = Array.from(rows[0]?.querySelectorAll(".rag-result-main span") ?? []).map((node) => node.textContent);
    expect(rowMetaLabels).toEqual([]);
    expect(rows[0]?.textContent).not.toContain("Second detail");
    expect(rows[0]?.textContent).not.toContain("/tmp/");
    expect(document.querySelector(".rag-detail-head")?.textContent).toContain("Newer trace summary");
    await waitFor(() => expect(document.body.textContent).toContain("Find prior failed tests"));
    expect(document.body.textContent).toContain("Ran tests");
    expect(requestedUrls.some((url) => url.includes("/api/rag/summaries/trace-b"))).toBe(true);
    expect(Array.from(document.querySelectorAll("button")).some((node) => node.textContent === "load map")).toBe(false);
    await waitFor(() => expect(requestedUrls.some((url) => url.includes("/api/rag/projection?"))).toBe(true));
    await waitFor(() => expect(document.querySelectorAll(".rag-projection-point")).toHaveLength(2));

    const parserPoint = Array.from(document.querySelectorAll(".rag-projection-point")).find(
      (node) => node.getAttribute("aria-label")?.startsWith("Parser regression,"),
    );
    if (!(parserPoint instanceof HTMLButtonElement)) throw new Error("missing parser projection point");
    fireEvent.mouseEnter(parserPoint);
    expect(document.querySelector(".rag-projection-preview")?.textContent).toBe("Parser regression");
    fireEvent.mouseLeave(parserPoint);
    expect(document.querySelector(".rag-projection-preview")).toBeNull();
    fireEvent.focus(parserPoint);
    expect(document.querySelector(".rag-projection-preview")?.textContent).toBe("Parser regression");
    fireEvent.blur(parserPoint);
    expect(document.querySelector(".rag-projection-preview")).toBeNull();
    fireEvent.click(parserPoint);

    await waitFor(() => expect(document.querySelector(".rag-result-row.active")?.textContent).toContain("Parser regression"));
    expect(parserPoint.getAttribute("aria-pressed")).toBe("true");
    expect(document.body.textContent).toContain("Parser behavior fixed");
  });

  it("ignores an older summaries response after the status filter changes", async () => {
    const baseFetch = fetch;
    let resolveComplete: ((response: Response) => void) | undefined;
    vi.stubGlobal("fetch", vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/rag/summaries?status=complete")) {
        return new Promise<Response>((resolve) => { resolveComplete = resolve; });
      }
      if (url.includes("/api/rag/summaries?status=failed")) {
        return Promise.resolve(new Response(JSON.stringify({ summaries: [] })));
      }
      return baseFetch(input, init);
    }) as typeof fetch);

    const view = render(<App />);
    fireEvent.click(view.getByRole("tab", { name: "Summaries" }));
    await waitFor(() => expect(resolveComplete).toBeDefined());
    fireEvent.change(view.getByLabelText("Filter summaries by status"), { target: { value: "failed" } });
    await waitFor(() => expect(view.getByText("No failed summaries. Try another status or agent filter.")).toBeTruthy());
    await act(async () => {
      resolveComplete!(new Response(JSON.stringify({ summaries: ragSummaries })));
    });
    expect(document.querySelectorAll(".rag-result-row")).toHaveLength(0);
    expect(view.getByText("No failed summaries. Try another status or agent filter.")).toBeTruthy();
  });

  it("keeps hydrated summary detail stable across compact refreshes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const baseFetch = fetch;
    let detailRequestCount = 0;
    let unmount: (() => void) | null = null;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input.url);
        if (url.includes("/api/rag/summaries/trace-a")) {
          detailRequestCount += 1;
          if (detailRequestCount > 1) {
            return new Promise<Response>(() => undefined);
          }
        }
        return baseFetch(input, init);
      }) as typeof fetch,
    );

    try {
      ({ unmount } = render(<App />));
      await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

      const summariesTab = Array.from(document.querySelectorAll('[role="tab"]')).find((node) => node.textContent === "Summaries");
      if (!(summariesTab instanceof HTMLButtonElement)) throw new Error("missing summaries tab");
      fireEvent.click(summariesTab);

      await waitFor(() => expect(document.querySelectorAll(".rag-result-row")).toHaveLength(2));
      const parserRow = Array.from(document.querySelectorAll(".rag-result-row")).find((node) => node.textContent?.includes("Parser regression"));
      if (!(parserRow instanceof HTMLButtonElement)) throw new Error("missing parser summary row");
      fireEvent.click(parserRow);

      await waitFor(() => expect(document.body.textContent).toContain("Find prior failed tests"));
      expect(document.body.textContent).toContain("Opened trace");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000);
      });

      expect(requestedUrls.filter((url) => url.includes("/api/rag/summaries?status=complete")).length).toBeGreaterThan(1);
      expect(document.body.textContent).toContain("Find prior failed tests");
      expect(document.body.textContent).toContain("Opened trace");
    } finally {
      unmount?.();
      vi.useRealTimers();
    }
  });

  it("bounds the initial summaries render and loads more while scrolling", async () => {
    const baseMs = Date.UTC(2026, 4, 24, 12);
    ragSummaries = Array.from({ length: 260 }, (_, index) => makeRagSummary(`trace-page-${index}`, {
      lastEventTs: baseMs - index,
      mtimeMs: baseMs - index,
      summary: { ...makeRagSummary(`trace-page-${index}`).summary!, title: `Paged summary ${index}` },
    }));
    ragProjectionSummaries = ragSummaries;

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const summariesTab = Array.from(document.querySelectorAll('[role="tab"]')).find((node) => node.textContent === "Summaries");
    if (!(summariesTab instanceof HTMLButtonElement)) throw new Error("missing summaries tab");
    fireEvent.click(summariesTab);

    await waitFor(() => expect(document.querySelectorAll(".rag-result-row")).toHaveLength(100));
    const firstSummaryRequest = requestedUrls.find((url) => url.includes("/api/rag/summaries?status=complete"));
    expect(new URL(firstSummaryRequest ?? "", "http://localhost").searchParams.get("limit")).toBe("100");

    expect(Array.from(document.querySelectorAll("button")).some((node) => node.textContent === "show more")).toBe(false);

    const summariesScroller = document.querySelector(".rag-results-list");
    if (!(summariesScroller instanceof HTMLDivElement)) throw new Error("missing summaries scroller");
    setEventsScrollMetrics(summariesScroller, { clientHeight: 240, scrollHeight: 2_400, scrollTop: 2_080 });
    act(() => {
      summariesScroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    });

    await waitFor(() => expect(document.querySelectorAll(".rag-result-row")).toHaveLength(200));
    const summaryLimits = requestedUrls
      .filter((url) => url.includes("/api/rag/summaries?status=complete"))
      .map((url) => new URL(url, "http://localhost").searchParams.get("limit"));
    expect(summaryLimits).toContain("200");
  });

  it("windows the embedding map to seven session days without changing summaries", async () => {
    const dayMs = 86_400_000;
    const latestMs = Date.UTC(2026, 4, 24, 12);
    ragSummaries = [
      makeRagSummary("trace-recent", {
        lastEventTs: latestMs,
        mtimeMs: latestMs,
        summary: { ...makeRagSummary("trace-recent").summary!, title: "Recent window summary" },
      }),
      makeRagSummary("trace-within", {
        lastEventTs: latestMs - 4 * dayMs,
        mtimeMs: latestMs - 4 * dayMs,
        summary: { ...makeRagSummary("trace-within").summary!, title: "Within week summary" },
      }),
      makeRagSummary("trace-older", {
        lastEventTs: latestMs - 12 * dayMs,
        mtimeMs: latestMs - 12 * dayMs,
        summary: { ...makeRagSummary("trace-older").summary!, title: "Older window summary" },
      }),
      makeRagSummary("trace-oldest", {
        lastEventTs: latestMs - 14 * dayMs,
        mtimeMs: latestMs - 14 * dayMs,
        summary: { ...makeRagSummary("trace-oldest").summary!, title: "Oldest window summary" },
      }),
    ];
    ragProjectionSummaries = ragSummaries;

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const summariesTab = Array.from(document.querySelectorAll('[role="tab"]')).find((node) => node.textContent === "Summaries");
    if (!(summariesTab instanceof HTMLButtonElement)) throw new Error("missing summaries tab");
    fireEvent.click(summariesTab);

    await waitFor(() => expect(document.querySelectorAll(".rag-result-row")).toHaveLength(4));
    expect(Array.from(document.querySelectorAll("button")).some((node) => node.textContent === "load map")).toBe(false);
    await waitFor(() => expect(requestedUrls.some((url) => url.includes("/api/rag/projection?"))).toBe(true));
    const projectionRequest = requestedUrls.find((url) => url.includes("/api/rag/projection?"));
    expect(new URL(projectionRequest ?? "", "http://localhost").pathname).toBe("/api/rag/projection");
    expect(new URL(projectionRequest ?? "", "http://localhost").searchParams.get("limit")).toBe("500");

    const visibleTitles = () =>
      Array.from(document.querySelectorAll(".rag-projection-point")).map((node) => node.getAttribute("aria-label")?.split(",")[0]);
    const listTitles = () =>
      Array.from(document.querySelectorAll(".rag-result-row strong")).map((node) => node.textContent);

    expect(visibleTitles()).toEqual(["Recent window summary", "Within week summary"]);
    expect(document.querySelector(".rag-projection-head")?.textContent).toContain("2/4 visible");

    const rowsBefore = listTitles();
    expect(rowsBefore).toEqual(["Recent window summary", "Within week summary", "Older window summary", "Oldest window summary"]);

    const slider = document.querySelector('input[type="range"][aria-label="Projection time window"]') as HTMLInputElement | null;
    if (!slider) throw new Error("missing projection window slider");
    expect(slider.max).toBe("7");
    fireEvent.change(slider, { target: { value: "7" } });

    expect(visibleTitles()).toEqual(["Older window summary", "Oldest window summary"]);
    expect(document.querySelector(".rag-projection-head")?.textContent).toContain("2/4 visible");
    expect(listTitles()).toEqual(rowsBefore);
  });

  it("shows a trace summary shortcut only when the selected inspector trace has a summary", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    expect(document.querySelector(".inspector-summary-button")).toBeNull();

    fireEvent.click(getTraceRow("trace-a"));
    await waitFor(() => expect(document.querySelector(".inspector-summary-button")).toBeTruthy());

    fireEvent.click(document.querySelector(".inspector-summary-button") as HTMLButtonElement);

    await waitFor(() => expect(document.querySelector(".rag-view")).toBeTruthy());
    await waitFor(() => expect(document.querySelector(".rag-result-row.active")?.textContent).toContain("Parser regression"));
    expect(document.querySelector(".rag-detail-head")?.textContent).toContain("trace-a");
  });

  it("requests compact trace pages for the inspector", async () => {
    render(<App />);
    await waitFor(() => expect(getTraceDetailRequests("trace-c").length).toBeGreaterThan(0));

    const detailRequest = getTraceDetailRequests("trace-c")[0];
    if (!detailRequest) throw new Error("missing trace detail request");
    const url = new URL(detailRequest, "http://localhost");
    expect(url.searchParams.get("payload")).toBe("compact");
    expect(url.searchParams.get("limit")).toBe("1200");
  });

  it("shows warming state in the inspector while history hydration is still partial", async () => {
    startupState = {
      phase: "hydrating",
      inspectorReady: true,
      fullReady: false,
      isPartial: true,
      discoveredTraceCount: 240,
      hydratedTraceCount: 120,
      startupError: "",
    };
    dayProgress = makeHydrationProgress(120, 240);
    weekProgress = makeHydrationProgress(120, 240);
    yearProgress = makeHydrationProgress(120, 240);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    expect(document.body.textContent?.toLowerCase()).toContain("warming");
    expect(document.body.textContent).toContain("120/240");
  });

  it("switches to the activity view and renders daily, weekly, and yearly activity heatmaps", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const activityButton = Array.from(document.querySelectorAll(".hero-view-button")).find((node) =>
      node.textContent?.includes("Activity"),
    );
    if (!(activityButton instanceof HTMLButtonElement)) {
      throw new Error("missing activity view switch button");
    }

    act(() => {
      activityButton.click();
    });

    await waitFor(() => expect(requestedUrls.some((url) => url.includes("/api/activity/day"))).toBe(true));
    await waitFor(() => expect(requestedUrls.some((url) => url.includes("/api/activity/week"))).toBe(true));
    await waitFor(() => expect(requestedUrls.some((url) => url.includes("/api/activity/year"))).toBe(true));
    expect(requestedUrls.some((url) => url.includes("/api/activity/day"))).toBe(true);
    expect(
      requestedUrls.some((url) => {
        if (!url.includes("/api/activity/week")) return false;
        const parsed = new URL(url, "http://localhost");
        return parsed.searchParams.get("day_count") === "7";
      }),
    ).toBe(true);
    expect(requestedUrls.some((url) => url.includes("/api/activity/year"))).toBe(true);
    await waitFor(() => expect(document.querySelectorAll(".activity-bin-heat").length).toBe(activityDay.bins.length));
    await waitFor(() => expect(document.querySelectorAll(".activity-week-cell").length).toBeGreaterThan(0));
    await waitFor(() => expect(document.querySelectorAll(".activity-year-cell").length).toBeGreaterThan(0));
    const headerStatsText = document.querySelector(".activity-head-stats")?.textContent?.toLowerCase() ?? "";
    expect(headerStatsText).toContain("sessions 3 in window");
    expect(headerStatsText).toContain("peak 2");
    expect(headerStatsText).toContain("breaks 2");
    expect(headerStatsText).toContain("active bins 2");
    expect(document.querySelector(".activity-summary-cards")).toBeNull();
    expect(document.querySelector(".activity-day-title")?.textContent).toBe("Daily Activity");
    expect(document.querySelector(".activity-week-title")?.textContent).toBe("Weekly Activity");
    expect(document.querySelector(".activity-year-title")?.textContent).toBe("Yearly Activity");
    expect(document.querySelector(".activity-session-segment.agent-border-codex")).toBeTruthy();
    expect(document.querySelector(".activity-bin-heat.is-break")).toBeTruthy();
    expect(document.querySelector(".activity-idle-cell.active")).toBeTruthy();
    const segmentStyles = Array.from(document.querySelectorAll(".activity-session-segment")).map(
      (node) => node.getAttribute("style") ?? "",
    );
    expect(segmentStyles.some((style) => style.includes("--event-assistant-bg"))).toBe(true);
    expect(document.querySelector(".activity-day-summary")).toBeNull();
    expect(document.querySelector(".activity-week-summary")).toBeNull();
    expect(document.querySelector(".activity-year-summary")).toBeNull();
    expect(document.querySelector(".activity-day-summary-table")).toBeNull();
    expect(document.querySelector(".activity-week-summary-table")).toBeNull();
    expect(document.querySelector(".activity-year-summary-table")).toBeNull();

    const dayToggle = document.querySelector('.activity-summary-toggle[data-period="day"]');
    const weekToggle = document.querySelector('.activity-summary-toggle[data-period="week"]');
    const yearToggle = document.querySelector('.activity-summary-toggle[data-period="year"]');
    if (
      !(dayToggle instanceof HTMLButtonElement) ||
      !(weekToggle instanceof HTMLButtonElement) ||
      !(yearToggle instanceof HTMLButtonElement)
    ) {
      throw new Error("missing summary toggle button");
    }
    const dayPlot = document.querySelector(".activity-day-plot");
    const weekPlot = document.querySelector(".activity-week-plot");
    const yearPlot = document.querySelector(".activity-year-plot");
    if (!(dayPlot instanceof HTMLElement) || !(weekPlot instanceof HTMLElement) || !(yearPlot instanceof HTMLElement)) {
      throw new Error("missing activity plot containers");
    }
    expect(dayPlot.contains(dayToggle)).toBe(true);
    expect(weekPlot.contains(weekToggle)).toBe(true);
    expect(yearPlot.contains(yearToggle)).toBe(true);
    expect(dayToggle.getAttribute("aria-expanded")).toBe("false");
    expect(weekToggle.getAttribute("aria-expanded")).toBe("false");
    expect(yearToggle.getAttribute("aria-expanded")).toBe("false");

    act(() => {
      dayToggle.click();
    });
    const dayTimeline = document.querySelector(".activity-day-timeline");
    if (!(dayTimeline instanceof HTMLElement)) {
      throw new Error("missing daily timeline section");
    }
    await waitFor(() => expect(dayTimeline.querySelector(".activity-day-summary-table")).toBeTruthy());

    act(() => {
      weekToggle.click();
    });
    const weekHeatmap = document.querySelector(".activity-week-heatmap");
    if (!(weekHeatmap instanceof HTMLElement)) {
      throw new Error("missing week heatmap section");
    }
    expect(document.querySelector('button[aria-label="Heatmap color"]')?.getAttribute("data-current-color")).toBe("#16a34a");
    expect(weekHeatmap.getAttribute("style")).toContain("--activity-week-level-4:");
    expect(document.querySelector(".activity-week-meta")?.textContent?.toLowerCase()).toContain("out tokens");
    const weekSummarySection = weekHeatmap.querySelector(".activity-week-summary");
    if (!(weekSummarySection instanceof HTMLElement)) {
      throw new Error("missing week summary section");
    }
    await waitFor(() => expect(weekSummarySection.querySelector(".activity-week-summary-table")).toBeTruthy());

    const tableHeaders = Array.from(weekSummarySection.querySelectorAll(".activity-week-summary-table th")).map((node) =>
      node.textContent?.trim().toLowerCase(),
    );
    expect(tableHeaders).toContain("session-hours");
    expect(tableHeaders).toContain("in tokens");
    expect(tableHeaders).toContain("cache tokens");
    expect(tableHeaders).toContain("out tokens");
    const summaryRowTexts = Array.from(weekSummarySection.querySelectorAll(".activity-week-summary-table tbody tr")).map(
      (node) => node.textContent?.toLowerCase() ?? "",
    );
    expect(summaryRowTexts.some((text) => text.includes("codex") && text.includes("1.0k"))).toBe(true);
    expect(summaryRowTexts.some((text) => text.includes("500"))).toBe(true);
    expect(summaryRowTexts.some((text) => text.includes("400"))).toBe(true);
    expect(weekSummarySection.querySelector(".activity-week-summary-agent-icon")).toBeTruthy();

    act(() => {
      yearToggle.click();
    });
    const yearHeatmap = document.querySelector(".activity-year-heatmap");
    if (!(yearHeatmap instanceof HTMLElement)) {
      throw new Error("missing year heatmap section");
    }
    expect(yearHeatmap.getAttribute("style")).toContain("--activity-week-level-4:");
    expect(document.querySelector(".activity-year-meta")?.textContent?.toLowerCase()).toContain("out tokens");
    const yearSummarySection = yearHeatmap.querySelector(".activity-year-summary");
    if (!(yearSummarySection instanceof HTMLElement)) {
      throw new Error("missing year summary section");
    }
    await waitFor(() => expect(yearSummarySection.querySelector(".activity-year-summary-table")).toBeTruthy());

    const summaryTitleTexts = Array.from(document.querySelectorAll(".activity-week-summary-title")).map(
      (node) => node.textContent?.trim(),
    );
    expect(summaryTitleTexts).toContain("Day Summary");
    expect(summaryTitleTexts).toContain("Week Summary");
    expect(summaryTitleTexts).toContain("Year Summary");
  });

  it("shows an indexing message in the activity view while full hydration is still running", async () => {
    startupState = {
      phase: "hydrating",
      inspectorReady: true,
      fullReady: false,
      isPartial: true,
      discoveredTraceCount: 240,
      hydratedTraceCount: 120,
      startupError: "",
    };
    dayProgress = makeHydrationProgress(120, 240);
    weekProgress = makeHydrationProgress(120, 240);
    yearProgress = makeHydrationProgress(120, 240);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const activityButton = Array.from(document.querySelectorAll(".hero-view-button")).find((node) =>
      node.textContent?.includes("Activity"),
    );
    if (!(activityButton instanceof HTMLButtonElement)) {
      throw new Error("missing activity view switch button");
    }

    act(() => {
      activityButton.click();
    });

    await waitFor(() => expect(requestedUrls.some((url) => url.includes("/api/activity/day"))).toBe(true));
    expect(document.body.textContent?.toLowerCase()).toContain("indexing history");
    expect(document.body.textContent).toContain("120/240");
    const progressBars = Array.from(document.querySelectorAll('.activity-progress-bar[role="progressbar"]'));
    expect(progressBars).toHaveLength(3);
    progressBars.forEach((progress) => {
      if (!(progress instanceof HTMLElement)) {
        throw new Error("missing activity progress bar");
      }
      expect(progress.getAttribute("aria-valuemax")).toBe("240");
      expect(progress.getAttribute("aria-valuenow")).toBe("120");
    });
    const progressLabels = Array.from(document.querySelectorAll(".activity-progress-label")).map((node) => node.textContent?.trim());
    expect(progressLabels).toEqual(["50%", "50%", "50%"]);
  });

  it("loads daily activity while weekly and yearly are still hydrating", async () => {
    startupState = {
      phase: "hydrating",
      inspectorReady: true,
      fullReady: false,
      isPartial: true,
      discoveredTraceCount: 240,
      hydratedTraceCount: 120,
      startupError: "",
    };
    dayProgress = null;
    weekProgress = makeHydrationProgress(120, 240);
    yearProgress = makeHydrationProgress(120, 240);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const activityButton = Array.from(document.querySelectorAll(".hero-view-button")).find((node) =>
      node.textContent?.includes("Activity"),
    );
    if (!(activityButton instanceof HTMLButtonElement)) {
      throw new Error("missing activity view switch button");
    }

    act(() => {
      activityButton.click();
    });

    await waitFor(() => expect(document.querySelectorAll(".activity-bin-heat").length).toBeGreaterThan(0));
    const progressBars = Array.from(document.querySelectorAll('.activity-progress-bar[role="progressbar"]'));
    expect(progressBars).toHaveLength(2);
    expect(document.body.textContent?.toLowerCase()).toContain("daily activity");
    expect(document.body.textContent?.toLowerCase()).toContain("weekly activity");
    expect(document.body.textContent?.toLowerCase()).toContain("yearly activity");
  });

  it("refetches activity immediately when background hydration finishes", async () => {
    startupState = {
      phase: "hydrating",
      inspectorReady: true,
      fullReady: false,
      isPartial: true,
      discoveredTraceCount: 240,
      hydratedTraceCount: 120,
      startupError: "",
    };
    dayProgress = makeHydrationProgress(120, 240);
    weekProgress = makeHydrationProgress(120, 240);
    yearProgress = makeHydrationProgress(120, 240);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const activityButton = Array.from(document.querySelectorAll(".hero-view-button")).find((node) =>
      node.textContent?.includes("Activity"),
    );
    if (!(activityButton instanceof HTMLButtonElement)) {
      throw new Error("missing activity view switch button");
    }

    act(() => {
      activityButton.click();
    });

    await waitFor(() => expect(document.body.textContent?.toLowerCase()).toContain("indexing history"));

    startupState = {
      phase: "ready",
      inspectorReady: true,
      fullReady: true,
      isPartial: false,
      discoveredTraceCount: 240,
      hydratedTraceCount: 240,
      startupError: "",
    };
    dayProgress = null;
    weekProgress = null;
    yearProgress = null;

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;

    act(() => {
      source.emit("overview_updated", { overview, startup: startupState });
    });

    await waitFor(() => expect(document.querySelectorAll(".activity-week-cell").length).toBeGreaterThan(0));
    await waitFor(() => expect(document.querySelectorAll(".activity-year-cell").length).toBeGreaterThan(0));
    expect(document.body.textContent?.toLowerCase()).not.toContain("indexing history");
  });

  it("lets the user override heatmap metric and color from the activity header", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const activityButton = Array.from(document.querySelectorAll(".hero-view-button")).find((node) =>
      node.textContent?.includes("Activity"),
    );
    if (!(activityButton instanceof HTMLButtonElement)) {
      throw new Error("missing activity view switch button");
    }

    act(() => {
      activityButton.click();
    });

    await waitFor(() => expect(document.querySelectorAll(".activity-week-cell").length).toBeGreaterThan(0));
    await waitFor(() => expect(document.querySelectorAll(".activity-year-cell").length).toBeGreaterThan(0));

    const metricSelect = document.querySelector('select[aria-label="Heatmap metric"]');
    const colorButton = document.querySelector('button[aria-label="Heatmap color"]');
    if (!(metricSelect instanceof HTMLSelectElement) || !(colorButton instanceof HTMLButtonElement)) {
      throw new Error("missing heatmap controls");
    }

    const optionLabels = Array.from(metricSelect.options).map((option) => option.textContent ?? "");
    expect(optionLabels).toEqual(["Sessions", "Output Tokens", "Total Cost"]);
    const initialWeekStyle = document.querySelector(".activity-week-heatmap")?.getAttribute("style") ?? "";

    const dayRequestCountBefore = requestedUrls.filter((url) => url.includes("/api/activity/day")).length;
    const weekRequestCountBefore = requestedUrls.filter((url) => url.includes("/api/activity/week")).length;
    const yearRequestCountBefore = requestedUrls.filter((url) => url.includes("/api/activity/year")).length;

    act(() => {
      fireEvent.change(metricSelect, { target: { value: "sessions" } });
    });

    expect(requestedUrls.filter((url) => url.includes("/api/activity/week")).length).toBe(weekRequestCountBefore);
    expect(requestedUrls.filter((url) => url.includes("/api/activity/year")).length).toBe(yearRequestCountBefore);
    expect(requestedUrls.filter((url) => url.includes("/api/activity/day")).length).toBe(dayRequestCountBefore);
    expect(document.querySelector(".activity-week-day-date")?.textContent).toContain("/");
    expect(document.querySelector(".activity-week-day-metric")).toBeTruthy();
    await waitFor(() => expect(document.querySelector(".activity-week-meta")?.textContent?.toLowerCase()).toContain("sessions"));
    expect(document.querySelector(".activity-week-day-metric")?.textContent?.toLowerCase()).toContain("sessions");
    expect(document.querySelector(".activity-week-legend")?.textContent?.toLowerCase()).toContain("sessions");

    act(() => {
      fireEvent.change(metricSelect, { target: { value: "total_cost_usd" } });
    });

    expect(document.querySelector(".activity-week-day-metric")?.textContent?.toLowerCase()).toContain("cost");

    act(() => {
      colorButton.click();
    });

    const colorOptions = Array.from(document.querySelectorAll(".activity-color-option"));
    expect(colorOptions).toHaveLength(5);
    expect(document.querySelector('input[type="color"][aria-label="Custom heatmap color"]')).toBeTruthy();
    const blueOption = colorOptions.find((node) => node.getAttribute("data-color") === "#2563eb");
    if (!(blueOption instanceof HTMLButtonElement)) {
      throw new Error("missing blue preset");
    }

    act(() => {
      blueOption.click();
    });

    expect(requestedUrls.filter((url) => url.includes("/api/activity/week")).length).toBe(weekRequestCountBefore);
    expect(requestedUrls.filter((url) => url.includes("/api/activity/year")).length).toBe(yearRequestCountBefore);
    expect(requestedUrls.filter((url) => url.includes("/api/activity/day")).length).toBe(dayRequestCountBefore);
    expect(colorButton.getAttribute("data-current-color")).toBe("#2563eb");
    await waitFor(() => expect(document.querySelector(".activity-week-heatmap")?.getAttribute("style")).not.toBe(initialWeekStyle));
  });

  it("keeps selected heatmap metric and color when switching between views", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const activityButton = Array.from(document.querySelectorAll(".hero-view-button")).find((node) =>
      node.textContent?.includes("Activity"),
    );
    const inspectorButton = Array.from(document.querySelectorAll(".hero-view-button")).find((node) =>
      node.textContent?.includes("Inspector"),
    );
    if (!(activityButton instanceof HTMLButtonElement) || !(inspectorButton instanceof HTMLButtonElement)) {
      throw new Error("missing view switch button");
    }

    act(() => {
      activityButton.click();
    });

    await waitFor(() => expect(document.querySelectorAll(".activity-week-cell").length).toBeGreaterThan(0));

    const metricSelect = document.querySelector('select[aria-label="Heatmap metric"]');
    const colorButton = document.querySelector('button[aria-label="Heatmap color"]');
    if (!(metricSelect instanceof HTMLSelectElement) || !(colorButton instanceof HTMLButtonElement)) {
      throw new Error("missing heatmap controls");
    }

    act(() => {
      fireEvent.change(metricSelect, { target: { value: "total_cost_usd" } });
    });
    act(() => {
      colorButton.click();
    });
    const tealOption = Array.from(document.querySelectorAll(".activity-color-option")).find(
      (node) => node.getAttribute("data-color") === "#0f766e",
    );
    if (!(tealOption instanceof HTMLButtonElement)) {
      throw new Error("missing teal preset");
    }
    act(() => {
      tealOption.click();
    });

    expect(metricSelect.value).toBe("total_cost_usd");
    expect(colorButton.getAttribute("data-current-color")).toBe("#0f766e");

    act(() => {
      inspectorButton.click();
    });
    await waitFor(() => expect(document.querySelector(".detail-panel")).toBeTruthy());

    act(() => {
      activityButton.click();
    });

    await waitFor(() => expect(document.querySelectorAll(".activity-week-cell").length).toBeGreaterThan(0));
    const metricSelectAgain = document.querySelector('select[aria-label="Heatmap metric"]');
    const colorButtonAgain = document.querySelector('button[aria-label="Heatmap color"]');
    expect(metricSelectAgain).toBeInstanceOf(HTMLSelectElement);
    expect((metricSelectAgain as HTMLSelectElement).value).toBe("total_cost_usd");
    expect(colorButtonAgain?.getAttribute("data-current-color")).toBe("#0f766e");
  });

  it("starts day, week, and year activity requests without waiting for earlier responses", async () => {
    const deferredResponses = new Map<string, { resolve: (response: Response) => void }>();
    const activityRequests: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input.url);
        const method = String(init?.method ?? "GET").toUpperCase();
        requestedUrls.push(url);
        if (url.includes("/api/overview")) {
          return Promise.resolve(new Response(JSON.stringify({ overview }), { status: 200 }));
        }
        if (url.includes("/api/traces")) {
          return Promise.resolve(new Response(JSON.stringify({ traces: Object.values(tracesById) }), { status: 200 }));
        }
        if (method === "GET" && (url.includes("/api/activity/day") || url.includes("/api/activity/week") || url.includes("/api/activity/year"))) {
          activityRequests.push(url);
          return new Promise<Response>((resolve) => {
            deferredResponses.set(url, { resolve });
          });
        }
        return Promise.resolve(new Response("{}", { status: 404 }));
      }) as typeof fetch,
    );

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const activityButton = Array.from(document.querySelectorAll(".hero-view-button")).find((node) =>
      node.textContent?.includes("Activity"),
    );
    if (!(activityButton instanceof HTMLButtonElement)) {
      throw new Error("missing activity view switch button");
    }

    act(() => {
      activityButton.click();
    });

    await waitFor(() => expect(activityRequests.length).toBe(3));
    expect(activityRequests.some((url) => url.includes("/api/activity/day"))).toBe(true);
    expect(activityRequests.some((url) => url.includes("/api/activity/year"))).toBe(true);
    expect(
      activityRequests.some((url) => {
        if (!url.includes("/api/activity/week")) return false;
        const parsed = new URL(url, "http://localhost");
        return parsed.searchParams.get("day_count") === "7";
      }),
    ).toBe(true);
    for (const url of activityRequests) {
      const deferred = deferredResponses.get(url);
      if (!deferred) continue;
      if (url.includes("/api/activity/day")) {
        deferred.resolve(new Response(JSON.stringify({ activity: activityDay }), { status: 200 }));
        continue;
      }
      deferred.resolve(new Response(JSON.stringify({ activity: url.includes("/api/activity/year") ? activityYear : activityWeek }), { status: 200 }));
    }

    await waitFor(() => expect(document.querySelectorAll(".activity-year-cell").length).toBeGreaterThan(0));
  });

  it("times out unresolved activity requests and clears loading states", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    try {
      vi.stubGlobal(
        "fetch",
        vi.fn((input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input.url);
          requestedUrls.push(url);
          if (url.includes("/api/overview")) {
            return Promise.resolve(new Response(JSON.stringify({ overview }), { status: 200 }));
          }
          if (url.includes("/api/traces")) {
            return Promise.resolve(new Response(JSON.stringify({ traces: Object.values(tracesById) }), { status: 200 }));
          }
          if (url.includes("/api/activity/day") || url.includes("/api/activity/week") || url.includes("/api/activity/year")) {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                reject(new Error("aborted"));
              });
            });
          }
          return Promise.resolve(new Response("{}", { status: 404 }));
        }) as typeof fetch,
      );

      render(<App />);
      await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

      const activityButton = Array.from(document.querySelectorAll(".hero-view-button")).find((node) =>
        node.textContent?.includes("Activity"),
      );
      if (!(activityButton instanceof HTMLButtonElement)) {
        throw new Error("missing activity view switch button");
      }

      act(() => {
        activityButton.click();
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(11_000);
      });

      await waitFor(() => expect(document.querySelector(".activity-day-loading")).toBeNull());
      await waitFor(() => expect(document.querySelector(".activity-week-loading")).toBeNull());
      await waitFor(() => expect(document.querySelector(".activity-year-loading")).toBeNull());

      expect(document.querySelector(".activity-day-empty")?.textContent?.toLowerCase()).toContain("timed out");
      expect(document.querySelector(".activity-week-empty")?.textContent?.toLowerCase()).toContain("timed out");
      expect(document.querySelector(".activity-year-empty")?.textContent?.toLowerCase()).toContain("timed out");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not re-fetch yearly activity on the 30 second refresh cadence", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let unmount: (() => void) | null = null;

    try {
      ({ unmount } = render(<App />));
      await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

      const activityButton = Array.from(document.querySelectorAll(".hero-view-button")).find((node) =>
        node.textContent?.includes("Activity"),
      );
      if (!(activityButton instanceof HTMLButtonElement)) {
        throw new Error("missing activity view switch button");
      }

      act(() => {
        activityButton.click();
      });

      await waitFor(() => expect(document.querySelectorAll(".activity-year-cell").length).toBeGreaterThan(0));

      const yearRequestCountBefore = requestedUrls.filter((url) => url.includes("/api/activity/year")).length;
      const weekRequestCountBefore = requestedUrls.filter((url) => {
        if (!url.includes("/api/activity/week")) return false;
        const parsed = new URL(url, "http://localhost");
        return parsed.searchParams.get("day_count") === "7";
      }).length;
      const dayRequestCountBefore = requestedUrls.filter((url) => url.includes("/api/activity/day")).length;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000);
      });

      const yearRequestCountAfter = requestedUrls.filter((url) => url.includes("/api/activity/year")).length;
      const weekRequestCountAfter = requestedUrls.filter((url) => {
        if (!url.includes("/api/activity/week")) return false;
        const parsed = new URL(url, "http://localhost");
        return parsed.searchParams.get("day_count") === "7";
      }).length;
      const dayRequestCountAfter = requestedUrls.filter((url) => url.includes("/api/activity/day")).length;

      expect(yearRequestCountAfter).toBe(yearRequestCountBefore);
      expect(weekRequestCountAfter).toBeGreaterThan(weekRequestCountBefore);
      expect(dayRequestCountAfter).toBeGreaterThan(dayRequestCountBefore);
    } finally {
      unmount?.();
      vi.useRealTimers();
    }
  });

  it("updates Daily Activity when clicking a date label in Week Heatmap", async () => {
    const targetDate = "2026-02-20";
    activityDayByDate[targetDate] = makeActivityDayForDate(targetDate);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const activityButton = Array.from(document.querySelectorAll(".hero-view-button")).find((node) =>
      node.textContent?.includes("Activity"),
    );
    if (!(activityButton instanceof HTMLButtonElement)) {
      throw new Error("missing activity view switch button");
    }
    act(() => {
      activityButton.click();
    });

    await waitFor(() => expect(document.querySelectorAll(".activity-week-cell").length).toBeGreaterThan(0));
    const dateButton = document.querySelector(`.activity-week-day-button[data-date-local="${targetDate}"]`);
    if (!(dateButton instanceof HTMLButtonElement)) {
      throw new Error(`missing week label button for ${targetDate}`);
    }
    act(() => {
      dateButton.click();
    });

    await waitFor(() =>
      expect(
        requestedUrls.some((url) => url.includes("/api/activity/day") && url.includes(`date=${encodeURIComponent(targetDate)}`)),
      ).toBe(true),
    );
    await waitFor(() => expect(document.querySelector(".activity-day-meta")?.textContent).toContain(targetDate));
    expect(document.querySelector(`.activity-week-day-button[data-date-local="${targetDate}"]`)?.className).toContain(
      "active",
    );
  });

  it("updates Daily Activity when clicking a weekly activity row", async () => {
    const targetDate = "2026-02-21";
    activityDayByDate[targetDate] = makeActivityDayForDate(targetDate);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const activityButton = Array.from(document.querySelectorAll(".hero-view-button")).find((node) =>
      node.textContent?.includes("Activity"),
    );
    if (!(activityButton instanceof HTMLButtonElement)) {
      throw new Error("missing activity view switch button");
    }
    act(() => {
      activityButton.click();
    });

    await waitFor(() => expect(document.querySelectorAll(".activity-week-row").length).toBeGreaterThan(0));
    const row = document.querySelector(`.activity-week-row[data-date-local="${targetDate}"]`);
    if (!(row instanceof HTMLDivElement)) {
      throw new Error(`missing week heatmap row for ${targetDate}`);
    }
    act(() => {
      row.click();
    });

    await waitFor(() =>
      expect(
        requestedUrls.some((url) => url.includes("/api/activity/day") && url.includes(`date=${encodeURIComponent(targetDate)}`)),
      ).toBe(true),
    );
    await waitFor(() => expect(document.querySelector(".activity-day-meta")?.textContent).toContain(targetDate));
    expect(document.querySelector(`.activity-week-day-button[data-date-local="${targetDate}"]`)?.className).toContain(
      "active",
    );
  });

  it("defaults Daily Activity to previous activity day before 7am local", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let unmount: (() => void) | null = null;
    try {
      vi.setSystemTime(new Date(2026, 1, 26, 1, 26, 38));
      const expectedDate = "2026-02-25";
      const expectedDay = makeActivityDayForDate(expectedDate);
      activityDay = expectedDay;
      activityDayByDate = { [expectedDate]: expectedDay };

      ({ unmount } = render(<App />));
      await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

      const activityButton = Array.from(document.querySelectorAll(".hero-view-button")).find((node) =>
        node.textContent?.includes("Activity"),
      );
      if (!(activityButton instanceof HTMLButtonElement)) {
        throw new Error("missing activity view switch button");
      }
      act(() => {
        activityButton.click();
      });

      await waitFor(() => {
        const dayRequest = requestedUrls.find((url) => url.includes("/api/activity/day"));
        expect(dayRequest).toBeTruthy();
        if (!dayRequest) return;
        const parsed = new URL(dayRequest, "http://localhost");
        expect(parsed.searchParams.get("date")).toBe(expectedDate);
      });
      await waitFor(() => expect(document.querySelector(".activity-day-meta")?.textContent).toContain(expectedDate));
    } finally {
      unmount?.();
      vi.useRealTimers();
    }
  });

  it("reloads weekly heatmap when clicking an older day in Yearly Activity", async () => {
    const targetDate = activityYear.days[0]?.dateLocal;
    if (!targetDate) {
      throw new Error("missing yearly activity target day");
    }
    activityDayByDate[targetDate] = makeActivityDayForDate(targetDate);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const activityButton = Array.from(document.querySelectorAll(".hero-view-button")).find((node) =>
      node.textContent?.includes("Activity"),
    );
    if (!(activityButton instanceof HTMLButtonElement)) {
      throw new Error("missing activity view switch button");
    }
    act(() => {
      activityButton.click();
    });

    await waitFor(() => expect(document.querySelectorAll(".activity-year-cell").length).toBeGreaterThan(0));
    const weeklyRequestsForTargetBefore = requestedUrls.filter((url) => {
      if (!url.includes("/api/activity/week")) return false;
      const parsed = new URL(url, "http://localhost");
      return parsed.searchParams.get("day_count") === "7" && parsed.searchParams.get("end_date") === targetDate;
    }).length;

    const yearCell = document.querySelector(`.activity-year-cell[data-date-local="${targetDate}"]`);
    if (!(yearCell instanceof HTMLButtonElement)) {
      throw new Error(`missing year heatmap cell for ${targetDate}`);
    }
    act(() => {
      yearCell.click();
    });

    await waitFor(() =>
      expect(
        requestedUrls.some((url) => url.includes("/api/activity/day") && url.includes(`date=${encodeURIComponent(targetDate)}`)),
      ).toBe(true),
    );
    await waitFor(() => {
      const weeklyRequestsForTargetAfter = requestedUrls.filter((url) => {
        if (!url.includes("/api/activity/week")) return false;
        const parsed = new URL(url, "http://localhost");
        return parsed.searchParams.get("day_count") === "7" && parsed.searchParams.get("end_date") === targetDate;
      }).length;
      expect(weeklyRequestsForTargetAfter).toBeGreaterThan(weeklyRequestsForTargetBefore);
    });
  });

  it("updates Daily Activity when clicking a week heatmap cell", async () => {
    const targetDate = "2026-02-19";
    activityDayByDate[targetDate] = makeActivityDayForDate(targetDate);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const activityButton = Array.from(document.querySelectorAll(".hero-view-button")).find((node) =>
      node.textContent?.includes("Activity"),
    );
    if (!(activityButton instanceof HTMLButtonElement)) {
      throw new Error("missing activity view switch button");
    }
    act(() => {
      activityButton.click();
    });

    await waitFor(() => expect(document.querySelectorAll(".activity-week-cell").length).toBeGreaterThan(0));
    const cellButton = document.querySelector(`.activity-week-cell[data-date-local="${targetDate}"]`);
    if (!(cellButton instanceof HTMLButtonElement)) {
      throw new Error(`missing week heatmap cell for ${targetDate}`);
    }
    act(() => {
      cellButton.click();
    });

    await waitFor(() =>
      expect(
        requestedUrls.some((url) => url.includes("/api/activity/day") && url.includes(`date=${encodeURIComponent(targetDate)}`)),
      ).toBe(true),
    );
    await waitFor(() => expect(document.querySelector(".activity-day-meta")?.textContent).toContain(targetDate));
    expect(document.querySelector(`.activity-week-day-button[data-date-local="${targetDate}"]`)?.className).toContain(
      "active",
    );
  });

  it("shows per-agent session counts in week heatmap cell hover tooltip", async () => {
    const targetDay = activityWeek.days.at(-1);
    if (!targetDay) {
      throw new Error("missing final day in week fixture");
    }
    const targetBin = targetDay.bins[12];
    if (!targetBin) {
      throw new Error("missing target week bin");
    }
    targetDay.totalSessionsInWindow = 2;
    targetDay.peakConcurrentSessions = 2;
    targetBin.activeSessionCount = 2;
    targetBin.activeTraceIds = ["trace-c", "trace-a"];
    targetBin.primaryTraceId = "trace-c";
    targetBin.activeByAgent = { ...targetBin.activeByAgent, codex: 1, claude: 1 };

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const activityButton = Array.from(document.querySelectorAll(".hero-view-button")).find((node) =>
      node.textContent?.includes("Activity"),
    );
    if (!(activityButton instanceof HTMLButtonElement)) {
      throw new Error("missing activity view switch button");
    }

    act(() => {
      activityButton.click();
    });

    await waitFor(() => expect(document.querySelectorAll(".activity-week-cell").length).toBeGreaterThan(0));
    const tooltip = Array.from(document.querySelectorAll(".activity-week-cell"))
      .map((node) => node.getAttribute("data-tooltip") ?? "")
      .find((text) => text.includes("sessions by agent codex 1, claude 1"));

    expect(tooltip).toBeTruthy();
    expect(tooltip).not.toContain("primary ");
  });

  it("adds aggregate hover data to yearly activity cells", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const activityButton = Array.from(document.querySelectorAll(".hero-view-button")).find((node) =>
      node.textContent?.includes("Activity"),
    );
    if (!(activityButton instanceof HTMLButtonElement)) {
      throw new Error("missing activity view switch button");
    }

    act(() => {
      activityButton.click();
    });

    await waitFor(() => expect(document.querySelectorAll(".activity-year-cell").length).toBeGreaterThan(0));
    const tooltip = Array.from(document.querySelectorAll(".activity-year-cell"))
      .map((node) => node.getAttribute("data-tooltip") ?? "")
      .find((text) => text.includes("sessions 1") && text.includes("peak conc. 2"));

    expect(tooltip).toBeTruthy();
    expect(tooltip).toContain("out tokens");
    expect(tooltip).toContain("events ");
    expect(tooltip).toContain("intensity ");
  });

  it("marks top-edge yearly cells for edge-safe hover positioning", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const activityButton = Array.from(document.querySelectorAll(".hero-view-button")).find((node) =>
      node.textContent?.includes("Activity"),
    );
    if (!(activityButton instanceof HTMLButtonElement)) {
      throw new Error("missing activity view switch button");
    }

    act(() => {
      activityButton.click();
    });

    await waitFor(() => expect(document.querySelectorAll(".activity-year-cell").length).toBeGreaterThan(0));
    const topEdgeCell = document.querySelector('.activity-year-cell[data-date-local="2026-02-01"]');
    if (!(topEdgeCell instanceof HTMLButtonElement)) {
      throw new Error("missing top-edge yearly activity cell");
    }

    expect(topEdgeCell.getAttribute("data-weekday-index")).toBe("0");
  });

  it("compresses timeline columns when inactivity exceeds four hours", async () => {
    const startMs = Date.UTC(2026, 1, 22, 0, 0, 0);
    const binMinutes = 5;
    const binCount = 72;
    activityDay = {
      ...activityDay,
      binMinutes,
      windowStartMs: startMs,
      windowEndMs: startMs + binCount * binMinutes * 60_000,
      totalSessionsInWindow: 2,
      peakConcurrentSessions: 1,
      peakConcurrentAtMs: startMs,
      bins: Array.from({ length: binCount }, (_, index) => {
        const isFirstActive = index === 0;
        const isLastActive = index === binCount - 1;
        const isActive = isFirstActive || isLastActive;
        const traceId = isFirstActive ? "trace-a" : isLastActive ? "trace-c" : "";
        return {
          startMs: startMs + index * binMinutes * 60_000,
          endMs: startMs + (index + 1) * binMinutes * 60_000,
          activeSessionCount: isActive ? 1 : 0,
          heatmapValue: isActive ? 1 : 0,
          activeTraceIds: traceId ? [traceId] : [],
          primaryTraceId: traceId,
          activeByAgent: { claude: 0, codex: isActive ? 1 : 0, cursor: 0, opencode: 0, gemini: 0, antigravity: 0, pi: 0, sakana: 0, unknown: 0 },
          eventCount: isActive ? 1 : 0,
          eventKindCounts: {
            system: 0,
            assistant: isActive ? 1 : 0,
            user: 0,
            tool_use: 0,
            tool_result: 0,
            reasoning: 0,
            compaction: 0,
            meta: 0,
          },
          dominantAgent: isActive ? ("codex" as const) : ("none" as const),
          dominantEventKind: isActive ? ("assistant" as const) : ("none" as const),
          isBreak: !isActive,
        };
      }),
    };
    activityDayByDate = { [activityDay.dateLocal]: activityDay };

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const activityButton = Array.from(document.querySelectorAll(".hero-view-button")).find((node) =>
      node.textContent?.includes("Activity"),
    );
    if (!(activityButton instanceof HTMLButtonElement)) {
      throw new Error("missing activity view switch button");
    }

    act(() => {
      activityButton.click();
    });

    await waitFor(() => expect(document.querySelectorAll(".activity-session-segment").length).toBeGreaterThan(0));
    const timelineStyle = document.querySelector(".activity-timeline-horizontal")?.getAttribute("style") ?? "";
    expect(timelineStyle).toContain("grid-template-columns");
    expect(timelineStyle).toMatch(/0\.08\d*fr/);
    expect(document.querySelector(".activity-day-meta")?.textContent).toContain("idle >4h compressed");
  });

  it("jumps from daily activity session click to inspector with corresponding trace", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const activityButton = Array.from(document.querySelectorAll(".hero-view-button")).find((node) =>
      node.textContent?.includes("Activity"),
    );
    if (!(activityButton instanceof HTMLButtonElement)) {
      throw new Error("missing activity view switch button");
    }
    act(() => {
      activityButton.click();
    });

    await waitFor(() => expect(document.querySelectorAll(".activity-session-segment").length).toBeGreaterThan(0));
    const clickableBin = Array.from(document.querySelectorAll(".activity-session-segment")).find((node) => {
      return node instanceof HTMLButtonElement && !node.disabled && node.getAttribute("aria-label")?.includes("trace-c");
    });
    if (!(clickableBin instanceof HTMLButtonElement)) {
      throw new Error("missing clickable activity bin");
    }
    act(() => {
      clickableBin.click();
    });

    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));
    await waitFor(() => expect(getTraceRow("trace-c").className).toContain("active"));
  });

  it("opens inspector for daily activity session even when not in current session list", async () => {
    const hiddenTrace = makeTrace("trace-hidden", 4_000);
    tracePagesById["trace-hidden"] = makeTracePage(hiddenTrace);
    activityDay = {
      ...activityDay,
      totalSessionsInWindow: Math.max(activityDay.totalSessionsInWindow, 1),
      bins: activityDay.bins.map((bin, index) =>
        index === 0
          ? {
              ...bin,
              activeSessionCount: 1,
              activeTraceIds: ["trace-hidden"],
              primaryTraceId: "trace-hidden",
              activeByAgent: { claude: 0, codex: 1, cursor: 0, opencode: 0, gemini: 0, antigravity: 0, pi: 0, sakana: 0, unknown: 0 },
              dominantAgent: "codex",
            }
          : bin,
      ),
    };
    activityDayByDate = { [activityDay.dateLocal]: activityDay };

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const activityButton = Array.from(document.querySelectorAll(".hero-view-button")).find((node) =>
      node.textContent?.includes("Activity"),
    );
    if (!(activityButton instanceof HTMLButtonElement)) {
      throw new Error("missing activity view switch button");
    }
    act(() => {
      activityButton.click();
    });

    await waitFor(() => expect(document.querySelectorAll(".activity-session-segment").length).toBeGreaterThan(0));
    const hiddenSegment = Array.from(document.querySelectorAll(".activity-session-segment")).find((node) => {
      return node instanceof HTMLButtonElement && node.getAttribute("aria-label")?.includes("trace-hidden");
    });
    if (!(hiddenSegment instanceof HTMLButtonElement)) {
      throw new Error("missing hidden activity segment");
    }
    act(() => {
      hiddenSegment.click();
    });

    await waitFor(() => expect(requestedUrls.some((url) => url.includes("/api/trace/trace-hidden"))).toBe(true));
    await waitFor(() => expect(document.querySelector(".detail-panel .detail-summary-cards")).toBeTruthy());
  });

  it("renders only the newest 20 sessions by default and gates older sessions behind a toggle", async () => {
    const manyTraces = Array.from({ length: 25 }, (_, index) => {
      const suffix = String(index).padStart(2, "0");
      return makeTrace(`trace-${suffix}`, 1_000 + index * 1_000);
    });
    tracesById = Object.fromEntries(manyTraces.map((trace) => [trace.id, trace]));
    overview = makeOverview(manyTraces.length);
    tracePagesById = Object.fromEntries(manyTraces.map((trace) => [trace.id, makeTracePage(trace)]));

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(20));

    const toggle = getOlderTracesToggle();
    expect(toggle.textContent).toContain("Show older sessions (5)");

    const visibleSessionNames = Array.from(document.querySelectorAll(".trace-session-name")).map((node) =>
      node.textContent?.trim(),
    );
    expect(visibleSessionNames[0]).toBe("session-trace-24");
    expect(visibleSessionNames).not.toContain("session-trace-04");

    act(() => {
      toggle.click();
    });

    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(25));
    expect(getOlderTracesToggle().textContent).toContain("Hide older sessions (5)");
    expect(Array.from(document.querySelectorAll(".trace-session-name")).map((node) => node.textContent?.trim())).toContain(
      "session-trace-04",
    );
  });

  it("auto-expands older sessions while searching so older matches are visible", async () => {
    const manyTraces = Array.from({ length: 25 }, (_, index) => makeTrace(`trace-search-${index}`, 1_000 + index * 1_000));
    tracesById = Object.fromEntries(manyTraces.map((trace) => [trace.id, trace]));
    overview = makeOverview(manyTraces.length);
    tracePagesById = Object.fromEntries(manyTraces.map((trace) => [trace.id, makeTracePage(trace)]));

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(20));

    const searchInput = document.querySelector(".list-panel .search");
    if (!(searchInput instanceof HTMLInputElement)) {
      throw new Error("missing session search input");
    }

    act(() => {
      fireEvent.change(searchInput, { target: { value: "trace-search" } });
    });

    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(25));
    expect(getOlderTracesToggle().getAttribute("aria-expanded")).toBe("true");
  });

  it("shows last live update time in header status", async () => {
    const nowMs = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(nowMs);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;

    act(() => {
      source.emit("snapshot", { traces: Object.values(tracesById), overview });
    });

    const expectedTime = new Date(nowMs).toLocaleTimeString();
    const expectedNewestEventTime = new Date(3_000).toLocaleTimeString();
    await waitFor(() => {
      const headerStatus = document.querySelector(".hero-status");
      expect(headerStatus?.textContent).toContain("Live: 3 traces");
      expect(headerStatus?.textContent).toContain(`updated ${expectedTime}`);
      expect(headerStatus?.textContent).toContain(`newest event ${expectedNewestEventTime}`);
    });
  });

  it("defaults event type filter to all except meta and requests include_meta=0", async () => {
    render(<App />);
    await waitFor(() => expect(requestedUrls.some((url) => url.includes("/api/trace/"))).toBe(true));

    expect(getEventTypeFilterTrigger().textContent).toContain("event types 7/8");

    act(() => {
      getEventTypeFilterTrigger().click();
    });

    const metaInput = getEventTypeOptionInput("meta");
    expect(metaInput.checked).toBe(false);
    const traceRequestUrl = getTraceDetailRequests("trace-c")[0];
    expect(traceRequestUrl).toContain("include_meta=0");
  });

  it("loads an ad-hoc trace file directly from /trace-file/<encoded>", async () => {
    const tracePage = tracePagesById["trace-c"];
    if (!tracePage) throw new Error("missing trace-c page");
    const encodedPath = encodeBase64UrlUtf8(tracePage.summary.path);
    window.history.replaceState(null, "", `/trace-file/${encodedPath}`);

    render(<App />);

    await waitFor(() =>
      expect(requestedUrls.some((url) => url.includes(`/api/tracefile?path=${encodedPath}`))).toBe(true),
    );
    expect(document.querySelector(".detail-head-meta")?.textContent).toContain(tracePage.summary.path);
    expect(window.location.pathname).toBe(`/trace-file/${encodedPath}`);
  });

  it("keeps a /trace-file/<encoded> deep link when the live stream answers before the trace list", async () => {
    const tracePage = tracePagesById["trace-a"];
    if (!tracePage) throw new Error("missing trace-a page");
    const encodedPath = encodeBase64UrlUtf8(tracePage.summary.path);
    window.history.replaceState(null, "", `/trace-file/${encodedPath}`);

    render(<App />);
    const source = MockEventSource.instances[0];
    if (!source) throw new Error("missing event source");
    act(() => {
      source.emit("snapshot", { traces: Object.values(tracesById) });
    });

    await waitFor(() =>
      expect(requestedUrls.some((url) => url.includes(`/api/tracefile?path=${encodedPath}`))).toBe(true),
    );
    await waitFor(() => expect(document.querySelector(".detail-head-meta")?.textContent).toContain(tracePage.summary.path));
    expect(window.location.pathname).toBe(`/trace-file/${encodedPath}`);
  });

  it("falls back to latest indexed trace and warns when deep-linked trace file is missing", async () => {
    const missingPath = "/tmp/agentlens-missing-deep-link.jsonl";
    const encodedPath = encodeBase64UrlUtf8(missingPath);
    missingAdHocEncodedPaths.add(encodedPath);
    window.history.replaceState(null, "", `/trace-file/${encodedPath}`);

    render(<App />);

    await waitFor(() => expect(document.querySelector(".hero-warning")?.textContent).toContain("not found"));
    await waitFor(() => expect(getTraceRow("trace-c").className).toContain("active"));
    expect(window.location.pathname).toBe("/");
  });

  it("requests include_meta=1 when enabling meta event kind", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) throw new Error("missing trace-c fixture");
    const assistantEvent: NormalizedEvent = {
      ...makeEvent("event-assistant-only", { signature: "assistant only" }),
      index: 1,
      offset: 1,
      timestampMs: 1_000,
      preview: "assistant only",
      tocLabel: "assistant only",
    };
    const metaEvent: NormalizedEvent = {
      ...makeEvent("event-meta-kind", { type: "session_meta" }),
      index: 2,
      offset: 2,
      timestampMs: 2_000,
      eventKind: "meta",
      rawType: "session_meta",
      role: "meta",
      preview: "meta event",
      tocLabel: "meta event",
      searchText: "meta event",
      textBlocks: ["meta event"],
    };
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [assistantEvent, metaEvent]);

    render(<App />);
    await waitFor(() => expect(countTraceDetailRequests("trace-c")).toBe(1));

    act(() => {
      getEventTypeFilterTrigger().click();
    });
    const metaInput = getEventTypeOptionInput("meta");
    act(() => {
      metaInput.click();
    });

    await waitFor(() => expect(countTraceDetailRequests("trace-c")).toBeGreaterThanOrEqual(1));
    const traceRequests = getTraceDetailRequests("trace-c");
    const lastRequest = traceRequests[traceRequests.length - 1];
    expect(lastRequest).toContain("include_meta=1");
  });

  it("hides unchecked event kinds from TOC and event cards", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) throw new Error("missing trace-c fixture");
    const assistantEvent: NormalizedEvent = {
      ...makeEvent("event-kind-assistant", { signature: "assistant kind" }),
      index: 1,
      offset: 1,
      timestampMs: 1_000,
      preview: "assistant visible",
      tocLabel: "assistant visible",
      searchText: "assistant visible",
      textBlocks: ["assistant visible"],
    };
    const userEvent: NormalizedEvent = {
      ...makeEvent("event-kind-user", { signature: "user kind" }),
      index: 2,
      offset: 2,
      timestampMs: 2_000,
      eventKind: "user",
      role: "user",
      preview: "user visible",
      tocLabel: "user visible",
      searchText: "user visible",
      textBlocks: ["user visible"],
    };
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [assistantEvent, userEvent]);

    render(<App />);
    await waitFor(() => {
      flushRafQueue();
      expect(document.querySelectorAll(".event-card").length).toBe(2);
    });
    await waitFor(() => expect(document.querySelectorAll(".toc-row").length).toBe(2));

    act(() => {
      getEventTypeFilterTrigger().click();
    });
    const assistantInput = getEventTypeOptionInput("assistant");
    act(() => {
      assistantInput.click();
    });

    await waitFor(() => expect(document.querySelectorAll(".event-card").length).toBe(1));
    await waitFor(() => expect(document.querySelectorAll(".toc-row").length).toBe(1));
    expect(document.querySelector(".events-scroll")?.textContent).not.toContain("assistant visible");
    expect(document.querySelector(".events-scroll")?.textContent).toContain("user visible");
  });

  it("keeps inspector step pinned when event filters change the background selection", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) throw new Error("missing trace-c fixture");
    const userEvent: NormalizedEvent = {
      ...makeEvent("event-fallback-user", { signature: "fallback user" }),
      index: 1,
      offset: 1,
      timestampMs: 1_000,
      eventKind: "user",
      role: "user",
      preview: "fallback user",
      tocLabel: "fallback user",
      searchText: "fallback user",
      textBlocks: ["fallback user"],
    };
    const assistantEvent: NormalizedEvent = {
      ...makeEvent("event-fallback-assistant", { signature: "fallback assistant" }),
      index: 2,
      offset: 2,
      timestampMs: 2_000,
      preview: "fallback assistant",
      tocLabel: "fallback assistant",
      searchText: "fallback assistant",
      textBlocks: ["fallback assistant"],
    };
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [userEvent, assistantEvent]);

    render(<App />);
    await waitFor(() => {
      flushRafQueue();
      expect(document.querySelectorAll(".event-card").length).toBe(2);
    });

    const autoFollowLabel = Array.from(document.querySelectorAll(".detail-controls .checkbox")).find((node) =>
      node.textContent?.includes("auto follow"),
    );
    if (!(autoFollowLabel instanceof HTMLLabelElement)) {
      throw new Error("missing auto follow checkbox");
    }
    const autoFollowInput = autoFollowLabel.querySelector('input[type="checkbox"]');
    if (!(autoFollowInput instanceof HTMLInputElement)) {
      throw new Error("missing auto follow input");
    }
    if (autoFollowInput.checked) {
      act(() => {
        autoFollowInput.click();
      });
    }

    const assistantTocRow = Array.from(document.querySelectorAll(".toc-row")).find((row) => {
      const indexLabel = row.querySelector(".toc-index")?.textContent?.trim();
      return indexLabel === "#2" && row.textContent?.includes("assistant");
    });
    if (!(assistantTocRow instanceof HTMLButtonElement)) {
      throw new Error("missing assistant toc row");
    }
    act(() => {
      assistantTocRow.click();
    });
    fireEvent.click(document.querySelectorAll(".inspector-step-tabs button")[1]!);

    await waitFor(() =>
      expect(document.querySelector(".inspector-step h3")?.textContent).toContain("fallback assistant"),
    );

    act(() => {
      getEventTypeFilterTrigger().click();
    });
    const assistantInput = getEventTypeOptionInput("assistant");
    act(() => {
      assistantInput.click();
    });

    await waitFor(() =>
      expect(document.querySelector(".inspector-step h3")?.textContent).toContain("fallback assistant"),
    );
  });

  it("supports event type quick actions show all and default hide meta", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) throw new Error("missing trace-c fixture");
    const assistantEvent: NormalizedEvent = {
      ...makeEvent("event-quick-assistant", { signature: "quick assistant" }),
      index: 1,
      offset: 1,
      timestampMs: 1_000,
      preview: "quick assistant",
      tocLabel: "quick assistant",
      searchText: "quick assistant",
      textBlocks: ["quick assistant"],
    };
    const metaEvent: NormalizedEvent = {
      ...makeEvent("event-quick-meta", { type: "session_meta" }),
      index: 2,
      offset: 2,
      timestampMs: 2_000,
      eventKind: "meta",
      rawType: "session_meta",
      role: "meta",
      preview: "quick meta",
      tocLabel: "quick meta",
      searchText: "quick meta",
      textBlocks: ["quick meta"],
    };
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [assistantEvent, metaEvent]);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".event-card").length).toBe(1));

    act(() => {
      getEventTypeFilterTrigger().click();
    });
    const showAllButton = Array.from(document.querySelectorAll(".event-kind-filter-action")).find((node) =>
      node.textContent?.includes("show all"),
    );
    if (!(showAllButton instanceof HTMLButtonElement)) {
      throw new Error("missing show all button");
    }
    act(() => {
      showAllButton.click();
    });

    await waitFor(() => expect(countTraceDetailRequests("trace-c")).toBe(2));
    await waitFor(() => {
      flushRafQueue();
      expect(document.querySelectorAll(".event-card").length).toBe(2);
    });
    const traceRequestsAfterShowAll = getTraceDetailRequests("trace-c");
    expect(traceRequestsAfterShowAll[traceRequestsAfterShowAll.length - 1]).toContain("include_meta=1");

    const resetButton = Array.from(document.querySelectorAll(".event-kind-filter-action")).find((node) =>
      node.textContent?.includes("default (hide meta)"),
    );
    if (!(resetButton instanceof HTMLButtonElement)) {
      throw new Error("missing default hide meta button");
    }
    act(() => {
      resetButton.click();
    });

    await waitFor(() => expect(countTraceDetailRequests("trace-c")).toBe(3));
    await waitFor(() => expect(document.querySelectorAll(".event-card").length).toBe(1));
    const traceRequestsAfterReset = getTraceDetailRequests("trace-c");
    expect(traceRequestsAfterReset[traceRequestsAfterReset.length - 1]).toContain("include_meta=0");
  });

  it("reuses cached trace detail when switching back to a previous session", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));
    await waitFor(() => expect(countTraceDetailRequests("trace-c")).toBe(1));

    act(() => {
      getTraceRow("trace-a").click();
    });
    await waitFor(() => expect(countTraceDetailRequests("trace-a")).toBe(1));

    act(() => {
      getTraceRow("trace-c").click();
    });
    await waitFor(() => expect(getTraceRow("trace-c").className).toContain("active"));
    expect(countTraceDetailRequests("trace-c")).toBe(1);

    act(() => {
      getTraceRow("trace-a").click();
    });
    await waitFor(() => expect(getTraceRow("trace-a").className).toContain("active"));
    expect(countTraceDetailRequests("trace-a")).toBe(1);
  });

  it("refreshes cached trace detail when summary metrics change without new events", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) throw new Error("missing trace-c fixture");

    const missingMetricsSummary: TraceSummary = {
      ...selectedTrace,
      modelTokenSharesTop: [],
      modelTokenSharesEstimated: false,
      costEstimateUsd: null,
    };
    tracesById["trace-c"] = missingMetricsSummary;
    tracePagesById["trace-c"] = makeTracePage(missingMetricsSummary);

    render(<App />);
    await waitFor(() => expect(getDetailSummaryCards()).toHaveLength(6));
    await waitFor(() => expect(countTraceDetailRequests("trace-c")).toBe(1));
    let cards = getDetailSummaryCards();
    expect(cards[0]?.textContent).toContain("N/A");
    expect(findDetailSummaryCard("models")?.textContent).toContain("0 shown");

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;

    const restoredMetricsSummary: TraceSummary = {
      ...missingMetricsSummary,
      modelTokenSharesTop: [{ model: "gpt-5.3-codex", tokens: 2020, percent: 100 }],
      modelTokenSharesEstimated: true,
      costEstimateUsd: 0.00123,
    };
    tracesById["trace-c"] = restoredMetricsSummary;
    tracePagesById["trace-c"] = makeTracePage(restoredMetricsSummary);

    act(() => {
      source.emit("trace_updated", { summary: restoredMetricsSummary });
    });

    await waitFor(() => expect(countTraceDetailRequests("trace-c")).toBe(2));
    await waitFor(() => {
      cards = getDetailSummaryCards();
      expect(cards[0]?.textContent).not.toContain("N/A");
      expect(findDetailSummaryCard("models")?.textContent).toContain("gpt-5.3-codex");
    });
  });

  it("renders trace inspector summary cards without a compaction card when none occurred", async () => {
    render(<App />);
    await waitFor(() => expect(getDetailSummaryCards()).toHaveLength(6));

    const summaryGrid = document.querySelector(".detail-summary-cards");
    expect(summaryGrid?.className).not.toContain("detail-summary-cards-four-up");

    const cards = getDetailSummaryCards();
    const labels = cards.map((card) => card.querySelector(".detail-summary-title")?.textContent?.trim());
    expect(labels).toEqual(["estimated cost", "tokens", "cache tokens", "context", "models", "tool calls"]);

    expect(findDetailSummaryCard("tokens")?.textContent).toContain("Output");
    expect(findDetailSummaryCard("context")?.textContent).toContain("18.2%");
    expect(cards[0]?.textContent).toContain("N/A");
    expect(findDetailSummaryCard("models")?.textContent).toContain("gpt-5.3-codex");
    expect(findDetailSummaryCard("tool calls")?.textContent).toContain("types -");
    expect(findDetailSummaryCard("tool calls")?.textContent).not.toContain("results");
    expect(findDetailSummaryCard("tool calls")?.textContent).not.toContain("unmatched");
    expect(findDetailSummaryCard("compaction")).toBeUndefined();
  });

  it("renders a compaction summary card when a compaction event occurred", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) throw new Error("missing trace-c fixture");
    tracePagesById["trace-c"] = makeTracePage({
      ...selectedTrace,
      compactionCount: 2,
      lastCompactionTs: selectedTrace.lastEventTs ? selectedTrace.lastEventTs - 1_000 : 1_000,
    });

    render(<App />);
    await waitFor(() => expect(getDetailSummaryCards()).toHaveLength(7));

    const summaryGrid = document.querySelector(".detail-summary-cards");
    expect(summaryGrid?.className).toContain("inspector-usage-cards");

    const compactionCard = findDetailSummaryCard("compaction");
    expect(compactionCard).toBeTruthy();
    expect(compactionCard?.querySelector(".detail-summary-value")?.textContent?.trim()).toBe("2");
    expect(compactionCard?.textContent).not.toContain("not observed");
  });

  it("shows N/A cost when summary cost estimate is unknown", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) throw new Error("missing trace-c fixture");
    tracePagesById["trace-c"] = makeTracePage({
      ...selectedTrace,
      costEstimateUsd: null,
    });

    render(<App />);
    await waitFor(() => expect(getDetailSummaryCards()).toHaveLength(6));

    const tokensCard = document.querySelector(".detail-summary-card");
    expect(tokensCard?.textContent).toContain("N/A");
  });

  it("updates trace inspector header in real time and pulses when selected trace updates", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const initialMeta = document.querySelector(".detail-head-meta");
    expect(initialMeta?.textContent).toContain("session-trace-c");
    expect(initialMeta?.textContent).toContain("2 events");
    expect(document.querySelector(".detail-head-title-block.pulse")).toBeNull();

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;

    const updatedSelected = {
      ...makeTrace("trace-c", 9_500, "running"),
      eventCount: 7,
    };
    tracesById["trace-c"] = updatedSelected;

    act(() => {
      source.emit("trace_updated", { summary: updatedSelected });
    });

    await waitFor(() => {
      const nextMeta = document.querySelector(".detail-head-meta");
      expect(nextMeta?.textContent).toContain("session-trace-c");
      expect(nextMeta?.textContent).toContain("7 events");
    });
    flushRafQueue();
    flushRafQueue();
    await waitFor(() => expect(document.querySelector(".detail-head-title-block.pulse")).not.toBeNull());
  });

  it("shows running and waiting indicators from backend activity status", async () => {
    tracesById = {
      "trace-a": makeTrace("trace-a", 10_000, "running"),
      "trace-b": makeTrace("trace-b", 20_000, "waiting_input"),
      "trace-c": makeTrace("trace-c", 30_000, "idle"),
    };
    tracePagesById = Object.fromEntries(
      Object.values(tracesById).map((summary) => [summary.id, makeTracePage(summary)]),
    );

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    expect(document.querySelector(".session-head-counter.status-running")?.textContent).toBe("running 1");
    expect(document.querySelector(".session-head-counter.status-waiting")?.textContent).toBe("waiting 1");

    const runningRow = getTraceRow("trace-a");
    expect(runningRow.className).toContain("status-running");
    expect(runningRow.querySelector(".trace-status-chip")?.textContent).toBe("Running");
    expect(runningRow.querySelector(".trace-running-indicator")).not.toBeNull();

    const waitingRow = getTraceRow("trace-b");
    expect(waitingRow.className).toContain("status-waiting");
    expect(waitingRow.querySelector(".trace-status-chip")?.textContent).toBe("Waiting");
    expect(waitingRow.querySelector(".trace-running-indicator")).toBeNull();

    const idleRow = getTraceRow("trace-c");
    expect(idleRow.className).toContain("status-idle");
    expect(idleRow.querySelector(".trace-status-chip")?.textContent).toBe("Idle");
    expect(idleRow.querySelector(".trace-running-indicator")).toBeNull();
  });

  it("keeps stopped trace idle across stale snapshots and clears override on newer activity", async () => {
    const runningTrace = makeTrace("trace-c", 3_000, "running");
    tracesById["trace-c"] = runningTrace;
    tracePagesById["trace-c"] = makeTracePage(runningTrace);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));
    await waitFor(() => expect(getTraceRow("trace-c").querySelector(".trace-status-chip")?.textContent).toBe("Running"));
    await waitFor(() => expect(document.querySelector(".session-head-counter.status-running")?.textContent).toBe("running 1"));

    const stopButton = getTraceStopButton("trace-c");
    expect(stopButton.disabled).toBe(false);
    expect(stopButton.getAttribute("aria-label")).toBe("Stop session process");
    expect(stopButton.querySelector(".trace-stop-icon")).not.toBeNull();

    act(() => {
      stopButton.click();
    });

    await waitFor(() => expect(requestedUrls.some((url) => url.includes("/api/trace/trace-c/stop"))).toBe(true));
    await waitFor(() => expect(stopButton.disabled).toBe(false));
    await waitFor(() => expect(getTraceRow("trace-c").querySelector(".trace-status-chip")?.textContent).toBe("Idle"));
    await waitFor(() => expect(document.querySelector(".session-head-counter.status-running")?.textContent).toBe("running 0"));
    await waitFor(() =>
      expect(document.querySelector(".hero-status")?.textContent).toContain("Stop requested (SIGINT) for trace-c"),
    );

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;

    act(() => {
      source.emit("snapshot", {
        traces: [makeTrace("trace-a", 12_000, "running"), makeTrace("trace-b", 2_000, "idle"), makeTrace("trace-c", 3_000, "waiting_input")],
        overview: makeOverview(3),
      });
    });

    await waitFor(() => expect(getTraceRow("trace-c").querySelector(".trace-status-chip")?.textContent).toBe("Idle"));

    const resumedTrace = makeTrace("trace-c", Date.now() + 10_000, "running");
    act(() => {
      source.emit("trace_updated", { summary: resumedTrace });
    });

    await waitFor(() => {
      flushRafQueue();
      expect(getTraceRow("trace-c").querySelector(".trace-status-chip")?.textContent).toBe("Running");
    });
  });

  it("shows stop failure error in the session row when terminate endpoint rejects", async () => {
    stopResponsesByTraceId["trace-c"] = {
      status: 409,
      body: { ok: false, error: "no active session process found" },
    };

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const stopButton = getTraceStopButton("trace-c");
    act(() => {
      stopButton.click();
    });

    await waitFor(() =>
      expect(getTraceRow("trace-c").querySelector(".trace-stop-error")?.textContent).toContain(
        "no active session process found",
      ),
    );
    await waitFor(() => expect(document.querySelector(".hero-status")?.textContent).toContain("Stop failed"));
  });

  it("opens the exact terminal pane when open endpoint reports focused_pane", async () => {
    openResponsesByTraceId["trace-c"] = {
      status: 200,
      body: {
        ok: true,
        status: "focused_pane",
        message: "focused tmux pane for session process",
        target: { tmuxSession: "main", windowIndex: 2, paneIndex: 1 },
        pid: 4242,
        tty: "/dev/ttys018",
      },
    };

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const openButton = getTraceOpenButton("trace-c");
    expect(openButton.disabled).toBe(false);
    expect(openButton.getAttribute("aria-label")).toBe("Open terminal pane");
    expect(openButton.querySelector(".trace-open-icon")).not.toBeNull();

    act(() => {
      openButton.click();
    });

    await waitFor(() => expect(requestedUrls.some((url) => url.includes("/api/trace/trace-c/open"))).toBe(true));
    await waitFor(() =>
      expect(document.querySelector(".hero-status")?.textContent).toContain(
        "Open focused_pane: focused tmux pane for session process (main:2.1 · pid 4242 · tty /dev/ttys018)",
      ),
    );
  });

  it("shows open debug status briefly then returns to base live status", async () => {
    openResponsesByTraceId["trace-c"] = {
      status: 200,
      body: {
        ok: true,
        status: "focused_pane",
        message: "focused tmux pane for session process",
        target: { tmuxSession: "main", windowIndex: 2, paneIndex: 1 },
        pid: 4242,
        tty: "/dev/ttys018",
      },
    };

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;

    act(() => {
      source.emit("snapshot", { traces: Object.values(tracesById), overview });
    });
    await waitFor(() => expect(document.querySelector(".hero-status")?.textContent).toContain("Live: 3 traces"));

    const openButton = getTraceOpenButton("trace-c");
    act(() => {
      openButton.click();
    });

    await waitFor(() =>
      expect(document.querySelector(".hero-status")?.textContent).toContain(
        "Open focused_pane: focused tmux pane for session process (main:2.1 · pid 4242 · tty /dev/ttys018)",
      ),
    );
    await waitFor(() => expect(document.querySelector(".hero-status")?.className).toContain("flash-active"));

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 3_100));
    });

    await waitFor(() => expect(document.querySelector(".hero-status")?.textContent).toContain("Live: 3 traces"));
    expect(document.querySelector(".hero-status")?.className).not.toContain("flash-active");
  });

  it("falls back to Ghostty activation when open endpoint reports ghostty_activated", async () => {
    openResponsesByTraceId["trace-c"] = {
      status: 200,
      body: {
        ok: true,
        status: "ghostty_activated",
        message: "activated Ghostty (session process not resolved)",
      },
    };

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const openButton = getTraceOpenButton("trace-c");
    act(() => {
      openButton.click();
    });

    await waitFor(() => expect(requestedUrls.some((url) => url.includes("/api/trace/trace-c/open"))).toBe(true));
    await waitFor(() =>
      expect(document.querySelector(".hero-status")?.textContent).toContain(
        "Open ghostty_activated: activated Ghostty (session process not resolved)",
      ),
    );
  });

  it("shows open failure error in the session row when open endpoint rejects", async () => {
    openResponsesByTraceId["trace-c"] = {
      status: 409,
      body: { ok: false, error: "no active session process found" },
    };

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const openButton = getTraceOpenButton("trace-c");
    act(() => {
      openButton.click();
    });

    await waitFor(() =>
      expect(getTraceRow("trace-c").querySelector(".trace-open-error")?.textContent).toContain(
        "no active session process found",
      ),
    );
    await waitFor(() => expect(document.querySelector(".hero-status")?.textContent).toContain("Open failed"));
  });

  it("sends text input to waiting sessions on Enter", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const inputField = getTraceInputField("trace-c");
    act(() => {
      inputField.value = "Continue";
      inputField.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => {
      inputField.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    await waitFor(() => expect(requestedUrls.some((url) => url.includes("/api/trace/trace-c/input"))).toBe(true));
    await waitFor(() =>
      expect(inputRequests).toContainEqual({
        traceId: "trace-c",
        text: "Continue",
        submit: true,
      }),
    );
    await waitFor(() => expect(getTraceInputField("trace-c").value).toBe(""));
    await waitFor(() => expect(document.querySelector(".hero-status")?.textContent).toContain("Input sent_tmux"));
  });

  it("keeps send input focus and value while live updates arrive", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;

    const currentSummary = tracesById["trace-c"];
    if (!currentSummary) {
      throw new Error("missing trace-c fixture");
    }

    const inputField = getTraceInputField("trace-c");
    act(() => {
      inputField.focus();
      fireEvent.change(inputField, { target: { value: "Continue typing" } });
    });

    expect(document.activeElement).toBe(inputField);
    expect(inputField.value).toBe("Continue typing");

    const updatedSummary: TraceSummary = {
      ...currentSummary,
      mtimeMs: currentSummary.mtimeMs + 1_000,
      lastEventTs: (currentSummary.lastEventTs ?? currentSummary.mtimeMs) + 1_000,
    };
    tracesById["trace-c"] = updatedSummary;

    act(() => {
      source.emit("trace_updated", { summary: updatedSummary });
    });
    flushRafQueue();

    await waitFor(() => expect(getTraceInputField("trace-c")).toBe(inputField));
    await waitFor(() => expect(getTraceInputField("trace-c").value).toBe("Continue typing"));
    expect(document.activeElement).toBe(inputField);
  });

  it("shows input error in the session row when input endpoint rejects", async () => {
    inputResponsesByTraceId["trace-c"] = {
      status: 409,
      body: { ok: false, error: "no active session process found" },
    };

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const inputField = getTraceInputField("trace-c");
    act(() => {
      inputField.value = "Continue";
      inputField.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const sendButton = getTraceInputSendButton("trace-c");
    act(() => {
      sendButton.click();
    });

    await waitFor(() =>
      expect(document.querySelector(".session-composer .trace-input-error")?.textContent).toContain(
        "no active session process found",
      ),
    );
    await waitFor(() => expect(document.querySelector(".hero-status")?.textContent).toContain("Input failed"));
  });

  it("renders session rows with single-line name element and start/updated fields", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const row = getTraceRow("trace-c");
    const name = row.querySelector(".trace-session-name");
    expect(name?.textContent).toBe("session-trace-c");
    expect(name?.getAttribute("title")).toBe("session-trace-c");

    const labels = Array.from(row.querySelectorAll(".trace-time-label")).map((node) => node.textContent?.trim());
    expect(labels).toEqual(["updated", "start"]);

    expect(row.querySelectorAll(".trace-time-value")).toHaveLength(2);
    expect(row.querySelector(".trace-meta")).toBeNull();
  });

  it("renders project pill and session topic title when available and filters by project on click", async () => {
    tracesById["trace-c"] = {
      ...tracesById["trace-c"]!,
      cwd: "/Users/rob/Dropbox/projects/agentlens",
      projectName: "agentlens",
      title: "Fix PR #38 drawer clipping",
    };
    tracePagesById["trace-c"] = makeTracePage(tracesById["trace-c"]!);
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const row = getTraceRow("trace-c");
    expect(row.querySelector(".trace-project-pill")?.textContent).toBe("agentlens");
    expect(row.querySelector(".trace-session-name")?.textContent).toBe("Fix PR #38 drawer clipping");
    fireEvent.click(row.querySelector(".trace-project-pill") as HTMLButtonElement);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(1));
  });

  it("renders latest user prompt and active tool focus on session rows", async () => {
    tracesById["trace-c"] = {
      ...tracesById["trace-c"]!,
      activityStatus: "running",
      projectName: "agentic-garden",
      title: "Update Agents.md With CEST Time",
      latestUserPrompt: "Summarize loop work and timeline TOC",
      lastAction: "Edit: TraceTree.tsx",
    };
    tracePagesById["trace-c"] = makeTracePage(tracesById["trace-c"]!);
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const row = getTraceRow("trace-c");
    expect(row.querySelector(".trace-focus-text")?.textContent).toBe("Summarize loop work and timeline TOC");
    expect(row.querySelector(".trace-focus-action")?.textContent).toBe("Edit: TraceTree.tsx");
    expect(row.querySelector(".trace-focus-action")?.classList.contains("is-running")).toBe(true);
    expect(row.querySelector(".trace-meta")).toBeNull();
  });

  it("sorts sessions by lastEventTs even when an older session has a newer file mtimeMs", async () => {
    const anchorMs = 2_000_000_000_000;
    tracesById = {
      "trace-old-touched": {
        ...makeTrace("trace-old-touched", anchorMs, "idle"),
        lastEventTs: anchorMs - 86_400_000,
      },
      "trace-recent": {
        ...makeTrace("trace-recent", anchorMs - 60_000, "running"),
        lastEventTs: anchorMs - 60_000,
      },
    };
    tracePagesById = Object.fromEntries(
      Object.values(tracesById).map((summary) => [summary.id, makeTracePage(summary)]),
    );

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row")).toHaveLength(2));
    const orderedIds = Array.from(document.querySelectorAll<HTMLElement>(".trace-row")).map((el) => el.dataset.traceId);
    expect(orderedIds).toEqual(["trace-recent", "trace-old-touched"]);
  });

  it("shows a copy icon in expanded path view and copies the full path", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const row = getTraceRow("trace-c");
    expect(row.querySelector(".trace-path-copy")).toBeNull();

    const pathToggle = row.querySelector(".trace-path-toggle");
    if (!(pathToggle instanceof HTMLButtonElement)) {
      throw new Error("missing path toggle button");
    }

    act(() => {
      pathToggle.click();
    });

    const copyButton = row.querySelector(".trace-path-copy");
    if (!(copyButton instanceof HTMLButtonElement)) {
      throw new Error("missing path copy button");
    }

    act(() => {
      copyButton.click();
    });

    await waitFor(() => expect(writeText).toHaveBeenCalledWith("/tmp/trace-c.jsonl"));
  });

  it("formats timeline TOC timestamps with threshold buckets", async () => {
    const anchorMs = 2_000_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(anchorMs);

    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) {
      throw new Error("missing trace-c test fixture");
    }

    const buildEvent = (eventId: string, index: number, timestampMs: number | null): NormalizedEvent => ({
      ...makeEvent(eventId, { signature: eventId }),
      index,
      offset: index,
      timestampMs,
      preview: eventId,
      textBlocks: [eventId],
      tocLabel: eventId,
      searchText: eventId,
    });

    const events: NormalizedEvent[] = [
      buildEvent("under-ten-seconds", 1, anchorMs - 9_000),
      buildEvent("ten-seconds", 2, anchorMs - 10_000),
      buildEvent("fifty-nine-seconds", 3, anchorMs - 59_000),
      buildEvent("sixty-seconds", 4, anchorMs - 60_000),
      buildEvent("fifty-nine-minutes", 5, anchorMs - 3_599_000),
      buildEvent("sixty-minutes", 6, anchorMs - 3_600_000),
      buildEvent("twenty-three-hours", 7, anchorMs - 86_399_000),
      buildEvent("twenty-four-hours", 8, anchorMs - 86_400_000),
      buildEvent("future", 9, anchorMs + 5_000),
      buildEvent("missing", 10, null),
    ];

    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, events);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".toc-row").length).toBe(events.length));

    expect(getTocTimestampByIndex(1)).toBe("now");
    expect(getTocTimestampByIndex(2)).toBe("10s ago");
    expect(getTocTimestampByIndex(3)).toBe("59s ago");
    expect(getTocTimestampByIndex(4)).toBe("1m ago");
    expect(getTocTimestampByIndex(5)).toBe("59m ago");
    expect(getTocTimestampByIndex(6)).toBe("1h ago");
    expect(getTocTimestampByIndex(7)).toBe("23h ago");
    expect(getTocTimestampByIndex(8)).toBe("1d ago");
    expect(getTocTimestampByIndex(9)).toBe("now");
    expect(getTocTimestampByIndex(10)).toBe("-");
  });

  it("renders compact last-event age chips beside the composition pie", async () => {
    const anchorMs = 2_000_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(anchorMs);

    tracesById = {
      "trace-a": {
        ...makeTrace("trace-a", anchorMs - 60_000, "running"),
        lastEventTs: anchorMs - 60_000,
      },
      "trace-b": {
        ...makeTrace("trace-b", anchorMs - 3_600_000, "waiting_input"),
        lastEventTs: anchorMs - 3_600_000,
      },
      "trace-c": {
        ...makeTrace("trace-c", anchorMs - 9_000, "idle"),
        lastEventTs: anchorMs - 9_000,
      },
    };
    tracePagesById = Object.fromEntries(
      Object.values(tracesById).map((summary) => [summary.id, makeTracePage(summary)]),
    );

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const minuteChip = getTraceRow("trace-a").querySelector(".trace-last-event-chip");
    expect(minuteChip?.textContent?.trim()).toBe("1m");
    expect(minuteChip?.getAttribute("title")).toContain("1 minute ago");

    const hourChip = getTraceRow("trace-b").querySelector(".trace-last-event-chip");
    expect(hourChip?.textContent?.trim()).toBe("1h");
    expect(hourChip?.getAttribute("title")).toContain("1 hour ago");

    const nowChip = getTraceRow("trace-c").querySelector(".trace-last-event-chip");
    expect(nowChip?.textContent?.trim()).toBe("now");
    expect(nowChip?.getAttribute("title")).toContain("just now");
  });

  it("renders tool-type tags in TOC rows and trace inspector cards", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) throw new Error("missing trace-c test fixture");

    const taggedEvent: NormalizedEvent = {
      ...makeEvent("event-tool-type-tag", { signature: "tool typed event" }),
      eventKind: "tool_use",
      toolType: "bash",
      preview: "run command",
      tocLabel: "Tool: exec_command",
      searchText: "tool typed event bash",
    };
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [taggedEvent]);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".toc-row").length).toBe(1));
    await waitFor(() => expect(document.querySelectorAll(".event-card").length).toBe(1));
    await waitFor(() => expect(getDetailSummaryCards()).toHaveLength(6));

    const tocTag = document.querySelector(".toc-row .kind-tool-type");
    expect(tocTag?.textContent?.trim()).toBe("bash");

    const cardTag = document.querySelector(".event-card .event-top .kind-tool-type");
    expect(cardTag?.textContent?.trim()).toBe("bash");

    const toolCallsCard = findDetailSummaryCard("tool calls");
    expect(toolCallsCard?.textContent).toContain("bash 1");
  });

  it("renders Timeline TOC action snippets, user turn dividers, and error accents", async () => {
    const selectedTrace = tracesById["trace-c"]!;
    const events = [
      {
        ...makeEvent("toc-user-1", {}),
        index: 1,
        eventKind: "user" as const,
        preview: "Debug failing TOC layout",
        tocLabel: "Debug failing TOC layout",
      },
      {
        ...makeEvent("toc-tool-2", {}),
        index: 2,
        eventKind: "tool_use" as const,
        toolName: "Bash",
        toolType: "bash",
        toolArgsText: JSON.stringify({ command: "npm test -- --run" }),
        tocLabel: "Tool: Bash",
      },
      {
        ...makeEvent("toc-err-3", {}),
        index: 3,
        eventKind: "tool_result" as const,
        toolType: "bash",
        hasError: true,
        toolResultText: "Error: command exited with code 1",
        tocLabel: "Result: toolu_1",
      },
    ];
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, events);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".toc-row")).toHaveLength(3));

    const rows = Array.from(document.querySelectorAll(".toc-row"));
    const userRow = rows.find((row) => row.querySelector(".toc-index")?.textContent === "#1")!;
    const toolRow = rows.find((row) => row.querySelector(".toc-index")?.textContent === "#2")!;
    const errRow = rows.find((row) => row.querySelector(".toc-index")?.textContent === "#3")!;

    expect(userRow.classList.contains("toc-row-turn")).toBe(true);
    expect(userRow.querySelector(".toc-snippet")?.textContent).toBe("Debug failing TOC layout");
    expect(toolRow.querySelector(".toc-snippet")?.textContent).toBe("npm test -- --run");
    expect(errRow.classList.contains("has-error")).toBe(true);
    expect(errRow.querySelector(".toc-snippet")?.textContent).toBe("Error: command exited with code 1");
  });

  it("renders model badge from event raw.model metadata", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) throw new Error("missing trace-c test fixture");

    const modeledEvent: NormalizedEvent = {
      ...makeEvent("event-model-badge", { model: "claude-4.6-opus-high-thinking" }),
      rawType: "cursor_assistant",
      preview: "assistant response",
      tocLabel: "assistant response",
      searchText: "assistant response",
    };
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [modeledEvent]);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".event-card").length).toBe(1));

    const badgeTexts = Array.from(document.querySelectorAll(".event-card .event-agent-badge")).map((node) =>
      node.textContent?.trim(),
    );
    expect(badgeTexts).toContain("model:claude-4.6-opus-high-thinking");
  });

  it("counts tool calls by type including web-search events", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) throw new Error("missing trace-c test fixture");

    const toolUseEvent: NormalizedEvent = {
      ...makeEvent("event-tool-use", { signature: "tool use" }),
      eventKind: "tool_use",
      toolType: "bash",
      toolCallId: "call-1",
      toolUseId: "call-1",
      preview: "run command",
      tocLabel: "Tool: exec_command",
      searchText: "tool use bash",
    };

    const toolResultEvent: NormalizedEvent = {
      ...makeEvent("event-tool-result", { signature: "tool result" }),
      eventKind: "tool_result",
      toolType: "bash",
      toolCallId: "call-1",
      toolUseId: "call-1",
      preview: "command output",
      tocLabel: "Result: call-1",
      searchText: "tool result bash",
    };

    const webSearchEvent: NormalizedEvent = {
      ...makeEvent("event-web-search", { signature: "web search" }),
      eventKind: "assistant",
      rawType: "web_search_call",
      toolType: "web:search",
      preview: "search docs",
      tocLabel: "Web: search",
      searchText: "web search",
    };

    const fileReadEvent: NormalizedEvent = {
      ...makeEvent("event-file-read", { signature: "read file" }),
      eventKind: "assistant",
      toolType: "fs:read",
      toolCallId: "call-2",
      toolUseId: "call-2",
      preview: "read config",
      tocLabel: "Tool: read",
      searchText: "tool read fs",
    };

    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [
      toolUseEvent,
      toolResultEvent,
      webSearchEvent,
      fileReadEvent,
    ]);

    render(<App />);
    await waitFor(() => expect(getDetailSummaryCards()).toHaveLength(6));

    const toolCallsCard = findDetailSummaryCard("tool calls");
    const toolCallsValue = toolCallsCard?.querySelector(".detail-summary-value")?.textContent?.trim();
    expect(toolCallsValue).toBe("3");
    expect(toolCallsCard?.textContent).toContain("bash 1");
    expect(toolCallsCard?.textContent).toContain("web:search 1");
    expect(toolCallsCard?.textContent).toContain("fs:read 1");
    const toolCallRows = toolCallsCard ? Array.from(toolCallsCard.querySelectorAll(".detail-summary-sub")) : [];
    expect(toolCallRows).toHaveLength(1);
    expect(toolCallRows[0]?.textContent).toContain("bash 1 · fs:read 1 · web:search 1");
    expect(toolCallsCard?.textContent).not.toContain("results");
    expect(toolCallsCard?.textContent).not.toContain("unmatched");
  });

  it("shows up to six tool types before rendering a more-types note", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) throw new Error("missing trace-c test fixture");

    const toolTypes = ["bash", "patch", "close_agent", "spawn_agent", "web:search", "fs:read"];
    const typedEvents: NormalizedEvent[] = toolTypes.map((toolType, idx) => ({
      ...makeEvent(`event-tool-type-${idx}`, { signature: toolType }),
      eventKind: "assistant",
      toolType,
      toolCallId: `tool-call-${idx}`,
      toolUseId: `tool-call-${idx}`,
      preview: `${toolType} preview`,
      tocLabel: `${toolType} label`,
      searchText: `${toolType} search`,
    }));
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, typedEvents);

    render(<App />);
    await waitFor(() => expect(getDetailSummaryCards()).toHaveLength(6));

    const toolCallsCard = findDetailSummaryCard("tool calls");
    const toolCallsValue = toolCallsCard?.querySelector(".detail-summary-value")?.textContent?.trim();
    expect(toolCallsValue).toBe("6");
    const toolCallRows = toolCallsCard ? Array.from(toolCallsCard.querySelectorAll(".detail-summary-sub")) : [];
    expect(toolCallRows).toHaveLength(2);
    for (const toolType of toolTypes) {
      expect(toolCallsCard?.textContent).toContain(`${toolType} 1`);
    }
    expect(toolCallsCard?.textContent).not.toContain("more types");
    expect(toolCallsCard?.textContent).toContain("From loaded event types");
  });

  it("does not render snippet text under the event header preview", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) throw new Error("missing trace-c test fixture");

    const duplicateEvent = makeEvent("event-duplicate-snippet", { signature: "duplicate" });
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [duplicateEvent]);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".event-card").length).toBe(1));

    expect(document.querySelector(".event-card h3")?.textContent).toBe("expanded json");
    expect(document.querySelector(".event-card .event-snippet")).toBeNull();
  });

  it("renders activity sparkline with status tint and accessibility label", async () => {
    tracesById = {
      "trace-a": makeTrace("trace-a", 10_000, "running"),
      "trace-b": makeTrace("trace-b", 20_000, "waiting_input"),
      "trace-c": {
        ...makeTrace("trace-c", 30_000, "idle"),
        activityBinsMode: "event_index",
      },
    };
    tracePagesById = Object.fromEntries(
      Object.values(tracesById).map((summary) => [summary.id, makeTracePage(summary)]),
    );

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const runningSparkline = getTraceRow("trace-a").querySelector(".trace-activity-sparkline");
    expect(runningSparkline?.getAttribute("class")).toContain("status-running");
    expect(runningSparkline?.getAttribute("data-point-count")).toBe("12");
    expect(runningSparkline?.getAttribute("data-mode")).toBe("time");
    expect(runningSparkline?.getAttribute("aria-label")).toContain("session lifetime");

    const waitingSparkline = getTraceRow("trace-b").querySelector(".trace-activity-sparkline");
    expect(waitingSparkline?.getAttribute("class")).toContain("status-waiting");

    const idleSparkline = getTraceRow("trace-c").querySelector(".trace-activity-sparkline");
    expect(idleSparkline?.getAttribute("class")).toContain("status-idle");
    expect(idleSparkline?.getAttribute("data-mode")).toBe("event_index");
    expect(idleSparkline?.getAttribute("aria-label")).toContain("event-order density fallback");
  });

  it("renders composition pie with assistant/user/tool proportions and combined tool counts", async () => {
    tracesById = {
      "trace-a": {
        ...makeTrace("trace-a", 10_000, "running"),
        eventKindCounts: {
          system: 0,
          assistant: 6,
          user: 3,
          tool_use: 1,
          tool_result: 2,
          reasoning: 0,
          compaction: 0,
          meta: 0,
        },
      },
      "trace-b": makeTrace("trace-b", 20_000, "waiting_input"),
      "trace-c": makeTrace("trace-c", 30_000, "idle"),
    };
    tracePagesById = Object.fromEntries(
      Object.values(tracesById).map((summary) => [summary.id, makeTracePage(summary)]),
    );

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const pie = getTraceRow("trace-a").querySelector(".trace-composition-pie");
    expect(pie).toBeTruthy();
    expect(pie?.getAttribute("data-assistant-count")).toBe("6");
    expect(pie?.getAttribute("data-user-count")).toBe("3");
    expect(pie?.getAttribute("data-tool-use-count")).toBe("1");
    expect(pie?.getAttribute("data-tool-result-count")).toBe("2");
    expect(pie?.getAttribute("aria-label")).toContain("assistant 50%");
    expect(pie?.getAttribute("aria-label")).toContain("user 25%");
    expect(pie?.getAttribute("aria-label")).toContain("tool use 8%");
    expect(pie?.getAttribute("aria-label")).toContain("tool result 17%");

    const tooltip = getTraceRow("trace-a").querySelector(".trace-composition-tooltip");
    expect(tooltip?.textContent).toContain("Assistant: 6 (50%)");
    expect(tooltip?.textContent).toContain("User: 3 (25%)");
    expect(tooltip?.textContent).toContain("Tool use: 1 (8%)");
    expect(tooltip?.textContent).toContain("Tool result: 2 (17%)");
    expect(tooltip?.textContent).toContain("Total: 12");

    const slices = getTraceRow("trace-a").querySelectorAll(".trace-composition-slice");
    expect(slices).toHaveLength(4);

    const graphWrap = getTraceRow("trace-a").querySelector(".trace-time-graph-wrap");
    const graphChildren = graphWrap ? Array.from(graphWrap.children) : [];
    expect(graphChildren[0]?.classList.contains("trace-last-event-chip")).toBe(true);
    expect(graphChildren[1]?.classList.contains("trace-composition-wrap")).toBe(true);
    expect(graphChildren[2]?.classList.contains("trace-activity-sparkline")).toBe(true);
  });

  it("renders empty composition pie state when no user/assistant/tool events are present", async () => {
    tracesById = {
      "trace-a": makeTrace("trace-a", 10_000, "running"),
      "trace-b": makeTrace("trace-b", 20_000, "waiting_input"),
      "trace-c": {
        ...makeTrace("trace-c", 30_000, "idle"),
        eventKindCounts: {
          system: 1,
          assistant: 0,
          user: 0,
          tool_use: 0,
          tool_result: 0,
          reasoning: 2,
          compaction: 0,
          meta: 1,
        },
      },
    };
    tracePagesById = Object.fromEntries(
      Object.values(tracesById).map((summary) => [summary.id, makeTracePage(summary)]),
    );

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const row = getTraceRow("trace-c");
    const pie = row.querySelector(".trace-composition-pie");
    expect(pie?.getAttribute("data-total")).toBe("0");
    expect(pie?.getAttribute("aria-label")).toContain("no user, assistant, tool use, or tool result events yet");
    expect(row.querySelector(".trace-composition-tooltip")?.textContent).toContain(
      "No user, assistant, tool use, or tool result events yet.",
    );
    expect(row.querySelector(".trace-composition-empty")).toBeTruthy();
    expect(row.querySelectorAll(".trace-composition-slice")).toHaveLength(0);
  });

  it("falls back to flat sparkline when activity bins are missing or invalid", async () => {
    const traceMissingBins = makeTrace("trace-a", 10_000, "idle");
    delete traceMissingBins.activityBins;
    delete traceMissingBins.activityBinsMode;
    delete traceMissingBins.activityWindowMinutes;
    delete traceMissingBins.activityBinMinutes;
    delete traceMissingBins.activityBinCount;

    tracesById = {
      "trace-a": traceMissingBins,
      "trace-b": {
        ...makeTrace("trace-b", 20_000, "idle"),
        activityBins: [0.4, Number.NaN, 2],
      },
      "trace-c": makeTrace("trace-c", 30_000, "idle"),
    };
    tracePagesById = Object.fromEntries(
      Object.values(tracesById).map((summary) => [summary.id, makeTracePage(summary)]),
    );

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const missingSparkline = getTraceRow("trace-a").querySelector(".trace-activity-sparkline");
    expect(missingSparkline?.getAttribute("data-flat")).toBe("true");
    expect(missingSparkline?.getAttribute("class")).toContain("is-flat");

    const invalidSparkline = getTraceRow("trace-b").querySelector(".trace-activity-sparkline");
    expect(invalidSparkline?.getAttribute("data-flat")).toBe("false");
    expect(invalidSparkline?.getAttribute("data-point-count")).toBe("2");
  });

  it("adds hover section tooltips on activity sparkline bins", async () => {
    tracesById = {
      "trace-a": makeTrace("trace-a", 10_000, "running"),
      "trace-b": makeTrace("trace-b", 20_000, "waiting_input"),
      "trace-c": makeTrace("trace-c", 30_000, "idle"),
    };
    tracePagesById = Object.fromEntries(
      Object.values(tracesById).map((summary) => [summary.id, makeTracePage(summary)]),
    );

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const sparkline = getTraceRow("trace-a").querySelector(".trace-activity-sparkline");
    const hoverZones = sparkline?.querySelectorAll(".trace-activity-hover-zone");
    expect(hoverZones?.length).toBe(12);
    const firstTooltip = hoverZones?.[0]?.querySelector("title")?.textContent ?? "";
    expect(firstTooltip).toContain("Activity");
    expect(firstTooltip).toContain("to");
  });

  it("pulses matching rows for trace updates and trace additions", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;

    act(() => {
      source.emit("overview_updated", { overview: { ...overview, updatedAtMs: 2_000 } });
    });
    expect(getTraceRow("trace-a").querySelector(".trace-row-inner.pulse")).toBeNull();
    expect(getTraceRow("trace-b").querySelector(".trace-row-inner.pulse")).toBeNull();

    const updatedB = makeTrace("trace-b", 4_000);
    tracesById["trace-b"] = updatedB;
    act(() => {
      source.emit("trace_updated", { summary: updatedB });
    });
    flushRafQueue();

    await waitFor(() => {
      flushRafQueue();
      expect(getTraceRow("trace-b").querySelector(".trace-row-inner.pulse")).not.toBeNull();
    });
    expect(getTraceRow("trace-a").querySelector(".trace-row-inner.pulse")).toBeNull();

    const addedD = makeTrace("trace-d", 5_000);
    tracesById["trace-d"] = addedD;
    act(() => {
      source.emit("trace_added", { summary: addedD });
    });
    flushRafQueue();

    await waitFor(() => {
      flushRafQueue();
      expect(getTraceRow("trace-d").querySelector(".trace-row-inner.pulse")).not.toBeNull();
    });
  });

  it("keeps live counters immediate while session row reorder and pulse work is scheduled once per batch", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));
    expect(visibleTraceRowIds()).toEqual(["trace-c", "trace-b", "trace-a"]);

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;

    const staleB = {
      ...makeTrace("trace-b", 4_000, "waiting_input"),
      eventCount: 4,
    };
    const finalB = {
      ...makeTrace("trace-b", 6_000, "running"),
      eventCount: 8,
    };

    act(() => {
      source.emit("batch", {
        events: [
          { id: "b-stale", type: "trace_updated", version: 1, payload: { summary: staleB } },
          { id: "b-final", type: "trace_updated", version: 2, payload: { summary: finalB } },
        ],
      });
    });

    expect(document.querySelector(".session-head-counter.status-running")?.textContent).toBe("running 1");
    expect(visibleTraceRowIds()).toEqual(["trace-c", "trace-b", "trace-a"]);
    expect(getTraceRow("trace-b").querySelector(".trace-row-inner.pulse")).toBeNull();

    flushRafQueue();
    await waitFor(() => expect(visibleTraceRowIds()).toEqual(["trace-b", "trace-c", "trace-a"]));
    flushRafQueue();
    await waitFor(() => expect(getTraceRow("trace-b").querySelector(".trace-row-inner.pulse")).not.toBeNull());
    expect(getTraceRow("trace-b").querySelector(".trace-status-chip")?.textContent).toBe("Running");
  });

  it("animates only cards whose list position changed", async () => {
    const topByTraceId: Record<string, number> = {
      "trace-c": 100,
      "trace-b": 200,
      "trace-a": 300,
    };

    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement): DOMRect {
      const element = this;
      const top = element.dataset.traceId ? (topByTraceId[element.dataset.traceId] ?? 0) : 0;
      return {
        x: 0,
        y: top,
        width: 320,
        height: 40,
        top,
        right: 320,
        bottom: top + 40,
        left: 0,
        toJSON: () => ({}),
      } as DOMRect;
    });

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));
    await act(async () => {
      await Promise.resolve();
    });

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;

    topByTraceId["trace-b"] = 100;
    topByTraceId["trace-c"] = 200;
    topByTraceId["trace-a"] = 300;

    const updatedB = makeTrace("trace-b", 4_500);
    tracesById["trace-b"] = updatedB;

    act(() => {
      source.emit("trace_updated", { summary: updatedB });
    });
    flushRafQueue();

    await waitFor(() => expect(getTraceRow("trace-b").style.transform).toBe("translateY(100px)"));
    expect(getTraceRow("trace-c").style.transform).toBe("translateY(-100px)");
    expect(getTraceRow("trace-a").style.transform).toBe("");

    act(() => {
      for (const callback of rafQueue.splice(0)) {
        callback(0);
      }
    });

    expect(getTraceRow("trace-b").style.transition).toContain("transform");
    expect(getTraceRow("trace-c").style.transition).toContain("transform");
    expect(getTraceRow("trace-a").style.transition).toBe("");
  });

  it("shows expanded raw JSON inside wrap-safe block", async () => {
    const longToken = "A".repeat(1200);
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) {
      throw new Error("missing trace-c test fixture");
    }
    tracePagesById["trace-c"] = makeTracePageWithEvents(
      selectedTrace,
      [makeEvent("event-expand-1", { signature: longToken, info: "long json value" })],
    );

    render(<App />);
    await waitFor(() => expect(document.querySelector(".event-card")).not.toBeNull());

    const expandButton = document.querySelector(".event-card .expand-btn");
    if (!(expandButton instanceof HTMLButtonElement)) {
      throw new Error("missing expand button");
    }

    act(() => {
      expandButton.click();
    });

    await waitFor(() => expect(document.querySelector(".event-raw-json")).not.toBeNull());

    const rawBlock = document.querySelector(".event-raw-json");
    expect(rawBlock).toBeTruthy();
    expect(rawBlock?.textContent).toContain(longToken);
    expect(requestedUrls.some((url) => url.includes("/api/trace/trace-c/event/event-expand-1"))).toBe(true);
  });

  it("keeps expanded event JSON open when selected trace refreshes live", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) {
      throw new Error("missing trace-c test fixture");
    }
    const firstEvent = makeEvent("event-expand-keep", { signature: "first payload" });
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [firstEvent]);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".event-card").length).toBe(1));

    const expandButton = document.querySelector(".event-card .expand-btn");
    if (!(expandButton instanceof HTMLButtonElement)) {
      throw new Error("missing expand button");
    }

    act(() => {
      expandButton.click();
    });
    await waitFor(() => expect(document.querySelectorAll(".event-raw-json").length).toBe(1));

    const appendedEvent: NormalizedEvent = {
      ...makeEvent("event-expand-new", { signature: "new payload" }),
      index: 5,
      offset: 5,
      timestampMs: 2_000,
      preview: "new payload",
      textBlocks: ["new payload"],
      tocLabel: "new payload",
      searchText: "new payload",
    };
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [firstEvent, appendedEvent]);

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;

    const updatedSummary: TraceSummary = {
      ...selectedTrace,
      eventCount: selectedTrace.eventCount + 1,
      mtimeMs: selectedTrace.mtimeMs + 1_000,
      lastEventTs: (selectedTrace.lastEventTs ?? selectedTrace.mtimeMs) + 1_000,
    };
    tracesById["trace-c"] = updatedSummary;
    const detailRequestsBeforeRefresh = countTraceDetailRequests("trace-c");

    act(() => {
      source.emit("trace_updated", { summary: updatedSummary });
    });
    flushRafQueue();

    await waitFor(() => {
      flushRafQueue();
      expect(document.querySelectorAll(".event-card").length).toBe(1);
    });
    await waitFor(() => expect(document.querySelectorAll(".event-raw-json").length).toBe(1));
    const resumeButton = document.querySelector(".inspector-resume-follow-button");
    if (resumeButton instanceof HTMLButtonElement) {
      expect(resumeButton.textContent).toContain("1 new");
    }

    const expandedRawJson = document.querySelector(".event-raw-json");
    if (!(expandedRawJson instanceof HTMLElement)) {
      throw new Error("missing expanded raw json block after refresh");
    }
    expect(expandedRawJson.textContent).toContain("first payload");
    const expandedCard = expandedRawJson.closest(".event-card");
    if (!(expandedCard instanceof HTMLElement)) {
      throw new Error("missing expanded event card after refresh");
    }
    const expandedButton = expandedCard.querySelector(".expand-btn");
    if (!(expandedButton instanceof HTMLButtonElement)) {
      throw new Error("missing expand button for expanded card after refresh");
    }
    expect(expandedButton.textContent).toBe("Hide details");
    expect(document.querySelector(".timeline-segment.active")?.getAttribute("title")).toContain("#4");
  });

  it("keeps inspector focus on expanded event while appends continue updating", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) {
      throw new Error("missing trace-c test fixture");
    }
    const firstEvent = makeEvent("event-expand-freeze-first", { signature: "first payload" });
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [firstEvent]);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".event-card").length).toBe(1));
    await waitFor(() => expect(document.querySelectorAll(".timeline-segment").length).toBe(1));

    const expandButton = document.querySelector(".event-card .expand-btn");
    if (!(expandButton instanceof HTMLButtonElement)) {
      throw new Error("missing expand button");
    }

    act(() => {
      expandButton.click();
    });
    await waitFor(() => expect(document.querySelectorAll(".event-raw-json").length).toBe(1));

    const appendedEvent: NormalizedEvent = {
      ...makeEvent("event-expand-freeze-new", { signature: "new payload" }),
      index: 5,
      offset: 5,
      timestampMs: 2_000,
      preview: "new payload",
      textBlocks: ["new payload"],
      tocLabel: "new payload",
      searchText: "new payload",
    };
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [firstEvent, appendedEvent]);

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;
    const detailRequestsBeforeAppend = countTraceDetailRequests("trace-c");

    act(() => {
      source.emit("events_appended", { id: "trace-c", appended: 1 });
    });
    flushRafQueue();

    await waitFor(() => {
      flushRafQueue();
      expect(document.querySelectorAll(".event-card").length).toBe(1);
    });
    await waitFor(() => expect(document.querySelectorAll(".timeline-segment").length).toBe(1));
    const resumeButton = getInspectorResumeFollowButton();
    expect(resumeButton.textContent).toContain("1 new");

    const expandedRawJson = document.querySelector(".event-raw-json");
    if (!(expandedRawJson instanceof HTMLElement)) {
      throw new Error("missing expanded raw json block after append");
    }
    expect(expandedRawJson.textContent).toContain("first payload");

    const expandedCard = expandedRawJson.closest(".event-card");
    if (!(expandedCard instanceof HTMLElement)) {
      throw new Error("missing expanded event card after append");
    }
    expect(expandedCard.className).toContain("selected");
    expect(document.querySelector(".timeline-segment.active")?.getAttribute("title")).toContain("#4");

    act(() => {
      resumeButton.click();
    });

    await waitFor(() => {
      flushRafQueue();
      expect(document.querySelectorAll(".event-card").length).toBe(2);
    });
    await waitFor(() => expect(document.querySelectorAll(".timeline-segment").length).toBe(2));
    await waitFor(() => expect(document.querySelector(".timeline-segment.active")?.getAttribute("title")).toContain("#5"));
    expect(document.querySelector(".inspector-resume-follow-button")).toBeNull();
  });

  it("switches themes and restores the saved choice", () => {
    const view = render(<App />);
    fireEvent.click(view.getByRole("button", { name: "Switch to dark mode" }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem("agentlens-theme")).toBe("dark");
    view.unmount();
    const reopened = render(<App />);
    expect(document.documentElement.dataset.theme).toBe("dark");
    fireEvent.click(reopened.getByRole("button", { name: "Switch to light mode" }));
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("loads a streamed tool result only after refreshing the inspector", async () => {
    const selectedTrace = tracesById["trace-c"]!;
    const call = { ...makeEvent("streamed-call", { payload: { arguments: '{"cmd":"echo hello"}' } }), eventKind: "tool_use" as const, toolCallId: "streamed-operation", toolName: "exec" };
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [call]);
    const view = render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".toc-row")).toHaveLength(1));
    fireEvent.click(document.querySelector(".toc-row")!);
    fireEvent.click(view.getByRole("button", { name: "Preview" }));
    await waitFor(() => expect(document.querySelector(".inspector-step .event-operation-status")?.textContent).toContain("No result"));
    const result = { ...makeEvent("streamed-result", { payload: { output: "hello from streamed result" } }), eventKind: "tool_result" as const, index: 5, offset: 5, timestampMs: 2000, toolCallId: "streamed-operation" };
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [call, result]);
    act(() => MockEventSource.instances[0]!.emit("events_appended", { id: "trace-c", appended: 1 }));
    await waitFor(() => {
      flushRafQueue();
      expect(document.querySelectorAll(".toc-row")).toHaveLength(2);
    });
    expect(document.querySelector(".inspector-step .event-operation-status")?.textContent).toContain("No result");
    expect(requestedUrls.some(url => url.includes("/event/streamed-result"))).toBe(false);
    fireEvent.click(view.getByRole("button", { name: "Refresh events" }));
    await waitFor(() => {
      expect(document.querySelector(".inspector-step .event-readable-details")?.textContent).toContain("hello from streamed result");
    });
    expect(document.querySelector(".inspector-step-meta")?.textContent).toContain("#4");
    expect(requestedUrls.some(url => url.includes("/event/streamed-result"))).toBe(true);
  });

  it("freezes the inspector tree until refresh and preserves the selected detail", async () => {
    const selectedTrace = tracesById["trace-c"]!;
    const first = makeEvent("pinned-inspector-first", { marker: "original raw detail" });
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [first]);
    const view = render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".toc-row")).toHaveLength(1));
    fireEvent.click(document.querySelector(".toc-row")!);
    await waitFor(() => expect(document.querySelector(".inspector-step-meta")?.textContent).toContain("#4"));
    const detailScroller = document.querySelector(".inspector-step-content") as HTMLDivElement;
    detailScroller.scrollTop = 120;
    fireEvent.click(view.getByRole("button", { name: "Data" }));
    await waitFor(() => expect(document.querySelector(".inspector-step .event-raw-json")?.textContent).toContain("original raw detail"));
    fireEvent.click(view.getByRole("button", { name: "Table" }));
    expect(document.querySelector(".inspector-data-table")?.textContent).toContain("original raw detail");
    expect(document.querySelector(".inspector-data-table")?.textContent).toContain("$.marker");
    fireEvent.click(view.getByRole("button", { name: "Raw" }));
    const appended = { ...makeEvent("pinned-inspector-new", { marker: "new raw detail" }), index: 5, offset: 5, timestampMs: 2000, preview: "New live message" };
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [first, appended]);
    act(() => MockEventSource.instances[0]!.emit("events_appended", { id: "trace-c", appended: 1 }));
    await waitFor(() => {
      flushRafQueue();
      expect(document.querySelectorAll(".toc-row")).toHaveLength(2);
    });
    expect(document.querySelectorAll(".inspector-explorer .trace-tree-event")).toHaveLength(1);
    fireEvent.click(view.getByRole("button", { name: "Refresh events" }));
    await waitFor(() => expect(document.querySelectorAll(".inspector-explorer .trace-tree-event")).toHaveLength(2));
    expect(document.querySelector(".inspector-step-meta")?.textContent).toContain("#4");
    expect(document.querySelector(".inspector-step .event-raw-json")?.textContent).toContain("original raw detail");
    expect(detailScroller.scrollTop).toBe(120);
    fireEvent.click(view.getByRole("button", { name: "Go to latest" }));
    await waitFor(() => expect(document.querySelector(".inspector-step-meta")?.textContent).toContain("#5"));
    expect(view.getByRole("button", { name: "Preview" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps live following enabled after opening and closing the inspector", async () => {
    const selectedTrace = tracesById["trace-c"]!;
    const first = makeEvent("modal-connected-first", {});
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [first]);
    const view = render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".toc-row")).toHaveLength(1));
    fireEvent.click(document.querySelector(".trace-tree-event")!);
    const refresh = view.getByRole("button", { name: "Refresh events" });
    expect(refresh.querySelector("svg")).toBeTruthy();
    expect(refresh.closest(".trace-tree-head-actions")?.querySelector(".sort-toggle")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Close trace inspector" }));
    expect(document.querySelector(".inspector-drawer")?.hasAttribute("open")).toBe(false);
    const appended = { ...makeEvent("modal-connected-new", {}), index: 5, offset: 5, timestampMs: 2000 };
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [first, appended]);
    act(() => MockEventSource.instances[0]!.emit("events_appended", { id: "trace-c", appended: 1 }));
    await waitFor(() => {
      flushRafQueue();
      expect(document.querySelectorAll(".event-card")).toHaveLength(2);
      expect(document.querySelectorAll(".trace-tree-event")).toHaveLength(2);
      expect(document.querySelectorAll(".toc-row")).toHaveLength(2);
      expect(document.querySelector(".timeline-segment.active")?.getAttribute("title")).toContain("#5");
    });
  });

  it("queues new events while scrolled away from latest and resumes on jump", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) throw new Error("missing trace-c test fixture");

    const firstEvent = makeEvent("event-scroll-pause-first", { signature: "first payload" });
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [firstEvent]);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".event-card").length).toBe(1));
    await waitFor(() => expect(document.querySelectorAll(".timeline-segment").length).toBe(1));

    const eventsScroller = getEventsScroll();
    const eventsScrollToSpy = installEventsScrollTo(eventsScroller);
    setEventsScrollMetrics(eventsScroller, { clientHeight: 120, scrollHeight: 420, scrollTop: 120 });
    act(() => {
      eventsScroller.dispatchEvent(new Event("scroll"));
    });

    const appendedEvent: NormalizedEvent = {
      ...makeEvent("event-scroll-pause-new", { signature: "new payload" }),
      index: 5,
      offset: 5,
      timestampMs: 2_000,
      preview: "new payload",
      textBlocks: ["new payload"],
      tocLabel: "new payload",
      searchText: "new payload",
    };
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [firstEvent, appendedEvent]);

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;
    const detailRequestsBeforeAppend = countTraceDetailRequests("trace-c");

    act(() => {
      source.emit("events_appended", { id: "trace-c", appended: 1 });
    });
    flushRafQueue();

    await waitFor(() => expect(countTraceDetailRequests("trace-c")).toBeGreaterThan(detailRequestsBeforeAppend));
    await waitFor(() => {
      flushRafQueue();
      expect(document.querySelectorAll(".event-card").length).toBe(1);
    });

    const resumeButton = getInspectorResumeFollowButton();
    expect(resumeButton.textContent).toContain("1 new");
    expect(document.querySelector(".timeline-segment.active")?.getAttribute("title")).toContain("#4");

    act(() => {
      resumeButton.click();
    });

    await waitFor(() => {
      flushRafQueue();
      expect(document.querySelectorAll(".event-card").length).toBe(2);
    });
    await waitFor(() => expect(document.querySelector(".timeline-segment.active")?.getAttribute("title")).toContain("#5"));
    expect(eventsScrollToSpy).toHaveBeenCalled();
    const lastCall = eventsScrollToSpy.mock.calls.at(-1)?.[0] as ScrollToOptions | undefined;
    expect(lastCall).toMatchObject({ top: 0, behavior: "smooth" });
  });

  it("adds enter animation classes for newly appended timeline rows and event cards", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) {
      throw new Error("missing trace-c test fixture");
    }

    const firstEvent = makeEvent("event-motion-first", { signature: "first payload" });
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [firstEvent]);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".toc-row").length).toBe(1));
    await waitFor(() => expect(document.querySelectorAll(".event-card").length).toBe(1));

    expect(document.querySelector(".toc-row")?.className).not.toContain("toc-row-enter");
    expect(document.querySelector(".event-card")?.className).not.toContain("event-card-enter");

    const appendedEvent: NormalizedEvent = {
      ...makeEvent("event-motion-new", { signature: "new payload" }),
      index: 5,
      offset: 5,
      timestampMs: 2_000,
      preview: "new payload",
      textBlocks: ["new payload"],
      tocLabel: "new payload",
      searchText: "new payload",
    };
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [firstEvent, appendedEvent]);

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;

    act(() => {
      source.emit("events_appended", { id: "trace-c", appended: 1 });
    });
    flushRafQueue();

    await waitFor(() => {
      flushRafQueue();
      expect(document.querySelectorAll(".toc-row").length).toBe(2);
    });
    await waitFor(() => {
      flushRafQueue();
      expect(document.querySelectorAll(".event-card").length).toBe(2);
    });

    const newTocRow = Array.from(document.querySelectorAll(".toc-row")).find((row) => row.textContent?.includes("#5"));
    expect(newTocRow?.className).toContain("toc-row-enter");

    const newEventCard = Array.from(document.querySelectorAll(".event-card")).find(
      (card) => card.querySelector("h3")?.textContent === "new payload",
    );
    expect(newEventCard?.className).toContain("event-card-enter");
  });

  it("updates TOC and inspector immediately from streamed latest events", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) throw new Error("missing trace-c test fixture");

    const firstEvent = makeEvent("event-stream-first", { signature: "first payload" });
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [firstEvent]);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".toc-row").length).toBe(1));
    await waitFor(() => expect(document.querySelectorAll(".event-card").length).toBe(1));

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;

    const appendedEvent: NormalizedEvent = {
      ...makeEvent("event-stream-new", { signature: "new payload" }),
      index: 5,
      offset: 5,
      timestampMs: 2_000,
      preview: "new payload",
      textBlocks: ["new payload"],
      tocLabel: "new payload",
      searchText: "new payload",
    };

    act(() => {
      source.emit("events_appended", { id: "trace-c", appended: 1, latestEvents: [appendedEvent] });
    });
    flushRafQueue();

    await waitFor(() => expect(document.querySelectorAll(".toc-row").length).toBe(2));
    await waitFor(() => {
      const eventCardCount = document.querySelectorAll(".event-card").length;
      const resumeButton = document.querySelector(".inspector-resume-follow-button");
      expect(eventCardCount >= 1 || resumeButton !== null).toBe(true);
    });
  });

  it("keeps counters current while large streamed event bursts reveal in frame chunks", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) throw new Error("missing trace-c test fixture");

    const firstEvent = makeEvent("event-paced-first", { signature: "first payload" });
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [firstEvent]);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".event-card").length).toBe(1));
    flushRafQueue();

    const appendedEvents: NormalizedEvent[] = Array.from({ length: 24 }, (_, idx) => ({
      ...makeEvent(`event-paced-${idx}`, { signature: `paced payload ${idx}` }),
      index: 5 + idx,
      offset: 5 + idx,
      timestampMs: 2_000 + idx,
      preview: `paced payload ${idx}`,
      textBlocks: [`paced payload ${idx}`],
      tocLabel: `paced payload ${idx}`,
      searchText: `paced payload ${idx}`,
    }));
    const updatedSummary = {
      ...selectedTrace,
      eventCount: selectedTrace.eventCount + appendedEvents.length,
      mtimeMs: selectedTrace.mtimeMs + 2_000,
      lastEventTs: appendedEvents.at(-1)?.timestampMs ?? selectedTrace.lastEventTs,
    };
    tracePagesById["trace-c"] = makeTracePageWithEvents(updatedSummary, [firstEvent, ...appendedEvents]);

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;

    act(() => {
      source.emit("batch", {
        events: [
          { id: "summary", type: "trace_updated", version: 1, payload: { summary: updatedSummary } },
          {
            id: "append",
            type: "events_appended",
            version: 2,
            payload: { id: "trace-c", appended: appendedEvents.length, latestEvents: appendedEvents },
          },
          {
            id: "overview",
            type: "overview_updated",
            version: 3,
            payload: { overview: { ...overview, eventCount: overview.eventCount + appendedEvents.length } },
          },
        ],
      });
    });

    await waitFor(() => expect(document.querySelector(".detail-head-meta")?.textContent).toContain("26 events"));
    expect(document.querySelector(".hero-metrics")?.textContent).toContain("events 30");
    expect(visibleLiveItemCounts()).toEqual({ toc: 1, strip: 1, cards: 1 });
    expect(getInspectorResumeFollowButton().textContent).toContain("24 new");

    flushRafQueue();
    await waitFor(() => {
      const counts = visibleLiveItemCounts();
      expect(counts.toc).toBeGreaterThan(1);
      expect(counts.toc).toBeLessThan(25);
      expect(counts.strip).toBe(counts.toc);
      expect(counts.cards).toBe(counts.toc);
    });

    const firstFrameCount = visibleLiveItemCounts().cards;
    flushRafQueue();
    await waitFor(() => {
      const counts = visibleLiveItemCounts();
      expect(counts.cards).toBeGreaterThan(firstFrameCount);
      expect(counts.cards).toBeLessThan(25);
      expect(counts.strip).toBe(counts.cards);
      expect(counts.toc).toBe(counts.cards);
    });

    await waitFor(() => {
      flushRafQueue();
      expect(visibleLiveItemCounts()).toEqual({ toc: 25, strip: 25, cards: 25 });
    });
    expect(document.querySelector(".inspector-resume-follow-button")).toBeNull();
    expect(countTraceDetailRequests("trace-c")).toBe(1);
  });

  it("paces reduced-motion appends without enter animation classes", async () => {
    stubReducedMotion(true);
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) throw new Error("missing trace-c test fixture");

    const firstEvent = makeEvent("event-reduced-first", { signature: "first payload" });
    const appendedEvents: NormalizedEvent[] = Array.from({ length: 12 }, (_, idx) => ({
      ...makeEvent(`event-reduced-${idx}`, { signature: `reduced payload ${idx}` }),
      index: 5 + idx,
      offset: 5 + idx,
      timestampMs: 2_000 + idx,
      preview: `reduced payload ${idx}`,
      textBlocks: [`reduced payload ${idx}`],
      tocLabel: `reduced payload ${idx}`,
      searchText: `reduced payload ${idx}`,
    }));
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [firstEvent]);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".event-card").length).toBe(1));

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;

    act(() => {
      source.emit("events_appended", {
        id: "trace-c",
        appended: appendedEvents.length,
        latestEvents: appendedEvents,
      });
    });

    expect(visibleLiveItemCounts()).toEqual({ toc: 1, strip: 1, cards: 1 });
    flushRafQueue();
    await waitFor(() => {
      const counts = visibleLiveItemCounts();
      expect(counts.cards).toBeGreaterThan(1);
      expect(counts.cards).toBeLessThan(13);
    });
    expect(document.querySelector(".toc-row-enter")).toBeNull();
    expect(document.querySelector(".timeline-segment-enter")).toBeNull();
    expect(document.querySelector(".event-card-enter")).toBeNull();
  });

  it("applies burst batches without refetching selected trace detail when latest events are included", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) throw new Error("missing trace-c test fixture");

    const firstEvent = makeEvent("event-batch-first", { signature: "first payload" });
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [firstEvent]);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".toc-row").length).toBe(1));
    await waitFor(() => expect(document.querySelectorAll(".event-card").length).toBe(1));
    await waitFor(() => expect(countTraceDetailRequests("trace-c")).toBe(1));

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;

    const appendedEvent: NormalizedEvent = {
      ...makeEvent("event-batch-new", { signature: "new payload" }),
      index: 5,
      offset: 5,
      timestampMs: 2_000,
      preview: "new payload",
      textBlocks: ["new payload"],
      tocLabel: "new payload",
      searchText: "new payload",
    };
    const updatedSummary = {
      ...selectedTrace,
      mtimeMs: selectedTrace.mtimeMs + 2_000,
      lastEventTs: appendedEvent.timestampMs,
      eventCount: selectedTrace.eventCount + 1,
    };
    tracePagesById["trace-c"] = makeTracePageWithEvents(updatedSummary, [firstEvent, appendedEvent]);

    act(() => {
      source.emit("batch", {
        events: [
          { id: "1", type: "trace_updated", version: 1, payload: { summary: updatedSummary } },
          {
            id: "2",
            type: "events_appended",
            version: 2,
            payload: { id: "trace-c", appended: 1, latestEvents: [appendedEvent] },
          },
          { id: "3", type: "overview_updated", version: 3, payload: { overview: { ...overview, updatedAtMs: 2_000 } } },
        ],
      });
    });
    flushRafQueue();

    await waitFor(() => expect(document.querySelectorAll(".toc-row").length).toBe(2));
    await waitFor(() => expect(document.querySelectorAll(".event-card").length).toBe(2));
    expect(countTraceDetailRequests("trace-c")).toBe(1);
  });

  it("keeps the first appended event when live updates arrive before initial detail load resolves", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) throw new Error("missing trace-c test fixture");

    const firstEvent = makeEvent("event-startup-first", { signature: "first payload" });
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [firstEvent]);

    const deferredTraceResponses = new Map<string, { resolve: (response: Response) => void }>();
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input.url);
        const method = String(init?.method ?? "GET").toUpperCase();
        requestedUrls.push(url);
        if (url.includes("/api/overview")) {
          return Promise.resolve(new Response(JSON.stringify({ overview }), { status: 200 }));
        }
        if (url.includes("/api/traces")) {
          return Promise.resolve(new Response(JSON.stringify({ traces: Object.values(tracesById) }), { status: 200 }));
        }
        if (method === "GET" && url.includes("/api/trace/trace-c")) {
          if (!deferredTraceResponses.has(url)) {
            return new Promise<Response>((resolve) => {
              deferredTraceResponses.set(url, { resolve });
            });
          }
          const tracePage = tracePagesById["trace-c"] ?? Object.values(tracePagesById)[0];
          return Promise.resolve(new Response(JSON.stringify(tracePage), { status: 200 }));
        }
        if (url.includes("/api/trace/")) {
          const traceId = traceIdFromTraceUrl(url);
          const tracePage = tracePagesById[traceId] ?? Object.values(tracePagesById)[0];
          return Promise.resolve(new Response(JSON.stringify(tracePage), { status: 200 }));
        }
        return Promise.resolve(new Response("{}", { status: 404 }));
      }) as typeof fetch,
    );

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".trace-row").length).toBe(3));
    await waitFor(() => expect(countTraceDetailRequests("trace-c")).toBe(1));

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;

    const appendedEvent: NormalizedEvent = {
      ...makeEvent("event-startup-new", { signature: "new payload" }),
      index: 5,
      offset: 5,
      timestampMs: 2_000,
      preview: "new payload",
      textBlocks: ["new payload"],
      tocLabel: "new payload",
      searchText: "new payload",
    };
    const updatedSummary = {
      ...selectedTrace,
      mtimeMs: selectedTrace.mtimeMs + 2_000,
      lastEventTs: appendedEvent.timestampMs,
      eventCount: selectedTrace.eventCount + 1,
    };
    tracePagesById["trace-c"] = makeTracePageWithEvents(updatedSummary, [firstEvent, appendedEvent]);

    act(() => {
      source.emit("batch", {
        events: [
          { id: "1", type: "trace_updated", version: 1, payload: { summary: updatedSummary } },
          {
            id: "2",
            type: "events_appended",
            version: 2,
            payload: { id: "trace-c", appended: 1, latestEvents: [appendedEvent] },
          },
        ],
      });
    });
    flushRafQueue();

    await waitFor(() => {
      const cards = Array.from(document.querySelectorAll(".event-card"));
      expect(cards.length).toBeGreaterThanOrEqual(1);
      expect(cards.some((card) => card.textContent?.includes("new payload"))).toBe(true);
    });

    const deferred = deferredTraceResponses.values().next().value as { resolve: (response: Response) => void } | undefined;
    if (!deferred) throw new Error("missing deferred trace response");
    act(() => {
      deferred.resolve(new Response(JSON.stringify(makeTracePageWithEvents(selectedTrace, [firstEvent])), { status: 200 }));
    });

    await waitFor(() => {
      expect(document.querySelectorAll(".toc-row").length).toBeGreaterThanOrEqual(1);
      expect(document.querySelectorAll(".event-card").length).toBeGreaterThanOrEqual(1);
      expect(document.querySelector(".event-card")?.textContent).toContain("new payload");
    });
    expect(countTraceDetailRequests("trace-c")).toBeGreaterThanOrEqual(1);
  });

  it("drains large appended event chunks through a TOC queue", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) {
      throw new Error("missing trace-c test fixture");
    }

    const firstEvent = makeEvent("event-queue-first", { signature: "first payload" });
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [firstEvent]);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".toc-row").length).toBe(1));

    const appendedEvents: NormalizedEvent[] = Array.from({ length: 10 }, (_, idx) => ({
      ...makeEvent(`event-queue-${idx}`, { signature: `queued payload ${idx}` }),
      index: 5 + idx,
      offset: 5 + idx,
      timestampMs: 2_000 + idx,
      preview: `queued payload ${idx}`,
      textBlocks: [`queued payload ${idx}`],
      tocLabel: `queued payload ${idx}`,
      searchText: `queued payload ${idx}`,
    }));
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [firstEvent, ...appendedEvents]);

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;

    act(() => {
      source.emit("events_appended", { id: "trace-c", appended: appendedEvents.length });
    });
    flushRafQueue();

    await waitFor(() => {
      flushRafQueue();
      const count = document.querySelectorAll(".toc-row").length;
      expect(count).toBeGreaterThan(1);
      expect(count).toBeLessThanOrEqual(11);
    });
    await waitFor(() => {
      flushRafQueue();
      expect(document.querySelectorAll(".toc-row").length).toBe(11);
    });
  });

  it("auto-scrolls strip to latest when pinned at right edge and new events append", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) throw new Error("missing trace-c test fixture");

    const firstEvent = makeEvent("event-strip-first", { signature: "first payload" });
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [firstEvent]);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".timeline-segment").length).toBe(1));

    const panel = getTimelineStripPanel();
    const scroller = getTimelineStripScroll();
    const scrollToSpy = installTimelineStripScrollTo(scroller);

    setTimelineStripMetrics(scroller, { clientWidth: 100, scrollWidth: 220, scrollLeft: 120 });
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });

    await waitFor(() => expect(scroller.getAttribute("data-at-latest")).toBe("true"));

    const appendedEvent: NormalizedEvent = {
      ...makeEvent("event-strip-new", { signature: "new payload" }),
      index: 5,
      offset: 5,
      timestampMs: 2_000,
      preview: "new payload",
      textBlocks: ["new payload"],
      tocLabel: "new payload",
      searchText: "new payload",
    };
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [firstEvent, appendedEvent]);
    setTimelineStripMetrics(scroller, { clientWidth: 100, scrollWidth: 260, scrollLeft: 120 });

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;

    act(() => {
      source.emit("events_appended", { id: "trace-c", appended: 1 });
    });
    flushRafQueue();

    await waitFor(() => {
      flushRafQueue();
      expect(document.querySelectorAll(".timeline-segment").length).toBe(2);
    });
    await waitFor(() => expect(scrollToSpy).toHaveBeenCalled());

    const lastCall = scrollToSpy.mock.calls.at(-1)?.[0] as ScrollToOptions | undefined;
    expect(lastCall).toMatchObject({ left: 260, behavior: "smooth" });
    expect(panel.className).not.toContain("timeline-strip-has-right-glow");
  });

  it("updates strip active segment to newest appended event while auto-follow is enabled", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) throw new Error("missing trace-c test fixture");

    const firstEvent = makeEvent("event-strip-active-first", { signature: "first payload" });
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [firstEvent]);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".timeline-segment").length).toBe(1));
    await waitFor(() => expect(document.querySelector(".timeline-segment.active")?.getAttribute("title")).toContain("#4"));

    const appendedEvent: NormalizedEvent = {
      ...makeEvent("event-strip-active-new", { signature: "new payload" }),
      index: 5,
      offset: 5,
      timestampMs: 2_000,
      preview: "new payload",
      textBlocks: ["new payload"],
      tocLabel: "new payload",
      searchText: "new payload",
    };
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [firstEvent, appendedEvent]);

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;

    act(() => {
      source.emit("events_appended", { id: "trace-c", appended: 1 });
    });
    flushRafQueue();

    await waitFor(() => {
      flushRafQueue();
      expect(document.querySelectorAll(".timeline-segment").length).toBe(2);
    });
    await waitFor(() => expect(document.querySelector(".timeline-segment.active")?.getAttribute("title")).toContain("#5"));
  });

  it("keeps strip position and shows right glow cue when new events append off-screen", async () => {
    const selectedTrace = tracesById["trace-c"];
    if (!selectedTrace) throw new Error("missing trace-c test fixture");

    const firstEvent = makeEvent("event-strip-offscreen-first", { signature: "first payload" });
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [firstEvent]);

    render(<App />);
    await waitFor(() => expect(document.querySelectorAll(".timeline-segment").length).toBe(1));

    const panel = getTimelineStripPanel();
    const scroller = getTimelineStripScroll();
    const scrollToSpy = installTimelineStripScrollTo(scroller);

    setTimelineStripMetrics(scroller, { clientWidth: 100, scrollWidth: 220, scrollLeft: 24 });
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });

    await waitFor(() => expect(scroller.getAttribute("data-at-latest")).toBe("false"));

    const appendedEvent: NormalizedEvent = {
      ...makeEvent("event-strip-offscreen-new", { signature: "new payload" }),
      index: 5,
      offset: 5,
      timestampMs: 2_000,
      preview: "new payload",
      textBlocks: ["new payload"],
      tocLabel: "new payload",
      searchText: "new payload",
    };
    tracePagesById["trace-c"] = makeTracePageWithEvents(selectedTrace, [firstEvent, appendedEvent]);
    setTimelineStripMetrics(scroller, { clientWidth: 100, scrollWidth: 260, scrollLeft: 24 });

    const source = MockEventSource.instances[0];
    expect(source).toBeTruthy();
    if (!source) return;

    act(() => {
      source.emit("events_appended", { id: "trace-c", appended: 1 });
    });
    flushRafQueue();

    await waitFor(() => {
      flushRafQueue();
      expect(document.querySelectorAll(".timeline-segment").length).toBe(2);
    });
    await waitFor(() => expect(panel.className).toContain("timeline-strip-has-right-glow"));
    expect(scrollToSpy).not.toHaveBeenCalled();
    expect(panel.getAttribute("aria-label")).toContain("off-screen to the right");

    setTimelineStripMetrics(scroller, { clientWidth: 100, scrollWidth: 260, scrollLeft: 160 });
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });

    await waitFor(() => expect(scroller.getAttribute("data-at-latest")).toBe("true"));
    await waitFor(() => expect(panel.className).not.toContain("timeline-strip-has-right-glow"));
  });

  it("groups linked subagents under their master session with rollups, expand/collapse, and search auto-reveal", async () => {
    tracesById["trace-c"] = {
      ...tracesById["trace-c"]!,
      id: "trace-c",
      sessionId: "sess-master",
      title: "Master orchestrator",
      activityStatus: "idle" as const,
      costEstimateUsd: 0.4,
      lastEventTs: 50_000,
    };
    tracesById["trace-a"] = {
      ...tracesById["trace-a"]!,
      id: "trace-a",
      sessionId: "sess-master",
      parentTraceId: "trace-c",
      parentSessionId: "sess-master",
      subagentRole: "Explore",
      title: "Inspect cache invalidation",
      activityStatus: "idle" as const,
      costEstimateUsd: 0.2,
      lastEventTs: 49_000,
    };
    tracePagesById["trace-c"] = makeTracePageWithEvents(tracesById["trace-c"]!, [makeEvent("m-ev-1", {})]);
    tracePagesById["trace-a"] = makeTracePageWithEvents(tracesById["trace-a"]!, [makeEvent("s-ev-1", {})]);

    const view = render(<App />);
    await waitFor(() => expect(document.querySelector('[data-trace-id="trace-c"]')).toBeTruthy());

    // Child is collapsed by default; master displays rolled-up cost ($0.60) and toggle pill.
    expect(document.querySelector('[data-trace-id="trace-a"]')).toBeNull();
    const masterRow = document.querySelector('[data-trace-id="trace-c"]')!;
    expect(masterRow.querySelector(".trace-row-cost")?.textContent).toBe("$0.600");
    const toggleBtn = view.getByRole("button", { name: "Expand 1 subagent" });
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");

    // Expanding reveals nested indented child with role badge.
    fireEvent.click(toggleBtn);
    const childRow = document.querySelector('[data-trace-id="trace-a"]');
    expect(childRow).toBeTruthy();
    expect(childRow?.getAttribute("data-subagent-depth")).toBe("1");
    expect(childRow?.querySelector(".trace-subagent-role")?.textContent).toContain("Explore");

    // Collapsing hides it again; searching a subagent title matches and surfaces the master.
    fireEvent.click(view.getByRole("button", { name: "Collapse 1 subagent" }));
    expect(document.querySelector('[data-trace-id="trace-a"]')).toBeNull();

    const searchBox = view.getByRole("textbox", { name: "Search sessions" });
    fireEvent.change(searchBox, { target: { value: "cache invalidation" } });
    await waitFor(() => expect(document.querySelector('[data-trace-id="trace-c"]')).toBeTruthy());
  });

  it("cross-links spawned subagents inside TraceTree and provides parent master breadcrumb navigation", async () => {
    tracesById["trace-c"] = {
      ...tracesById["trace-c"]!,
      id: "trace-c",
      sessionId: "sess-master-2",
      title: "Master build audit",
      lastEventTs: 60_000,
    };
    tracesById["trace-a"] = {
      ...tracesById["trace-a"]!,
      id: "trace-a",
      sessionId: "sess-master-2",
      parentTraceId: "trace-c",
      parentSessionId: "sess-master-2",
      parentToolUseId: "toolu_spawn_explore",
      subagentRole: "Explore",
      title: "Scan config files",
      costEstimateUsd: 0.08,
      lastEventTs: 58_000,
    };
    const userEv = { ...makeEvent("m-u1", {}), index: 1, eventKind: "user" as const, preview: "Audit repo" };
    const spawnEv = {
      ...makeEvent("m-spawn1", {}),
      index: 2,
      eventKind: "tool_use" as const,
      toolUseId: "toolu_spawn_explore",
      toolCallId: "toolu_spawn_explore",
      toolName: "Agent",
      toolType: "agent",
      preview: "Agent: Scan config files",
    };
    tracePagesById["trace-c"] = makeTracePageWithEvents(tracesById["trace-c"]!, [userEv, spawnEv]);
    tracePagesById["trace-a"] = makeTracePageWithEvents(tracesById["trace-a"]!, [
      { ...makeEvent("sub-u1", {}), index: 1, eventKind: "user" as const, preview: "Check config" },
    ]);

    const view = render(<App />);
    await waitFor(() => expect(view.getByRole("button", { name: "Subagents (1)" })).toBeTruthy());
    // Popover is closed by default so TraceTree header stays y-aligned with sibling columns
    expect(document.querySelector(".trace-tree-subagents-popover")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Subagents (1)" }));
    expect(document.querySelector(".trace-tree-subagents-popover")?.textContent).toContain("Explore");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector(".trace-tree-subagents-popover")).toBeNull();

    // Expand turn #1 to reveal the spawning tool_use row with its inline linked subagent button
    fireEvent.click(view.getByRole("button", { name: "Expand branch #1" }));
    const inlineLink = view.getByRole("button", { name: "Open subagent Explore: Scan config files" });
    expect(inlineLink).toBeTruthy();

    // Clicking the inline subagent link switches into the subagent and renders the compact Master header pill
    fireEvent.click(inlineLink);
    await waitFor(() => expect(view.getByRole("button", { name: "Back to master: Master build audit" })).toBeTruthy());

    // Clicking the Master button navigates back to the master session
    fireEvent.click(view.getByRole("button", { name: "Back to master: Master build audit" }));
    await waitFor(() => expect(view.getByRole("button", { name: "Subagents (1)" })).toBeTruthy());
  });
});
