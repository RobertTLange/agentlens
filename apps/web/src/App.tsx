import { useCallback, useEffect, useMemo, useRef, useState, type UIEvent } from "react";
import type {
  ActivityHeatmapMetric,
  AgentKind,
  EventKind,
  IndexStartupStatus,
  LiveBatchEnvelope,
  LiveDeltaEnvelope,
  NormalizedEvent,
  OverviewStats,
  TracePage,
  RagSummaryRecord,
  TraceSummary,
} from "@agentlens/contracts";
import {
  buildTimelineStripSegments,
  classForKind,
  domIdForEvent,
  eventCardClass,
  formatCompactNumber,
  formatPercent,
  formatUsd,
  kindClassSuffix,
  sortTimelineItems,
  type TimelineSortDirection,
} from "./view-model.js";
import { extractTocSnippet } from "./event-preview.js";
import { groupInspectorEvents, type InspectorEventGroup } from "./inspector-view-model.js";
import { TraceTree } from "./TraceTree.js";
import {
  buildSessionTree,
  collectAncestorIds,
  filterSessionTree,
  findRootMaster,
  limitRecentTraceForest,
  pickPreferredDefaultTraceId,
  type SessionTreeNode,
} from "./subagent-tree.js";
import { InspectorStep } from "./InspectorStep.js";
import { buildAgentLoopTree, traceTreeMeasurements, traceGroupUsage } from "./trace-tree-model.js";
import { InspectorEventContent } from "./InspectorEventContent.js";
import { SessionTraceRow } from "./SessionTraceRow.js";
import { ActivityView } from "./ActivityView.js";
import { SummariesView } from "./SummariesView.js";
import { AnalysisView } from "./AnalysisView.js";
import { useListReorderAnimation } from "./useListReorderAnimation.js";
import { useTraceRowReorderAnimation } from "./useTraceRowReorderAnimation.js";

const PRIMARY_VIEWS = [
  { id: "inspector", label: "Inspector", description: "Follow your agent sessions and inspect every step.", icon: "M4 4h16v16H4z M9 4v16 M9 9h11" },
  { id: "activity", label: "Activity", description: "See when your agents work and where usage adds up.", icon: "M3 12h4l3-8 4 16 3-8h4" },
  { id: "summaries", label: "Summaries", description: "Find the work, decisions, and outcomes across your sessions.", icon: "M6 3h12v18H6z M9 7h6 M9 11h6 M9 15h4" },
  { id: "analysis", label: "Analysis", description: "Understand skill usage, delegation, and your agent setup.", icon: "M4 20V10 M10 20V4 M16 20v-7 M22 20H2" },
] as const;

const API = "";
const AD_HOC_TRACE_ID_PREFIX = "adhoc:";
const EVENT_ENTER_ANIMATION_MS = 180;
const TRACE_ENTER_ANIMATION_MS = 620;
const TIMELINE_LATEST_EPSILON_PX = 12;
const EVENT_LIST_LATEST_EPSILON_PX = 12;
const HEADER_FLASH_VISIBLE_MS = 2_400;
const HEADER_FLASH_FADE_MS = 380;
const CLOCK_TICK_MS = 10_000;
const TIMELINE_EVENT_INITIAL_RENDER_LIMIT = 240;
const TIMELINE_EVENT_RENDER_STEP = 240;
const TIMELINE_EVENT_RENDER_PREFETCH_PX = 320;
const TRACE_DETAIL_EVENT_LIMIT = 1200;
const TRACE_DETAIL_PAYLOAD = "compact";
const TOOL_CALL_TYPES_PER_SUMMARY_ROW = 3;
const TOOL_CALL_SUMMARY_ROW_LIMIT = 2;
const RECENT_TRACE_LIMIT = 500;
const TRACE_PAGE_CACHE_ENTRY_LIMIT = RECENT_TRACE_LIMIT * 2;
const PRIMARY_RECENT_SESSION_COUNT = 20;
const OLDER_TRACE_PAGE_SIZE = 40;
const LIVE_EVENT_REVEAL_FRAME_BUDGET = 8;
const EVENT_KIND_OPTIONS: EventKind[] = ["system", "assistant", "user", "tool_use", "tool_result", "reasoning", "compaction", "meta"];
const EVENT_KIND_LABEL_BY_KIND: Record<EventKind, string> = {
  system: "system",
  assistant: "assistant",
  user: "user",
  tool_use: "tool use",
  tool_result: "tool result",
  reasoning: "reasoning",
  compaction: "compaction",
  meta: "meta",
};
const DEFAULT_VISIBLE_EVENT_KINDS: EventKind[] = EVENT_KIND_OPTIONS.filter((kind) => kind !== "meta");

interface OverviewResponse {
  overview: OverviewStats;
  startup: IndexStartupStatus;
}

interface TraceEventResponse {
  event: NormalizedEvent;
}

interface StopTraceResponse {
  ok?: boolean;
  error?: string;
  signal?: string | null;
}

interface OpenTraceResponse {
  ok?: boolean;
  error?: string;
  status?: string;
  message?: string;
  pid?: number | null;
  tty?: string;
  target?: {
    tmuxSession?: string;
    windowIndex?: number;
    paneIndex?: number;
  } | null;
}

interface InputTraceResponse {
  ok?: boolean;
  error?: string;
  status?: string;
  message?: string;
}

interface TracePageCacheEntry {
  page: TracePage;
  summaryStamp: string;
}

function fmtTime(ms: number | null): string {
  if (!ms) return "-";
  return new Date(ms).toLocaleString();
}

function fmtClockTime(ms: number | null): string {
  if (!ms) return "-";
  return new Date(ms).toLocaleTimeString();
}

function fmtTimeAgo(ms: number | null, nowMs: number): string {
  if (!ms) return "-";
  const deltaSeconds = Math.floor(Math.max(0, nowMs - ms) / 1000);
  if (deltaSeconds < 10) return "now";
  if (deltaSeconds < 60) return `${deltaSeconds}s ago`;
  if (deltaSeconds < 3_600) return `${Math.floor(deltaSeconds / 60)}m ago`;
  if (deltaSeconds < 86_400) return `${Math.floor(deltaSeconds / 3_600)}h ago`;
  return `${Math.floor(deltaSeconds / 86_400)}d ago`;
}

function buildAgentBadges(event: TracePage["events"][number]): string[] {
  const badges: string[] = [];
  const addBadge = (badge: string): void => {
    if (!badge) return;
    if (!badges.includes(badge)) badges.push(badge);
  };
  const raw = event.raw;
  const rawType = typeof raw.type === "string" ? raw.type : "";

  const directModel = typeof raw.model === "string" ? raw.model.trim() : "";
  if (directModel) addBadge(`model:${directModel}`);

  if (rawType === "turn_context") {
    const payload = raw.payload as Record<string, unknown> | undefined;
    const model = typeof payload?.model === "string" ? payload.model : "";
    const approval = typeof payload?.approval_policy === "string" ? payload.approval_policy : "";
    if (model) addBadge(`model:${model}`);
    if (approval) addBadge(`approval:${approval}`);
  }

  if (rawType === "progress") {
    const data = raw.data as Record<string, unknown> | undefined;
    const hookEvent = typeof data?.hookEvent === "string" ? data.hookEvent : "";
    if (hookEvent) addBadge(`hook:${hookEvent}`);
  }

  if (rawType === "system") {
    const subtype = typeof raw.subtype === "string" ? raw.subtype : "";
    if (subtype) addBadge(`system:${subtype}`);
  }

  return badges.slice(0, 3);
}

function lastActivityTimestampMs(trace: Pick<TraceSummary, "lastEventTs" | "mtimeMs">): number {
  return typeof trace.lastEventTs === "number" && Number.isFinite(trace.lastEventTs) && trace.lastEventTs > 0
    ? trace.lastEventTs
    : trace.mtimeMs;
}

function sortTraces(traces: TraceSummary[]): TraceSummary[] {
  return [...traces].sort(
    (a, b) =>
      lastActivityTimestampMs(b) - lastActivityTimestampMs(a) ||
      b.mtimeMs - a.mtimeMs ||
      a.path.localeCompare(b.path),
  );
}

function limitRecentTraces(traces: TraceSummary[]): TraceSummary[] {
  return sortTraces(limitRecentTraceForest(traces, RECENT_TRACE_LIMIT));
}

function summaryNumberStamp(value: number | null | undefined, digits = 6): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(digits) : "na";
}

function buildTraceSummaryStamp(
  summary: Pick<
    TraceSummary,
    | "eventCount"
    | "mtimeMs"
    | "lastEventTs"
    | "costEstimateUsd"
    | "contextWindowPct"
    | "tokenTotals"
    | "modelTokenSharesTop"
    | "modelTokenSharesEstimated"
  >,
): string {
  const tokenTotals = summary.tokenTotals;
  const tokenStamp = tokenTotals
    ? [
        tokenTotals.inputTokens,
        tokenTotals.cachedReadTokens,
        tokenTotals.cachedCreateTokens,
        tokenTotals.outputTokens,
        tokenTotals.reasoningOutputTokens,
        tokenTotals.totalTokens,
      ]
        .map((value) => summaryNumberStamp(value, 0))
        .join(",")
    : "na";
  const modelStamp =
    (summary.modelTokenSharesTop ?? [])
      .map((row) => `${row.model}:${summaryNumberStamp(row.tokens, 0)}:${summaryNumberStamp(row.percent)}`)
      .join("|") || "na";
  return [
    summary.eventCount,
    summary.mtimeMs,
    summary.lastEventTs ?? 0,
    summaryNumberStamp(summary.costEstimateUsd),
    summaryNumberStamp(summary.contextWindowPct),
    tokenStamp,
    modelStamp,
    summary.modelTokenSharesEstimated ? "estimated" : "exact",
  ].join(":");
}

function buildTracePageCacheKey(traceId: string, includeMeta: boolean): string {
  return `${includeMeta ? "meta" : "default"}:${traceId}`;
}

function upsertTracePageCache(cache: Map<string, TracePageCacheEntry>, key: string, entry: TracePageCacheEntry): void {
  if (cache.has(key)) {
    cache.delete(key);
  }
  cache.set(key, entry);
  while (cache.size > TRACE_PAGE_CACHE_ENTRY_LIMIT) {
    const oldestKey = cache.keys().next().value;
    if (!oldestKey) break;
    cache.delete(oldestKey);
  }
}

function removeTracePageCacheEntries(cache: Map<string, TracePageCacheEntry>, traceId: string): void {
  cache.delete(buildTracePageCacheKey(traceId, false));
  cache.delete(buildTracePageCacheKey(traceId, true));
}

function appendLatestEventsToTracePage(page: TracePage, latestEvents: TracePage["events"]): TracePage {
  if (latestEvents.length === 0) return page;
  const existingById = new Map(page.events.map((event) => [event.eventId, event] as const));
  let changed = false;
  for (const event of latestEvents) {
    if (existingById.has(event.eventId)) continue;
    existingById.set(event.eventId, event);
    changed = true;
  }
  if (!changed) return page;
  const events = Array.from(existingById.values()).sort((a, b) => a.index - b.index);
  let lastEventTs = page.summary.lastEventTs;
  for (const event of latestEvents) {
    if (event.timestampMs !== null && (lastEventTs === null || event.timestampMs > lastEventTs)) {
      lastEventTs = event.timestampMs;
    }
  }
  return {
    ...page,
    summary: {
      ...page.summary,
      eventCount: Math.max(page.summary.eventCount, events.length),
      lastEventTs,
    },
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
  };
}

function buildOptimisticTracePage(
  summary: TraceSummary,
  latestEvents: TracePage["events"],
  includeMeta: boolean,
): TracePage {
  const visibleEvents = includeMeta ? latestEvents : latestEvents.filter((event) => event.eventKind !== "meta");
  const events = [...visibleEvents].sort((a, b) => a.index - b.index);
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
    liveCursor: String(Math.max(summary.eventCount, events.length)),
  };
}

function isLiveDeltaEnvelope(value: unknown): value is LiveDeltaEnvelope {
  if (!value || typeof value !== "object") return false;
  const type = (value as { type?: unknown }).type;
  return type === "trace_added" ||
    type === "trace_updated" ||
    type === "trace_removed" ||
    type === "events_appended" ||
    type === "overview_updated";
}

function readLiveDeltaBatch(value: unknown): LiveDeltaEnvelope[] {
  if (!value || typeof value !== "object") return [];
  const events = (value as LiveBatchEnvelope["payload"]).events;
  if (!Array.isArray(events)) return [];
  return events.filter(isLiveDeltaEnvelope);
}

function mergeLatestTraceEvents(
  existingEvents: TracePage["events"],
  latestEvents: TracePage["events"],
): TracePage["events"] {
  if (latestEvents.length === 0) return existingEvents;
  const byId = new Map(existingEvents.map((event) => [event.eventId, event] as const));
  for (const event of latestEvents) {
    byId.set(event.eventId, event);
  }
  return sortTimelineItems(Array.from(byId.values()), "first-latest");
}

function isTraceSummaryNewer(current: TraceSummary, detail: TraceSummary): boolean {
  return current.eventCount > detail.eventCount ||
    (current.lastEventTs ?? 0) > (detail.lastEventTs ?? 0) ||
    current.mtimeMs > detail.mtimeMs;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...init });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return (await response.json()) as T;
}

function clearAnimationTimers(timerById: Map<string, number>): void {
  for (const timeoutId of timerById.values()) {
    window.clearTimeout(timeoutId);
  }
  timerById.clear();
}

function reducedMotionPreferred(): boolean {
  return typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function readTimelineStripViewport(scroller: HTMLElement): { hasOverflow: boolean; atLatest: boolean } {
  const hasOverflow = scroller.scrollWidth > scroller.clientWidth + 1;
  if (!hasOverflow) return { hasOverflow: false, atLatest: true };
  const atLatest = scroller.scrollLeft + scroller.clientWidth >= scroller.scrollWidth - TIMELINE_LATEST_EPSILON_PX;
  return { hasOverflow: true, atLatest };
}

function readEventListViewport(
  scroller: HTMLElement,
  timelineSortDirection: TimelineSortDirection,
): { hasOverflow: boolean; atLatest: boolean } {
  const hasOverflow = scroller.scrollHeight > scroller.clientHeight + 1;
  if (!hasOverflow) return { hasOverflow: false, atLatest: true };
  if (timelineSortDirection === "latest-first") {
    return { hasOverflow: true, atLatest: scroller.scrollTop <= EVENT_LIST_LATEST_EPSILON_PX };
  }
  const distanceToBottom = scroller.scrollHeight - (scroller.scrollTop + scroller.clientHeight);
  return { hasOverflow: true, atLatest: distanceToBottom <= EVENT_LIST_LATEST_EPSILON_PX };
}

function createDefaultVisibleEventKinds(): Set<EventKind> {
  return new Set(DEFAULT_VISIBLE_EVENT_KINDS);
}

function adHocEncodedPathFromLocationPathname(pathname: string): string {
  const match = pathname.match(/^\/trace-file\/([^/?#]+)/);
  if (!match || !match[1]) return "";
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return "";
  }
}

function isAdHocTraceSelection(selectedId: string): boolean {
  return selectedId.startsWith(AD_HOC_TRACE_ID_PREFIX);
}

function decodeBase64Url(input: string): string {
  if (!input.trim()) throw new Error("empty base64url input");
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLength = (4 - (normalized.length % 4)) % 4;
  const padded = `${normalized}${"=".repeat(padLength)}`;
  const decodedBinary = window.atob(padded);
  const bytes = Uint8Array.from(decodedBinary, (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function useStableStringArray(values: string[]): string[] {
  const ref = useRef<string[]>(values);
  const prev = ref.current;
  if (prev.length !== values.length || prev.some((value, index) => value !== values[index])) {
    ref.current = values;
  }
  return ref.current;
}

export function App(): JSX.Element {
  const [overview, setOverview] = useState<OverviewStats | null>(null);
  const [startup, setStartup] = useState<IndexStartupStatus | null>(null);
  const [traces, setTraces] = useState<TraceSummary[]>([]);
  const [sessionRenderTraces, setSessionRenderTraces] = useState<TraceSummary[]>([]);
  const [activeAdHocEncodedPath, setActiveAdHocEncodedPath] = useState(() =>
    typeof window === "undefined" ? "" : adHocEncodedPathFromLocationPathname(window.location.pathname),
  );
  // A /trace-file/ link is selected from the first render: the stream and the trace
  // list both select the newest trace when nothing is selected, whichever answers first.
  const [selectedId, setSelectedId] = useState(() =>
    activeAdHocEncodedPath ? `${AD_HOC_TRACE_ID_PREFIX}${activeAdHocEncodedPath}` : "",
  );
  const [page, setPage] = useState<TracePage | null>(null);
  const [status, setStatus] = useState("Loading...");
  const [deepLinkWarning, setDeepLinkWarning] = useState("");
  const [flashStatus, setFlashStatus] = useState("");
  const [isFlashStatusFading, setIsFlashStatusFading] = useState(false);
  const [lastLiveUpdateMs, setLastLiveUpdateMs] = useState<number | null>(null);
  const [activeView, setActiveView] = useState<"inspector" | "activity" | "summaries" | "analysis">("inspector");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(true);
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    try {
      const saved = localStorage.getItem("agentlens-theme");
      if (saved === "light" || saved === "dark") return saved;
    } catch { /* Storage can be unavailable in private browser contexts. */ }
    return typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem("agentlens-theme", theme); } catch { /* Keep the toggle usable without storage. */ }
  }, [theme]);
  const [summariesSelectedTraceId, setSummariesSelectedTraceId] = useState("");
  const [inspectorSummaryTraceId, setInspectorSummaryTraceId] = useState("");
  const [selectedHeatmapMetric, setSelectedHeatmapMetric] = useState<ActivityHeatmapMetric | null>(null);
  const [selectedHeatmapColor, setSelectedHeatmapColor] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [sessionStatusFilter, setSessionStatusFilter] = useState<"all" | "running" | "waiting_input" | "errors">("all");
  const [sessionAgentFilter, setSessionAgentFilter] = useState<AgentKind | "">("");
  const [showOlderTraces, setShowOlderTraces] = useState(false);
  const [olderTraceRenderLimit, setOlderTraceRenderLimit] = useState(OLDER_TRACE_PAGE_SIZE);
  const [visibleEventKinds, setVisibleEventKinds] = useState<Set<EventKind>>(() => createDefaultVisibleEventKinds());
  const [isEventTypeFilterMenuOpen, setIsEventTypeFilterMenuOpen] = useState(false);
  const [tocQuery, setTocQuery] = useState("");
  const [selectedEventId, setSelectedEventId] = useState("");
  const [inspectorStep, setInspectorStep] = useState<InspectorEventGroup | null>(null);
  const [detailsModalOpen, setDetailsModalOpen] = useState(false);
  const [inspectorPage, setInspectorPage] = useState<TracePage | null>(null);
  const [inspectorRefreshing, setInspectorRefreshing] = useState(false);
  const [inspectorRefreshError, setInspectorRefreshError] = useState("");
  const inspectorRefreshRequestRef = useRef(0);
  const [expandedEventIds, setExpandedEventIds] = useState<Set<string>>(new Set());
  const [expandedEventById, setExpandedEventById] = useState<Record<string, NormalizedEvent>>({});
  const [loadingExpandedEventIds, setLoadingExpandedEventIds] = useState<Set<string>>(new Set());
  const [expandedEventErrorById, setExpandedEventErrorById] = useState<Record<string, string>>({});
  const [expandedPathTraceIds, setExpandedPathTraceIds] = useState<Set<string>>(new Set());
  const [subagentExpansionById, setSubagentExpansionById] = useState<Map<string, "expanded" | "collapsed">>(new Map());
  const [autoFollow, setAutoFollow] = useState(true);
  const [timelineSortDirection, setTimelineSortDirection] = useState<TimelineSortDirection>("latest-first");
  const [timelineEventRenderLimit, setTimelineEventRenderLimit] = useState(TIMELINE_EVENT_INITIAL_RENDER_LIMIT);
  const [liveTick, setLiveTick] = useState(0);
  const [clockNowMs, setClockNowMs] = useState(() => Date.now());
  const [enteringTraceIds, setEnteringTraceIds] = useState<Set<string>>(new Set());
  const [enteringEventIds, setEnteringEventIds] = useState<Set<string>>(new Set());
  const [visibleEventIds, setVisibleEventIds] = useState<Set<string>>(new Set());
  const [pulseSeqByTraceId, setPulseSeqByTraceId] = useState<Record<string, number>>({});
  const [openingTraceIds, setOpeningTraceIds] = useState<Set<string>>(new Set());
  const [openErrorByTraceId, setOpenErrorByTraceId] = useState<Record<string, string>>({});
  const [stoppingTraceIds, setStoppingTraceIds] = useState<Set<string>>(new Set());
  const [stopErrorByTraceId, setStopErrorByTraceId] = useState<Record<string, string>>({});
  const [sendingInputTraceIds, setSendingInputTraceIds] = useState<Set<string>>(new Set());
  const [traceInputByTraceId, setTraceInputByTraceId] = useState<Record<string, string>>({});
  const [inputErrorByTraceId, setInputErrorByTraceId] = useState<Record<string, string>>({});
  const [timelineStripHasOverflow, setTimelineStripHasOverflow] = useState(false);
  const [timelineStripPinnedToLatest, setTimelineStripPinnedToLatest] = useState(true);
  const [timelineOffscreenAppendCount, setTimelineOffscreenAppendCount] = useState(0);
  const [eventsPinnedToLatest, setEventsPinnedToLatest] = useState(true);
  const [inspectorPendingAppendCount, setInspectorPendingAppendCount] = useState(0);
  const selectedIdRef = useRef("");
  const tracesRef = useRef<TraceSummary[]>([]);
  const sessionRenderTracesRef = useRef<TraceSummary[]>([]);
  const pageRef = useRef<TracePage | null>(null);
  const pendingLatestEventsByTraceIdRef = useRef<Map<string, TracePage["events"]>>(new Map());
  const eventTypeFilterRef = useRef<HTMLDivElement | null>(null);
  const timelineStripRef = useRef<HTMLDivElement | null>(null);
  const eventsScrollRef = useRef<HTMLDivElement | null>(null);
  const inspectorDialogRef = useRef<HTMLDialogElement | null>(null);
  const timelinePinnedToLatestRef = useRef(true);
  const eventsPinnedToLatestRef = useRef(true);
  const timelineHasOverflowRef = useRef(false);
  const timelinePinnedStateRef = useRef(true);
  const previousTimelineTraceIdRef = useRef("");
  const previousTimelineFilterKeyRef = useRef("");
  const previousTimelineEventCountRef = useRef(0);
  const previousTraceFilterRef = useRef("");
  const traceEnterAnimationInitializedRef = useRef(false);
  const previousVisibleTraceIdsRef = useRef<Set<string>>(new Set());
  const previousSelectedTraceIdRef = useRef("");
  const previousAnimatedTraceIdRef = useRef("");
  const previousAnimatedEventFilterKeyRef = useRef("");
  const previousPageEventIdsRef = useRef<Set<string>>(new Set());
  const queuedEventIdsRef = useRef<string[]>([]);
  const queuedEventIdSetRef = useRef<Set<string>>(new Set());
  const queuedEventFlushRafRef = useRef<number | null>(null);
  const pendingSessionRenderTracesRef = useRef<TraceSummary[] | null>(null);
  const pendingSessionPulseTraceIdsRef = useRef<Set<string>>(new Set());
  const sessionRenderRafRef = useRef<number | null>(null);
  const enterAnimationTimerByTraceIdRef = useRef<Map<string, number>>(new Map());
  const enterAnimationTimerByEventIdRef = useRef<Map<string, number>>(new Map());
  const flashStatusFadeTimerRef = useRef<number | null>(null);
  const flashStatusClearTimerRef = useRef<number | null>(null);
  const manualStopAtByTraceIdRef = useRef<Record<string, number>>({});
  const tracePageCacheRef = useRef<Map<string, TracePageCacheEntry>>(new Map());
  const traceLoadRequestSeqRef = useRef(0);
  const previousTraceLoadInputsRef = useRef<{ selectedId: string; includeMeta: boolean; liveTick: number }>({
    selectedId: "",
    includeMeta: false,
    liveTick: 0,
  });

  const applyManualStopOverride = useCallback((trace: TraceSummary): TraceSummary => {
    const manualStopAtMs = manualStopAtByTraceIdRef.current[trace.id];
    if (!manualStopAtMs) return trace;
    const latestActivityMs = lastActivityTimestampMs(trace);
    if (latestActivityMs > manualStopAtMs) {
      delete manualStopAtByTraceIdRef.current[trace.id];
      return trace;
    }
    if (trace.activityStatus === "idle" && trace.activityReason === "manually_stopped") {
      return trace;
    }
    return {
      ...trace,
      activityStatus: "idle",
      activityReason: "manually_stopped",
    };
  }, []);

  const fullSessionForest = useMemo(() => buildSessionTree(traces), [traces]);
  const renderSessionForest = useMemo(() => buildSessionTree(sessionRenderTraces), [sessionRenderTraces]);
  const sessionErrorCount = useMemo(
    () => fullSessionForest.roots.reduce((count, root) => count + (root.rollup.errorCount > 0 ? 1 : 0), 0),
    [fullSessionForest.roots],
  );
  const availableSessionAgents = useMemo(() => {
    const counts = new Map<AgentKind, number>();
    for (const root of fullSessionForest.roots) {
      counts.set(root.trace.agent, (counts.get(root.trace.agent) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .map(([agent, count]) => ({ agent, count }));
  }, [fullSessionForest.roots]);
  const matchesSessionNode = useCallback(
    (trace: TraceSummary): boolean => {
      if (sessionStatusFilter === "running" && trace.activityStatus !== "running") return false;
      if (sessionStatusFilter === "waiting_input" && trace.activityStatus !== "waiting_input") return false;
      if (sessionStatusFilter === "errors" && trace.errorCount <= 0) return false;
      if (sessionAgentFilter && trace.agent !== sessionAgentFilter) return false;
      const q = query.trim().toLowerCase();
      if (!q) return true;
      const search = `${trace.title ?? ""}\n${trace.subagentRole ?? ""}\n${trace.latestUserPrompt ?? ""}\n${trace.lastAction ?? ""}\n${trace.projectName ?? ""}\n${trace.cwd ?? ""}\n${trace.path}\n${trace.agent}\n${trace.sessionId}\n${trace.id}`.toLowerCase();
      return search.includes(q);
    },
    [query, sessionAgentFilter, sessionStatusFilter],
  );
  const hasActiveSessionFilter = Boolean(query.trim() || sessionStatusFilter !== "all" || sessionAgentFilter);
  const filterChildrenMode = sessionStatusFilter !== "all" ? "when_status_filtered" : "never";
  const selectedAncestorIds = useMemo(
    () => new Set(selectedId ? collectAncestorIds(fullSessionForest.byId, selectedId) : []),
    [fullSessionForest.byId, selectedId],
  );
  const filteredFullTree = useMemo(
    () => filterSessionTree(fullSessionForest.roots, matchesSessionNode, { pruneUnmatchedChildren: filterChildrenMode }),
    [filterChildrenMode, fullSessionForest.roots, matchesSessionNode],
  );
  const filteredRenderTree = useMemo(
    () => filterSessionTree(renderSessionForest.roots, matchesSessionNode, { pruneUnmatchedChildren: filterChildrenMode }),
    [filterChildrenMode, renderSessionForest.roots, matchesSessionNode],
  );
  const filteredTraces = useMemo(
    () => filteredFullTree.roots.map((node) => node.trace),
    [filteredFullTree.roots],
  );
  const primaryRootNodes = useMemo(
    () => filteredRenderTree.roots.slice(0, PRIMARY_RECENT_SESSION_COUNT),
    [filteredRenderTree.roots],
  );
  const olderRootNodes = useMemo(
    () => filteredRenderTree.roots.slice(PRIMARY_RECENT_SESSION_COUNT),
    [filteredRenderTree.roots],
  );
  const visibleOlderRootNodes = useMemo(
    () => olderRootNodes.slice(0, olderTraceRenderLimit),
    [olderTraceRenderLimit, olderRootNodes],
  );
  const isSubagentGroupExpanded = useCallback(
    (node: SessionTreeNode): boolean => {
      if (node.children.length === 0) return false;
      if (selectedAncestorIds.has(node.trace.id)) return true;
      if (hasActiveSessionFilter && filteredRenderTree.autoExpandedIds.has(node.trace.id)) return true;
      const explicit = subagentExpansionById.get(node.trace.id);
      if (explicit !== undefined) return explicit === "expanded";
      if (node.rollup.runningSubagents > 0) return true;
      return false;
    },
    [filteredRenderTree.autoExpandedIds, hasActiveSessionFilter, selectedAncestorIds, subagentExpansionById],
  );
  const flattenVisibleNodes = useCallback(
    (roots: SessionTreeNode[]): SessionTreeNode[] => {
      const out: SessionTreeNode[] = [];
      const walk = (node: SessionTreeNode): void => {
        out.push(node);
        if (node.children.length > 0 && isSubagentGroupExpanded(node)) {
          for (const child of node.children) walk(child);
        }
      };
      for (const root of roots) walk(root);
      return out;
    },
    [isSubagentGroupExpanded],
  );
  const visiblePrimaryNodes = useMemo(
    () => flattenVisibleNodes(primaryRootNodes),
    [flattenVisibleNodes, primaryRootNodes],
  );
  const visibleOlderNodes = useMemo(
    () => flattenVisibleNodes(visibleOlderRootNodes),
    [flattenVisibleNodes, visibleOlderRootNodes],
  );
  const renderedTraces = useMemo(
    () => (showOlderTraces ? visiblePrimaryNodes.concat(visibleOlderNodes) : visiblePrimaryNodes).map((node) => node.trace),
    [showOlderTraces, visibleOlderNodes, visiblePrimaryNodes],
  );
  const olderTraces = olderRootNodes;
  const visibleOlderTraces = visibleOlderRootNodes;
  const includeMeta = visibleEventKinds.has("meta");
  const visibleEventKindKey = useMemo(
    () => EVENT_KIND_OPTIONS.filter((kind) => visibleEventKinds.has(kind)).join(","),
    [visibleEventKinds],
  );
  const isVisibleTraceEvent = useCallback(
    (event: NormalizedEvent): boolean =>
      visibleEventKinds.has(event.eventKind) || (event.eventKind === "meta" && Boolean(event.modelUsage)),
    [visibleEventKinds],
  );
  const filteredPageEvents = useMemo(() => {
    if (!page) return [];
    return page.events.filter(isVisibleTraceEvent);
  }, [page, isVisibleTraceEvent]);
  const filteredPageEventIdSet = useMemo(() => new Set(filteredPageEvents.map((event) => event.eventId)), [filteredPageEvents]);
  const visibleEventKindCount = visibleEventKinds.size;
  const eventTypeFilterLabel =
    visibleEventKindCount === EVENT_KIND_OPTIONS.length
      ? "event types all"
      : `event types ${visibleEventKindCount}/${EVENT_KIND_OPTIONS.length}`;

  const visibleTimelineEvents = useMemo(() => {
    if (filteredPageEvents.length === 0 || visibleEventIds.size === 0) return [];
    return filteredPageEvents.filter((event) => visibleEventIds.has(event.eventId));
  }, [filteredPageEvents, visibleEventIds]);

  const pageEventById = useMemo(() => {
    const map = new Map<string, NormalizedEvent>();
    for (const event of page?.events ?? []) {
      map.set(event.eventId, event);
    }
    return map;
  }, [page?.events]);

  const tocRows = useMemo(() => {
    const rows = sortTimelineItems(
      (page?.toc ?? []).filter((row) => filteredPageEventIdSet.has(row.eventId) && visibleEventIds.has(row.eventId)),
      timelineSortDirection,
    );
    const q = tocQuery.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((row) => {
      const event = pageEventById.get(row.eventId);
      const snippet = extractTocSnippet(row, event);
      const search = `${row.index}\n${row.eventKind}\n${row.toolType}\n${row.label}\n${snippet}`.toLowerCase();
      return search.includes(q);
    });
  }, [filteredPageEventIdSet, page, pageEventById, tocQuery, timelineSortDirection, visibleEventIds]);

  const timelineEvents = useMemo(
    () => sortTimelineItems(visibleTimelineEvents, timelineSortDirection),
    [visibleTimelineEvents, timelineSortDirection],
  );
  const renderedTimelineEvents = useMemo(() => {
    const limit = Math.max(1, timelineEventRenderLimit);
    if (timelineEvents.length <= limit) return timelineEvents;
    return timelineEvents.slice(0, limit);
  }, [timelineEventRenderLimit, timelineEvents]);
  const inspectorGroups = useMemo(() => groupInspectorEvents(renderedTimelineEvents), [renderedTimelineEvents]);
  const inspectorVisibleEvents = useMemo(
    () => (inspectorPage?.events ?? []).filter(isVisibleTraceEvent),
    [inspectorPage?.events, isVisibleTraceEvent],
  );
  const inspectorEventGroups = useMemo(
    () => groupInspectorEvents(inspectorPage?.events ?? []),
    [inspectorPage?.events],
  );
  const inspectorTree = useMemo(() => buildAgentLoopTree(inspectorVisibleEvents), [inspectorVisibleEvents]);
  const inspectorMeasurements = useMemo(() => traceTreeMeasurements(inspectorTree), [inspectorTree]);
  const inspectorGroupMeasurement = useMemo(() => {
    for (const root of inspectorTree) {
      const pending = [root];
      while (pending.length) {
        const node = pending.pop()!;
        if (node.event.eventId === inspectorStep?.event.eventId) {
          if (node === root) {
            const start = inspectorPage?.summary.firstEventTs;
            const end = inspectorPage?.summary.lastEventTs;
            return { scope: "session" as const, usage: traceGroupUsage(root), measurement: {
              durationSeconds: start != null && end != null && end >= start ? (end - start) / 1000 : null,
              tokens: inspectorPage?.summary.tokenTotals?.totalTokens ?? null,
            } };
          }
          return { scope: "group" as const, usage: traceGroupUsage(root), measurement: inspectorMeasurements.get(root.event.eventId) };
        }
        pending.push(...node.children);
      }
    }
    return undefined;
  }, [inspectorTree, inspectorMeasurements, inspectorStep?.event.eventId, inspectorPage?.summary]);
  const renderedTocRows = useMemo(() => {
    const limit = Math.max(1, timelineEventRenderLimit);
    if (tocRows.length <= limit) return tocRows;
    return tocRows.slice(0, limit);
  }, [timelineEventRenderLimit, tocRows]);
  const timelineMeasurements = useMemo(() => traceTreeMeasurements(buildAgentLoopTree(page?.events ?? [])), [page?.events]);
  const timelineStripEvents = useMemo(() => buildTimelineStripSegments(visibleTimelineEvents), [visibleTimelineEvents]);
  const rawTocRowIds = useMemo(() => renderedTocRows.map((row) => row.eventId), [renderedTocRows]);
  const rawRenderedTraceIds = useMemo(() => renderedTraces.map((trace) => trace.id), [renderedTraces]);
  const tocRowIds = useStableStringArray(rawTocRowIds);
  const renderedTraceIds = useStableStringArray(rawRenderedTraceIds);
  const hiddenOlderTraceCount = Math.max(0, olderTraces.length - visibleOlderTraces.length);
  const timelineStripShowsRightGlow =
    timelineStripHasOverflow && timelineOffscreenAppendCount > 0 && !timelineStripPinnedToLatest;
  const selectedTraceSummary = useMemo(() => {
    if (!selectedId) return null;
    return traces.find((trace) => trace.id === selectedId) ?? null;
  }, [selectedId, traces]);
  const selectedParentTrace = useMemo(
    () => (selectedId ? fullSessionForest.parentById.get(selectedId) ?? null : null),
    [fullSessionForest.parentById, selectedId],
  );
  const selectedRootMasterTrace = useMemo(
    () => (selectedId ? findRootMaster(fullSessionForest.byId, selectedId) : null),
    [fullSessionForest.byId, selectedId],
  );
  const selectedDirectSubagents = useMemo(
    () => (selectedId ? (fullSessionForest.childrenByParentId.get(selectedId) ?? []).map((node) => node.trace) : []),
    [fullSessionForest.childrenByParentId, selectedId],
  );
  const selectedAdHocPath = useMemo(() => {
    if (!isAdHocTraceSelection(selectedId)) return "";
    const encodedPath = selectedId.slice(AD_HOC_TRACE_ID_PREFIX.length);
    if (!encodedPath) return "";
    try {
      return decodeBase64Url(encodedPath);
    } catch {
      return "";
    }
  }, [selectedId]);
  const selectedTraceSummaryStamp = selectedTraceSummary ? buildTraceSummaryStamp(selectedTraceSummary) : "";
  const selectedTracePulseSeq = selectedTraceSummary ? (pulseSeqByTraceId[selectedTraceSummary.id] ?? 0) : 0;
  const selectedTraceLabel = selectedTraceSummary
    ? selectedTraceSummary.title
      ? selectedTraceSummary.projectName
        ? `${selectedTraceSummary.projectName} · ${selectedTraceSummary.title}`
        : selectedTraceSummary.title
      : selectedTraceSummary.projectName
        ? `${selectedTraceSummary.projectName} · ${selectedTraceSummary.sessionId || selectedTraceSummary.id}`
        : selectedTraceSummary.sessionId || selectedTraceSummary.id
    : selectedAdHocPath || "";
  const selectedTraceEventCount = selectedTraceSummary?.eventCount ?? 0;
  const selectedTraceUpdatedMs = selectedTraceSummary ? lastActivityTimestampMs(selectedTraceSummary) : null;
  const selectedTraceCompactionSummary = selectedTraceSummary
    ? ` · compact ${selectedTraceSummary.compactionCount}${selectedTraceSummary.lastCompactionTs ? ` (${fmtTimeAgo(selectedTraceSummary.lastCompactionTs, clockNowMs)})` : ""}`
    : "";
  const selectedTraceMeta = selectedTraceSummary
    ? `${selectedTraceSummary.agent} · ${selectedTraceEventCount} ${selectedTraceEventCount === 1 ? "event" : "events"} · updated ${fmtTimeAgo(selectedTraceUpdatedMs, clockNowMs)}${selectedTraceCompactionSummary}`
    : selectedAdHocPath
      ? `ad-hoc file · ${selectedAdHocPath}`
    : "Pick a session to inspect.";
  const hasInspectorSummary = !!selectedTraceSummary && inspectorSummaryTraceId === selectedTraceSummary.id;
  const sessionStatusCounts = useMemo(() => {
    const counts = {
      running: 0,
      waiting_input: 0,
      idle: 0,
    };
    for (const root of filteredFullTree.roots) {
      const activityStatus = root.rollup.totalSubagents > 0 ? root.rollup.effectiveStatus : root.trace.activityStatus;
      if (activityStatus === "running") counts.running += 1;
      else if (activityStatus === "waiting_input") counts.waiting_input += 1;
      else counts.idle += 1;
    }
    return counts;
  }, [filteredFullTree.roots]);
  const toolCallTypeCounts = useMemo(() => {
    if (filteredPageEvents.length === 0) return [];
    const countedCallKeys = new Set<string>();
    const counts = new Map<string, number>();
    for (const event of filteredPageEvents) {
      const normalizedToolType = event.toolType.trim();
      if (!normalizedToolType) continue;
      const normalizedToolCallId = event.toolCallId.trim();
      const callKey = normalizedToolCallId ? `${normalizedToolType}:${normalizedToolCallId}` : event.eventId;
      if (countedCallKeys.has(callKey)) continue;
      countedCallKeys.add(callKey);
      counts.set(normalizedToolType, (counts.get(normalizedToolType) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([toolType, count]) => ({ toolType, count }));
  }, [filteredPageEvents]);
  const toolCallTypeCountsPreview = toolCallTypeCounts.slice(0, TOOL_CALL_TYPES_PER_SUMMARY_ROW * TOOL_CALL_SUMMARY_ROW_LIMIT);
  const hiddenToolCallTypeCount = Math.max(0, toolCallTypeCounts.length - toolCallTypeCountsPreview.length);
  const toolCallCountTotal = toolCallTypeCounts.reduce((sum, row) => sum + row.count, 0);
  const newestEventTsMs = useMemo(() => {
    let newest = 0;
    for (const trace of traces) {
      const traceNewest = trace.lastEventTs ?? 0;
      if (traceNewest > newest) newest = traceNewest;
    }
    return newest > 0 ? newest : null;
  }, [traces]);
  const baseHeaderStatus = useMemo(() => {
    if (!status.startsWith("Live:") || !lastLiveUpdateMs) return status;
    if (!newestEventTsMs) return `${status} · updated ${fmtClockTime(lastLiveUpdateMs)}`;
    return `${status} · updated ${fmtClockTime(lastLiveUpdateMs)} · newest event ${fmtClockTime(newestEventTsMs)}`;
  }, [lastLiveUpdateMs, newestEventTsMs, status]);
  const headerStatus = flashStatus || baseHeaderStatus;
  const heroStatusClassName = `hero-status mono${flashStatus ? " flash-active" : ""}${isFlashStatusFading ? " flash-fading" : ""}`;
  const startupSummary = useMemo(() => {
    if (!startup?.isPartial) return "";
    return `warming ${startup.hydratedTraceCount}/${startup.discoveredTraceCount}`;
  }, [startup]);
  const toolCallTypeCountRows = useMemo(() => {
    const rows: Array<Array<{ toolType: string; count: number }>> = [];
    for (let index = 0; index < toolCallTypeCountsPreview.length; index += TOOL_CALL_TYPES_PER_SUMMARY_ROW) {
      rows.push(toolCallTypeCountsPreview.slice(index, index + TOOL_CALL_TYPES_PER_SUMMARY_ROW));
    }
    return rows;
  }, [toolCallTypeCountsPreview]);
  const traceAgentById = useMemo(
    () => Object.fromEntries(traces.map((trace) => [trace.id, trace.agent])),
    [traces],
  );
  const traceTokenTotalsById = useMemo(
    () => Object.fromEntries(traces.map((trace) => [trace.id, trace.tokenTotals])),
    [traces],
  );
  const traceParentById = useMemo<Record<string, string>>(() => {
    const map: Record<string, string> = {};
    for (const trace of traces) {
      const rootMaster = findRootMaster(fullSessionForest.byId, trace.id);
      if (rootMaster && rootMaster.id !== trace.id) {
        map[trace.id] = rootMaster.id;
      }
    }
    return map;
  }, [fullSessionForest.byId, traces]);
  const traceLabelById = useMemo<Record<string, string>>(() => {
    const map: Record<string, string> = {};
    for (const trace of traces) {
      const title = trace.title?.trim();
      const project = trace.projectName?.trim();
      map[trace.id] = title
        ? project
          ? `${project}: ${title}`
          : title
        : project
          ? `${project} · ${trace.sessionId || trace.id}`
          : trace.sessionId || trace.id;
    }
    return map;
  }, [traces]);
  const { bindTraceRowRef, removeTraceRow } = useTraceRowReorderAnimation(renderedTraceIds, selectedId);
  const { bindItemRef: bindTocRowRef } = useListReorderAnimation<HTMLButtonElement>(tocRowIds, { resetKey: selectedId });
  const composerInputRef = useRef<HTMLInputElement | null>(null);

  const growTimelineRenderWindow = useCallback((): void => {
    setTimelineEventRenderLimit((prev) => {
      if (prev >= timelineEvents.length) return prev;
      return Math.min(prev + TIMELINE_EVENT_RENDER_STEP, timelineEvents.length);
    });
  }, [timelineEvents.length]);

  const maybeGrowTimelineRenderWindow = useCallback(
    (target: HTMLDivElement): void => {
      if (timelineEventRenderLimit >= timelineEvents.length) return;
      const distanceToBottom = target.scrollHeight - (target.scrollTop + target.clientHeight);
      if (distanceToBottom <= TIMELINE_EVENT_RENDER_PREFETCH_PX) {
        growTimelineRenderWindow();
      }
    },
    [growTimelineRenderWindow, timelineEventRenderLimit, timelineEvents.length],
  );

  useEffect(() => {
    setTimelineEventRenderLimit(TIMELINE_EVENT_INITIAL_RENDER_LIMIT);
  }, [selectedId, timelineSortDirection, tocQuery]);

  const applyTimelineStripViewport = useCallback(
    (nextViewport: { hasOverflow: boolean; atLatest: boolean }, clearOffscreenWhenPinned = true): void => {
      if (timelineHasOverflowRef.current !== nextViewport.hasOverflow) {
        timelineHasOverflowRef.current = nextViewport.hasOverflow;
        setTimelineStripHasOverflow(nextViewport.hasOverflow);
      }
      timelinePinnedToLatestRef.current = nextViewport.atLatest;
      if (timelinePinnedStateRef.current !== nextViewport.atLatest) {
        timelinePinnedStateRef.current = nextViewport.atLatest;
        setTimelineStripPinnedToLatest(nextViewport.atLatest);
      }
      if (clearOffscreenWhenPinned && (nextViewport.atLatest || !nextViewport.hasOverflow)) {
        setTimelineOffscreenAppendCount((value) => (value === 0 ? value : 0));
      }
    },
    [],
  );

  const clearFlashStatusTimers = useCallback((): void => {
    if (flashStatusFadeTimerRef.current !== null) {
      window.clearTimeout(flashStatusFadeTimerRef.current);
      flashStatusFadeTimerRef.current = null;
    }
    if (flashStatusClearTimerRef.current !== null) {
      window.clearTimeout(flashStatusClearTimerRef.current);
      flashStatusClearTimerRef.current = null;
    }
  }, []);

  const flashHeaderStatus = useCallback(
    (message: string): void => {
      const normalized = message.trim();
      if (!normalized) return;
      clearFlashStatusTimers();
      setFlashStatus(normalized);
      setIsFlashStatusFading(false);
      flashStatusFadeTimerRef.current = window.setTimeout(() => {
        setIsFlashStatusFading(true);
      }, HEADER_FLASH_VISIBLE_MS);
      flashStatusClearTimerRef.current = window.setTimeout(() => {
        setFlashStatus("");
        setIsFlashStatusFading(false);
        flashStatusFadeTimerRef.current = null;
        flashStatusClearTimerRef.current = null;
      }, HEADER_FLASH_VISIBLE_MS + HEADER_FLASH_FADE_MS);
    },
    [clearFlashStatusTimers],
  );

  const clearEventAppendQueue = useCallback((): void => {
    if (queuedEventFlushRafRef.current !== null) {
      window.cancelAnimationFrame(queuedEventFlushRafRef.current);
      queuedEventFlushRafRef.current = null;
    }
    queuedEventIdsRef.current = [];
    queuedEventIdSetRef.current.clear();
    setInspectorPendingAppendCount((value) => (value === 0 ? value : 0));
  }, []);

  const scheduleEventEnterAnimationCleanup = useCallback((eventId: string): void => {
    const existingTimer = enterAnimationTimerByEventIdRef.current.get(eventId);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
      enterAnimationTimerByEventIdRef.current.delete(eventId);
    }
    const timeoutId = window.setTimeout(() => {
      setEnteringEventIds((prev) => {
        if (!prev.has(eventId)) return prev;
        const next = new Set(prev);
        next.delete(eventId);
        return next;
      });
      enterAnimationTimerByEventIdRef.current.delete(eventId);
    }, EVENT_ENTER_ANIMATION_MS);
    enterAnimationTimerByEventIdRef.current.set(eventId, timeoutId);
  }, []);

  const flushQueuedEvents = useCallback((): void => {
    if (queuedEventFlushRafRef.current !== null) {
      window.cancelAnimationFrame(queuedEventFlushRafRef.current);
      queuedEventFlushRafRef.current = null;
    }
    if (queuedEventIdsRef.current.length === 0) return;
    const queued = queuedEventIdsRef.current.splice(0, LIVE_EVENT_REVEAL_FRAME_BUDGET);
    for (const eventId of queued) {
      queuedEventIdSetRef.current.delete(eventId);
    }
    const remainingCount = queuedEventIdsRef.current.length;
    setInspectorPendingAppendCount((value) => (value === remainingCount ? value : remainingCount));
    setVisibleEventIds((prev) => {
      const next = new Set(prev);
      for (const eventId of queued) next.add(eventId);
      return next;
    });
    if (!reducedMotionPreferred()) {
      setEnteringEventIds((prev) => {
        const next = new Set(prev);
        for (const eventId of queued) next.add(eventId);
        return next;
      });
      for (const eventId of queued) {
        scheduleEventEnterAnimationCleanup(eventId);
      }
    }
    if (queuedEventIdsRef.current.length > 0) {
      queuedEventFlushRafRef.current = window.requestAnimationFrame(() => {
        queuedEventFlushRafRef.current = null;
        flushQueuedEvents();
      });
    }
  }, [scheduleEventEnterAnimationCleanup]);

  const enqueueEventsForAppendReveal = useCallback(
    (eventIds: string[]): void => {
      if (eventIds.length === 0) return;
      let queuedChanged = false;
      for (const eventId of eventIds) {
        if (queuedEventIdSetRef.current.has(eventId)) continue;
        queuedEventIdSetRef.current.add(eventId);
        queuedEventIdsRef.current.push(eventId);
        queuedChanged = true;
      }
      if (!queuedChanged) return;
      const queuedCount = queuedEventIdsRef.current.length;
      setInspectorPendingAppendCount((value) => (value === queuedCount ? value : queuedCount));
      if (queuedEventFlushRafRef.current !== null) return;
      queuedEventFlushRafRef.current = window.requestAnimationFrame(() => {
        queuedEventFlushRafRef.current = null;
        flushQueuedEvents();
      });
    },
    [flushQueuedEvents],
  );

  const queueEventsWithoutReveal = useCallback((eventIds: string[]): void => {
    if (eventIds.length === 0) return;
    let queuedChanged = false;
    for (const eventId of eventIds) {
      if (queuedEventIdSetRef.current.has(eventId)) continue;
      queuedEventIdSetRef.current.add(eventId);
      queuedEventIdsRef.current.push(eventId);
      queuedChanged = true;
    }
    if (!queuedChanged) return;
    const queuedCount = queuedEventIdsRef.current.length;
    setInspectorPendingAppendCount((value) => (value === queuedCount ? value : queuedCount));
  }, []);

  const applyEventListViewport = useCallback((nextViewport: { hasOverflow: boolean; atLatest: boolean }): void => {
    eventsPinnedToLatestRef.current = nextViewport.atLatest;
    setEventsPinnedToLatest((value) => (value === nextViewport.atLatest ? value : nextViewport.atLatest));
  }, []);

  const handleEventsScroll = useCallback(
    (target: HTMLDivElement): void => {
      maybeGrowTimelineRenderWindow(target);
      applyEventListViewport(readEventListViewport(target, timelineSortDirection));
    },
    [applyEventListViewport, maybeGrowTimelineRenderWindow, timelineSortDirection],
  );

  const scrollEventsToLatest = useCallback(
    (behavior: ScrollBehavior = "smooth"): void => {
      const scroller = eventsScrollRef.current;
      if (!scroller) return;
      const latestTop = timelineSortDirection === "latest-first" ? 0 : scroller.scrollHeight;
      if (typeof scroller.scrollTo === "function") {
        scroller.scrollTo({ top: latestTop, behavior });
      } else {
        scroller.scrollTop = latestTop;
      }
    },
    [timelineSortDirection],
  );

  const resumeInspectorFollow = useCallback((): void => {
    const latestQueuedEventId = queuedEventIdsRef.current[queuedEventIdsRef.current.length - 1];
    const latestVisibleEventId = timelineStripEvents[timelineStripEvents.length - 1]?.eventId ?? "";
    setAutoFollow(true);
    setExpandedEventIds(new Set<string>());
    if (latestQueuedEventId || latestVisibleEventId) {
      setSelectedEventId(latestQueuedEventId || latestVisibleEventId);
    }
    flushQueuedEvents();
    scrollEventsToLatest("smooth");
    eventsPinnedToLatestRef.current = true;
    setEventsPinnedToLatest((value) => (value ? value : true));
  }, [flushQueuedEvents, scrollEventsToLatest, timelineStripEvents]);

  const handleTimelineStripScroll = useCallback((): void => {
    const scroller = timelineStripRef.current;
    if (!scroller) return;
    applyTimelineStripViewport(readTimelineStripViewport(scroller));
  }, [applyTimelineStripViewport]);

  const toggleEventKindVisibility = useCallback((eventKind: EventKind): void => {
    setVisibleEventKinds((prev) => {
      const next = new Set(prev);
      if (next.has(eventKind)) next.delete(eventKind);
      else next.add(eventKind);
      return next;
    });
  }, []);

  const showAllEventKinds = useCallback((): void => {
    setVisibleEventKinds(new Set(EVENT_KIND_OPTIONS));
  }, []);

  const resetEventKindsToDefault = useCallback((): void => {
    setVisibleEventKinds(createDefaultVisibleEventKinds());
  }, []);

  const toggleOlderTraceVisibility = useCallback((): void => {
    setShowOlderTraces((prev) => !prev);
  }, []);

  const loadMoreOlderTraces = useCallback((): void => {
    setShowOlderTraces(true);
    setOlderTraceRenderLimit((prev) => Math.min(prev + OLDER_TRACE_PAGE_SIZE, olderTraces.length));
  }, [olderTraces.length]);

  useEffect(() => {
    tracesRef.current = traces;
  }, [traces]);

  useEffect(() => {
    sessionRenderTracesRef.current = sessionRenderTraces;
  }, [sessionRenderTraces]);

  useEffect(() => {
    pageRef.current = page;
  }, [page]);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    if (!isEventTypeFilterMenuOpen) return;

    const onMouseDown = (event: MouseEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (eventTypeFilterRef.current?.contains(target)) return;
      setIsEventTypeFilterMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      setIsEventTypeFilterMenuOpen(false);
    };

    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [isEventTypeFilterMenuOpen]);

  useEffect(() => {
    if (!query.trim()) return;
    setShowOlderTraces(true);
    setOlderTraceRenderLimit(Math.max(OLDER_TRACE_PAGE_SIZE, olderTraces.length));
  }, [olderTraces.length, query]);

  useEffect(() => {
    if (!selectedId) return;
    const selectedOlderIndex = olderTraces.findIndex(
      (node) => node.trace.id === selectedId || selectedAncestorIds.has(node.trace.id),
    );
    if (selectedOlderIndex < 0) return;
    if (!showOlderTraces) setShowOlderTraces(true);
    setOlderTraceRenderLimit((prev) => Math.max(prev, OLDER_TRACE_PAGE_SIZE, selectedOlderIndex + 1));
  }, [olderTraces, selectedAncestorIds, selectedId, showOlderTraces]);

  useEffect(() => {
    if (isAdHocTraceSelection(selectedId)) return;
    if (selectedId) return;
    const fallbackId = fullSessionForest.roots[0]?.trace.id ?? traces[0]?.id ?? "";
    if (fallbackId === selectedId) return;
    setSelectedId(fallbackId);
  }, [fullSessionForest.roots, selectedId, traces]);

  useEffect(
    () => () => {
      clearEventAppendQueue();
      if (sessionRenderRafRef.current !== null) {
        window.cancelAnimationFrame(sessionRenderRafRef.current);
        sessionRenderRafRef.current = null;
      }
      clearFlashStatusTimers();
      clearAnimationTimers(enterAnimationTimerByTraceIdRef.current);
      clearAnimationTimers(enterAnimationTimerByEventIdRef.current);
    },
    [clearEventAppendQueue, clearFlashStatusTimers],
  );

  useEffect(() => {
    const intervalId = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      setClockNowMs(Date.now());
    }, CLOCK_TICK_MS);
    return () => {
      window.clearInterval(intervalId);
    };
  }, []);

  useEffect(() => {
    const onResize = (): void => {
      const scroller = timelineStripRef.current;
      if (!scroller) return;
      applyTimelineStripViewport(readTimelineStripViewport(scroller));
    };

    onResize();
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
    };
  }, [applyTimelineStripViewport]);

  const scheduleSessionRender = useCallback((nextTraces: TraceSummary[], pulseTraceIds: Set<string> = new Set()): void => {
    pendingSessionRenderTracesRef.current = nextTraces;
    for (const traceId of pulseTraceIds) {
      if (traceId) pendingSessionPulseTraceIdsRef.current.add(traceId);
    }
    if (sessionRenderRafRef.current !== null) return;

    sessionRenderRafRef.current = window.requestAnimationFrame(() => {
      sessionRenderRafRef.current = null;
      const pendingTraces = pendingSessionRenderTracesRef.current;
      pendingSessionRenderTracesRef.current = null;
      if (pendingTraces) {
        sessionRenderTracesRef.current = pendingTraces;
        setSessionRenderTraces(pendingTraces);
      }

      const pulseTraceIdsToApply = Array.from(pendingSessionPulseTraceIdsRef.current);
      pendingSessionPulseTraceIdsRef.current.clear();
      if (pulseTraceIdsToApply.length === 0) return;
      setPulseSeqByTraceId((prev) => {
        const next = { ...prev };
        for (const traceId of pulseTraceIdsToApply) {
          next[traceId] = (next[traceId] ?? 0) + 1;
        }
        return next;
      });
    });
  }, []);

  useEffect(() => {
    const traceRenderKey = `${query.trim().toLowerCase()}|${showOlderTraces ? "open" : "closed"}|${olderTraceRenderLimit}`;
    const filterChanged = previousTraceFilterRef.current !== traceRenderKey;
    previousTraceFilterRef.current = traceRenderKey;

    const currentTraceIds = new Set(renderedTraceIds);
    if (filterChanged || !traceEnterAnimationInitializedRef.current) {
      traceEnterAnimationInitializedRef.current = true;
      previousVisibleTraceIdsRef.current = currentTraceIds;
      setEnteringTraceIds(new Set());
      clearAnimationTimers(enterAnimationTimerByTraceIdRef.current);
      return;
    }

    const appendedTraceIds = renderedTraceIds.filter((traceId) => !previousVisibleTraceIdsRef.current.has(traceId));
    previousVisibleTraceIdsRef.current = currentTraceIds;
    if (appendedTraceIds.length === 0) return;
    if (reducedMotionPreferred()) {
      setEnteringTraceIds(new Set());
      clearAnimationTimers(enterAnimationTimerByTraceIdRef.current);
      return;
    }

    setEnteringTraceIds((prev) => {
      const next = new Set(prev);
      for (const traceId of appendedTraceIds) next.add(traceId);
      return next;
    });

    appendedTraceIds.forEach((traceId, index) => {
      const existingTimer = enterAnimationTimerByTraceIdRef.current.get(traceId);
      if (existingTimer !== undefined) {
        window.clearTimeout(existingTimer);
        enterAnimationTimerByTraceIdRef.current.delete(traceId);
      }
      const timeoutId = window.setTimeout(() => {
        setEnteringTraceIds((prev) => {
          if (!prev.has(traceId)) return prev;
          const next = new Set(prev);
          next.delete(traceId);
          return next;
        });
        enterAnimationTimerByTraceIdRef.current.delete(traceId);
      }, TRACE_ENTER_ANIMATION_MS + index * 45);
      enterAnimationTimerByTraceIdRef.current.set(traceId, timeoutId);
    });
  }, [olderTraceRenderLimit, query, renderedTraceIds, showOlderTraces]);

  useEffect(() => {
    const loadBoot = async (): Promise<void> => {
      try {
        const [overviewResp, tracesResp] = await Promise.all([
          fetchJson<OverviewResponse>(`${API}/api/overview`),
          fetchJson<{ traces: TraceSummary[] }>(`${API}/api/traces?limit=${RECENT_TRACE_LIMIT}`),
        ]);
        const sorted = limitRecentTraces(tracesResp.traces.map(applyManualStopOverride));
        tracesRef.current = sorted;
        sessionRenderTracesRef.current = sorted;
        setOverview(overviewResp.overview);
        setStartup(overviewResp.startup);
        setTraces(sorted);
        setSessionRenderTraces(sorted);
        setSelectedId((prev) => prev || pickPreferredDefaultTraceId(sorted));
        setStatus(`Loaded ${sorted.length} traces`);
      } catch (error) {
        setStatus(`Failed: ${String(error)}`);
      }
    };

    const clearRemovedTraceState = (id: string): void => {
      if (!id) return;
      delete manualStopAtByTraceIdRef.current[id];
      removeTracePageCacheEntries(tracePageCacheRef.current, id);
      pendingLatestEventsByTraceIdRef.current.delete(id);
      pendingSessionPulseTraceIdsRef.current.delete(id);
      removeTraceRow(id);
      setEnteringTraceIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      const traceEnterTimer = enterAnimationTimerByTraceIdRef.current.get(id);
      if (traceEnterTimer !== undefined) {
        window.clearTimeout(traceEnterTimer);
        enterAnimationTimerByTraceIdRef.current.delete(id);
      }
      setPulseSeqByTraceId((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setStoppingTraceIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      setOpeningTraceIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      setSendingInputTraceIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      setStopErrorByTraceId((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setOpenErrorByTraceId((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setInputErrorByTraceId((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setTraceInputByTraceId((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setPage((prev) => (prev?.summary.id === id ? null : prev));
    };

    const applyLiveDeltas = (deltas: LiveDeltaEnvelope[]): void => {
      if (deltas.length === 0) return;

      const nextTraceMap = new Map(tracesRef.current.map((trace) => [trace.id, trace] as const));
      const removedIds = new Set<string>();
      const pulseTraceIds = new Set<string>();
      const selectedSummaryById = new Map<string, TraceSummary>();
      const latestEventsByTraceId = new Map<string, TracePage["events"]>();
      let latestOverview: OverviewStats | null = null;
      let latestStartup: IndexStartupStatus | null = null;
      let tracesChanged = false;
      let needsSelectedRefetch = false;

      for (const delta of deltas) {
        if (delta.type === "trace_added" || delta.type === "trace_updated") {
          const patchedSummary = applyManualStopOverride(delta.payload.summary);
          nextTraceMap.set(patchedSummary.id, patchedSummary);
          removedIds.delete(patchedSummary.id);
          pulseTraceIds.add(patchedSummary.id);
          selectedSummaryById.set(patchedSummary.id, patchedSummary);
          tracesChanged = true;
          continue;
        }
        if (delta.type === "trace_removed") {
          removedIds.add(delta.payload.id);
          tracesChanged = nextTraceMap.delete(delta.payload.id) || tracesChanged;
          continue;
        }
        if (delta.type === "events_appended") {
          const traceId = delta.payload.id;
          if (traceId !== selectedIdRef.current) continue;
          const mergedLatestEvents = [
            ...(latestEventsByTraceId.get(traceId) ?? []),
            ...(delta.payload.latestEvents ?? []),
          ];
          if (mergedLatestEvents.length > 0) {
            latestEventsByTraceId.set(traceId, mergedLatestEvents);
          } else if (delta.payload.appended > 0) {
            needsSelectedRefetch = true;
          }
          continue;
        }
        if (delta.type === "overview_updated") {
          latestOverview = delta.payload.overview;
          latestStartup = delta.payload.startup;
        }
      }

      for (const id of removedIds) {
        clearRemovedTraceState(id);
      }

      const dedupedLatestEventsByTraceId = new Map<string, TracePage["events"]>();
      for (const [traceId, events] of latestEventsByTraceId) {
        const eventById = new Map(events.map((event) => [event.eventId, event] as const));
        dedupedLatestEventsByTraceId.set(traceId, Array.from(eventById.values()));
      }

      const nextTraces = tracesChanged ? limitRecentTraces(Array.from(nextTraceMap.values())) : tracesRef.current;
      tracesRef.current = nextTraces;

      if (tracesChanged) {
        setTraces(nextTraces);
        scheduleSessionRender(nextTraces, pulseTraceIds);
        setSelectedId((prev) => {
          if (prev && removedIds.has(prev)) return "";
          if (prev) return prev;
          return nextTraces[0]?.id || "";
        });
      }
      if (latestOverview) {
        setOverview(latestOverview);
      }
      if (latestStartup) {
        setStartup(latestStartup);
      }
      const selectedId = selectedIdRef.current;
      const selectedSummary = selectedSummaryById.get(selectedId);
      const pendingLatestEvents = pendingLatestEventsByTraceIdRef.current.get(selectedId) ?? [];
      const latestEvents = mergeLatestTraceEvents(
        pendingLatestEvents,
        dedupedLatestEventsByTraceId.get(selectedId) ?? [],
      );
      const hasLiveAppendPayload = latestEvents.length > 0;
      const hasDetailState =
        pageRef.current?.summary.id === selectedId ||
        tracePageCacheRef.current.has(buildTracePageCacheKey(selectedId, false)) ||
        tracePageCacheRef.current.has(buildTracePageCacheKey(selectedId, true));
      if (hasLiveAppendPayload) {
        pendingLatestEventsByTraceIdRef.current.set(selectedId, latestEvents);
      }
      if (selectedSummary) {
        setPage((prev) => (prev?.summary.id === selectedId ? { ...prev, summary: selectedSummary } : prev));
      }
      if (hasLiveAppendPayload && hasDetailState) {
        setPage((prev) => (prev?.summary.id === selectedId ? appendLatestEventsToTracePage(prev, latestEvents) : prev));
        for (const includeMeta of [false, true]) {
          const cacheKey = buildTracePageCacheKey(selectedId, includeMeta);
          const cached = tracePageCacheRef.current.get(cacheKey);
          if (!cached) continue;
          const nextPage = appendLatestEventsToTracePage(
            selectedSummary ? { ...cached.page, summary: selectedSummary } : cached.page,
            latestEvents,
          );
          upsertTracePageCache(tracePageCacheRef.current, cacheKey, {
            page: nextPage,
            summaryStamp: buildTraceSummaryStamp(nextPage.summary),
          });
        }
        pendingLatestEventsByTraceIdRef.current.delete(selectedId);
      } else if (hasLiveAppendPayload && selectedId) {
        const optimisticSummary = selectedSummary ?? tracesRef.current.find((trace) => trace.id === selectedId) ?? pageRef.current?.summary;
        if (optimisticSummary) {
          const optimisticPage = buildOptimisticTracePage(optimisticSummary, latestEvents, includeMeta);
          setPage((prev) => (prev?.summary.id === selectedId ? prev : optimisticPage));
          upsertTracePageCache(tracePageCacheRef.current, buildTracePageCacheKey(selectedId, includeMeta), {
            page: optimisticPage,
            summaryStamp: buildTraceSummaryStamp(optimisticSummary),
          });
        }
        setLiveTick((value) => value + 1);
      } else if (needsSelectedRefetch && selectedId) {
        setLiveTick((value) => value + 1);
      }
      setStatus(`Live: ${nextTraces.length} traces`);
      setLastLiveUpdateMs(Date.now());
    };

    const enqueueLiveDeltas = (deltas: LiveDeltaEnvelope[]): void => {
      if (deltas.length === 0) return;
      applyLiveDeltas(deltas);
    };

    void loadBoot();

    const source = new EventSource(`${API}/api/stream?limit=${RECENT_TRACE_LIMIT}`);

    source.addEventListener("snapshot", (event) => {
      try {
        const data = JSON.parse((event as MessageEvent).data) as {
          payload?: { traces?: TraceSummary[]; overview?: OverviewStats; startup?: IndexStartupStatus };
        };
        const nextTraces = limitRecentTraces((data.payload?.traces ?? []).map(applyManualStopOverride));
        tracesRef.current = nextTraces;
        sessionRenderTracesRef.current = nextTraces;
        if (nextTraces.length > 0) {
          setTraces(nextTraces);
          setSessionRenderTraces(nextTraces);
          setSelectedId((prev) => prev || pickPreferredDefaultTraceId(nextTraces));
        }
        if (data.payload?.overview) setOverview(data.payload.overview);
        if (data.payload?.startup) setStartup(data.payload.startup);
        setStatus(`Live: ${nextTraces.length} traces`);
        setLastLiveUpdateMs(Date.now());
      } catch {
        setStatus("Live update parse error");
      }
    });

    const handleLegacyDelta = (type: LiveDeltaEnvelope["type"]) => (event: MessageEvent): void => {
      try {
        const data = JSON.parse(event.data) as { payload?: unknown; id?: string; version?: number };
        const payload = data.payload;
        if (!payload || typeof payload !== "object") return;
        enqueueLiveDeltas([
          {
            id: typeof data.id === "string" ? data.id : `${type}:${Date.now()}`,
            type,
            version: typeof data.version === "number" ? data.version : Date.now(),
            payload: payload as LiveDeltaEnvelope["payload"],
          } as LiveDeltaEnvelope,
        ]);
      } catch {
        setStatus("Live update parse error");
      }
    };

    source.addEventListener("batch", (event) => {
      try {
        const data = JSON.parse((event as MessageEvent).data) as { payload?: unknown };
        enqueueLiveDeltas(readLiveDeltaBatch(data.payload));
      } catch {
        setStatus("Live update parse error");
      }
    });
    source.addEventListener("trace_added", handleLegacyDelta("trace_added"));
    source.addEventListener("trace_updated", handleLegacyDelta("trace_updated"));
    source.addEventListener("trace_removed", handleLegacyDelta("trace_removed"));
    source.addEventListener("overview_updated", handleLegacyDelta("overview_updated"));
    source.addEventListener("events_appended", handleLegacyDelta("events_appended"));

    source.onerror = () => {
      setStatus("Live stream disconnected; retrying...");
    };

    return () => {
      source.close();
    };
  }, [applyManualStopOverride, removeTraceRow, scheduleSessionRender]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const desiredPath =
      isAdHocTraceSelection(selectedId) && activeAdHocEncodedPath ? `/trace-file/${activeAdHocEncodedPath}` : "/";
    if (window.location.pathname === desiredPath) return;
    window.history.replaceState(null, "", desiredPath);
  }, [activeAdHocEncodedPath, selectedId]);

  useEffect(() => {
    if (!selectedId) {
      traceLoadRequestSeqRef.current += 1;
      previousTraceLoadInputsRef.current = { selectedId: "", includeMeta, liveTick };
      setPage(null);
      setExpandedEventIds(new Set());
      setEnteringEventIds(new Set());
      setVisibleEventIds(new Set());
      timelineHasOverflowRef.current = false;
      timelinePinnedStateRef.current = true;
      setTimelineStripHasOverflow((value) => (value ? false : value));
      setTimelineStripPinnedToLatest((value) => (value ? value : true));
      setTimelineOffscreenAppendCount((value) => (value === 0 ? value : 0));
      timelinePinnedToLatestRef.current = true;
      previousTimelineTraceIdRef.current = "";
      previousTimelineEventCountRef.current = 0;
      previousAnimatedTraceIdRef.current = "";
      previousPageEventIdsRef.current = new Set();
      clearEventAppendQueue();
      clearAnimationTimers(enterAnimationTimerByEventIdRef.current);
      previousSelectedTraceIdRef.current = "";
      return;
    }

    const isTraceChanged = previousSelectedTraceIdRef.current !== selectedId;
    previousSelectedTraceIdRef.current = selectedId;
    const previousLoadInputs = previousTraceLoadInputsRef.current;
    const sameTraceAsPreviousLoad = previousLoadInputs.selectedId === selectedId;
    const includeMetaChanged = previousLoadInputs.includeMeta !== includeMeta;
    const liveTickChanged = previousLoadInputs.liveTick !== liveTick;
    previousTraceLoadInputsRef.current = { selectedId, includeMeta, liveTick };
    const cacheKey = buildTracePageCacheKey(selectedId, includeMeta);
    const selectedSummaryStamp = selectedTraceSummaryStamp;
    const cachedEntry = tracePageCacheRef.current.get(cacheKey);
    const hasPendingOptimisticEvents = pendingLatestEventsByTraceIdRef.current.has(selectedId);
    const selectedAdHocEncodedPath = isAdHocTraceSelection(selectedId) ? selectedId.slice(AD_HOC_TRACE_ID_PREFIX.length) : "";
    const isAdHocSelection = Boolean(selectedAdHocEncodedPath);

    const applyTraceDetail = (detail: TracePage): void => {
      const eventIds = new Set(detail.events.map((event) => event.eventId));
      setPage(detail);
      if (isTraceChanged) {
        const nextVisibleEventIds = new Set(
          detail.events
            .filter((event) => visibleEventKinds.has(event.eventKind))
            .map((event) => event.eventId),
        );
        previousAnimatedTraceIdRef.current = selectedId;
        previousPageEventIdsRef.current = nextVisibleEventIds;
        clearEventAppendQueue();
        setVisibleEventIds(nextVisibleEventIds);
        setEnteringEventIds(new Set());
        clearAnimationTimers(enterAnimationTimerByEventIdRef.current);
      }
      setExpandedEventIds((prev) => {
        if (isTraceChanged) return new Set();
        const next = new Set<string>();
        for (const eventId of prev) {
          if (eventIds.has(eventId)) next.add(eventId);
        }
        return next;
      });
      setExpandedEventById((prev) => {
        if (isTraceChanged) return {};
        const next: Record<string, NormalizedEvent> = {};
        for (const [eventId, event] of Object.entries(prev)) {
          if (eventIds.has(eventId)) next[eventId] = event;
        }
        return next;
      });
      setExpandedEventErrorById((prev) => {
        if (isTraceChanged) return {};
        const next: Record<string, string> = {};
        for (const [eventId, message] of Object.entries(prev)) {
          if (eventIds.has(eventId)) next[eventId] = message;
        }
        return next;
      });
      setLoadingExpandedEventIds((prev) => {
        if (prev.size === 0) return prev;
        if (isTraceChanged) return new Set();
        const next = new Set<string>();
        for (const eventId of prev) {
          if (eventIds.has(eventId)) next.add(eventId);
        }
        return next;
      });
      setSelectedEventId((prev) => {
        if (prev && detail.events.some((event) => event.eventId === prev)) {
          return prev;
        }
        return sortTimelineItems(detail.events, timelineSortDirection)[0]?.eventId ?? "";
      });
    };

    if (cachedEntry && pageRef.current !== cachedEntry.page) {
      applyTraceDetail(cachedEntry.page);
    }

    const shouldFetch =
      !cachedEntry ||
      (isAdHocSelection
        ? sameTraceAsPreviousLoad && includeMetaChanged
        : !selectedSummaryStamp ||
          hasPendingOptimisticEvents ||
          cachedEntry.summaryStamp !== selectedSummaryStamp ||
          (sameTraceAsPreviousLoad && (includeMetaChanged || liveTickChanged)));
    if (!shouldFetch) {
      return;
    }

    traceLoadRequestSeqRef.current += 1;
    const requestSeq = traceLoadRequestSeqRef.current;
    const abortController = new AbortController();

    const loadTrace = async (): Promise<void> => {
      try {
        const detail = await fetchJson<TracePage>(
          isAdHocSelection
            ? `${API}/api/tracefile?path=${encodeURIComponent(selectedAdHocEncodedPath)}&limit=${TRACE_DETAIL_EVENT_LIMIT}&include_meta=${includeMeta ? "1" : "0"}&include_usage=1&payload=${TRACE_DETAIL_PAYLOAD}`
            : `${API}/api/trace/${encodeURIComponent(selectedId)}?limit=${TRACE_DETAIL_EVENT_LIMIT}&include_meta=${includeMeta ? "1" : "0"}&include_usage=1&payload=${TRACE_DETAIL_PAYLOAD}`,
          { signal: abortController.signal },
        );
        if (abortController.signal.aborted) return;
        if (traceLoadRequestSeqRef.current !== requestSeq) return;
        if (isAdHocSelection) {
          setDeepLinkWarning("");
          setActiveAdHocEncodedPath(selectedAdHocEncodedPath);
        }
        const latestSummary = tracesRef.current.find((trace) => trace.id === selectedId);
        const effectiveSummary =
          latestSummary && isTraceSummaryNewer(latestSummary, detail.summary) ? latestSummary : detail.summary;
        const pendingLatestEvents = pendingLatestEventsByTraceIdRef.current.get(selectedId) ?? [];
        const mergedDetail = pendingLatestEvents.length > 0
          ? appendLatestEventsToTracePage(
            { ...detail, summary: effectiveSummary },
            pendingLatestEvents,
          )
          : { ...detail, summary: effectiveSummary };
        pendingLatestEventsByTraceIdRef.current.delete(selectedId);
        upsertTracePageCache(tracePageCacheRef.current, cacheKey, {
          page: mergedDetail,
          summaryStamp: buildTraceSummaryStamp(mergedDetail.summary),
        });
        applyTraceDetail(mergedDetail);
      } catch (error) {
        if (abortController.signal.aborted) return;
        if (error instanceof Error && error.name === "AbortError") return;
        if (isAdHocSelection) {
          setDeepLinkWarning("Requested trace file not found; showing latest indexed session.");
          setActiveAdHocEncodedPath("");
          setSelectedId(tracesRef.current[0]?.id ?? "");
          return;
        }
        setStatus(`Trace load failed: ${String(error)}`);
      }
    };

    void loadTrace();
    return () => {
      abortController.abort();
    };
  }, [clearEventAppendQueue, includeMeta, liveTick, selectedId, selectedTraceSummaryStamp]);

  useEffect(() => {
    const traceId = selectedTraceSummary?.id ?? "";
    setInspectorSummaryTraceId("");
    if (!traceId) return;
    let cancelled = false;
    fetch(`${API}/api/rag/summaries/${encodeURIComponent(traceId)}`)
      .then(async (response) => {
        if (!response.ok) return null;
        return response.json() as Promise<{ summary?: RagSummaryRecord | null }>;
      })
      .then((json) => {
        if (cancelled) return;
        const summary = json?.summary;
        if (summary?.traceId === traceId && summary.summary) {
          setInspectorSummaryTraceId(traceId);
        }
      })
      .catch(() => {
        if (!cancelled) setInspectorSummaryTraceId("");
      });
    return () => {
      cancelled = true;
    };
  }, [selectedTraceSummary?.id]);

  const openSelectedTraceSummary = useCallback(() => {
    if (!selectedTraceSummary || !hasInspectorSummary) return;
    setSummariesSelectedTraceId(selectedTraceSummary.id);
    setActiveView("summaries");
  }, [hasInspectorSummary, selectedTraceSummary]);

  useEffect(() => {
    if (!autoFollow) return;
    if (expandedEventIds.size > 0) return;
    if (!eventsPinnedToLatest) return;
    if (timelineStripEvents.length === 0) return;
    const last = timelineStripEvents[timelineStripEvents.length - 1];
    if (!last) return;
    setSelectedEventId(last.eventId);
  }, [autoFollow, eventsPinnedToLatest, expandedEventIds.size, timelineStripEvents]);

  useEffect(() => {
    if (!page) return;
    setSelectedEventId((prev) => {
      if (timelineEvents.length === 0) return "";
      if (prev && timelineEvents.some((event) => event.eventId === prev)) return prev;
      return timelineEvents[0]?.eventId ?? "";
    });
  }, [page, timelineEvents]);

  useEffect(() => {
    const scroller = timelineStripRef.current;
    const currentCount = visibleTimelineEvents.length;
    const hiddenCount = Math.max(0, filteredPageEvents.length - currentCount);
    if (!selectedId || !page || !scroller) {
      previousTimelineTraceIdRef.current = selectedId;
      previousTimelineFilterKeyRef.current = visibleEventKindKey;
      previousTimelineEventCountRef.current = currentCount;
      timelineHasOverflowRef.current = false;
      timelinePinnedStateRef.current = true;
      setTimelineStripHasOverflow((value) => (value ? false : value));
      setTimelineStripPinnedToLatest((value) => (value ? value : true));
      setTimelineOffscreenAppendCount((value) => (value === 0 ? value : 0));
      timelinePinnedToLatestRef.current = true;
      return;
    }

    const isFilterChanged = previousTimelineFilterKeyRef.current !== visibleEventKindKey;
    const isTraceChanged = previousTimelineTraceIdRef.current !== selectedId || isFilterChanged;
    const previousCount = isTraceChanged ? currentCount : previousTimelineEventCountRef.current;
    const appendedCount = isTraceChanged ? 0 : Math.max(0, currentCount - previousCount);
    const shouldAutoFollowToLatest = timelinePinnedToLatestRef.current;
    const nextViewport = readTimelineStripViewport(scroller);

    previousTimelineTraceIdRef.current = selectedId;
    previousTimelineFilterKeyRef.current = visibleEventKindKey;
    previousTimelineEventCountRef.current = currentCount;

    if (isTraceChanged) {
      applyTimelineStripViewport(nextViewport);
      setTimelineOffscreenAppendCount(0);
      return;
    }

    if (appendedCount === 0) {
      if (hiddenCount > 0 || queuedEventIdsRef.current.length > 0) return;
      applyTimelineStripViewport(nextViewport);
      return;
    }

    if (shouldAutoFollowToLatest) {
      if (typeof scroller.scrollTo === "function") {
        scroller.scrollTo({ left: scroller.scrollWidth, behavior: "smooth" });
      } else {
        scroller.scrollLeft = scroller.scrollWidth;
      }
      applyTimelineStripViewport(
        {
          hasOverflow: scroller.scrollWidth > scroller.clientWidth + 1,
          atLatest: true,
        },
        true,
      );
      return;
    }

    applyTimelineStripViewport(nextViewport, false);
    if (nextViewport.hasOverflow && !nextViewport.atLatest) {
      setTimelineOffscreenAppendCount((value) => value + appendedCount);
    } else {
      setTimelineOffscreenAppendCount(0);
    }
  }, [applyTimelineStripViewport, filteredPageEvents.length, page, selectedId, visibleEventKindKey, visibleTimelineEvents.length]);

  useEffect(() => {
    const scroller = eventsScrollRef.current;
    if (!selectedId || !page || !scroller) {
      eventsPinnedToLatestRef.current = true;
      setEventsPinnedToLatest((value) => (value ? value : true));
      return;
    }
    applyEventListViewport(readEventListViewport(scroller, timelineSortDirection));
  }, [applyEventListViewport, page, selectedId, timelineEvents.length, timelineSortDirection]);

  useEffect(() => {
    const shouldPauseFollow = !autoFollow || expandedEventIds.size > 0 || !eventsPinnedToLatest;
    if (shouldPauseFollow) {
      const queuedCount = queuedEventIdsRef.current.length;
      setInspectorPendingAppendCount((value) => (value === queuedCount ? value : queuedCount));
      return;
    }
    if (queuedEventIdsRef.current.length === 0) {
      setInspectorPendingAppendCount((value) => (value === 0 ? value : 0));
      return;
    }
    flushQueuedEvents();
    scrollEventsToLatest("smooth");
  }, [autoFollow, eventsPinnedToLatest, expandedEventIds.size, flushQueuedEvents, scrollEventsToLatest]);

  useEffect(() => {
    if (!selectedId || !page) {
      previousAnimatedTraceIdRef.current = "";
      previousAnimatedEventFilterKeyRef.current = visibleEventKindKey;
      previousPageEventIdsRef.current = new Set();
      clearEventAppendQueue();
      setVisibleEventIds(new Set());
      setEnteringEventIds(new Set());
      return;
    }

    const currentEventIds = filteredPageEvents.map((event) => event.eventId);
    const currentEventIdSet = new Set(currentEventIds);
    const isEventFilterChanged = previousAnimatedEventFilterKeyRef.current !== visibleEventKindKey;
    const isTraceChanged = previousAnimatedTraceIdRef.current !== selectedId;
    previousAnimatedTraceIdRef.current = selectedId;
    previousAnimatedEventFilterKeyRef.current = visibleEventKindKey;

    if (isTraceChanged || isEventFilterChanged) {
      previousPageEventIdsRef.current = currentEventIdSet;
      clearEventAppendQueue();
      setVisibleEventIds(currentEventIdSet);
      setEnteringEventIds(new Set());
      clearAnimationTimers(enterAnimationTimerByEventIdRef.current);
      return;
    }

    const previousEventIds = previousPageEventIdsRef.current;
    let removedEventDetected = previousEventIds.size > currentEventIdSet.size;
    if (!removedEventDetected) {
      for (const eventId of previousEventIds) {
        if (!currentEventIdSet.has(eventId)) {
          removedEventDetected = true;
          break;
        }
      }
    }

    if (removedEventDetected) {
      previousPageEventIdsRef.current = currentEventIdSet;
      clearEventAppendQueue();
      setVisibleEventIds(currentEventIdSet);
      setEnteringEventIds(new Set());
      clearAnimationTimers(enterAnimationTimerByEventIdRef.current);
      return;
    }

    const appendedEventIds = currentEventIds.filter((eventId) => !previousEventIds.has(eventId));
    previousPageEventIdsRef.current = currentEventIdSet;

    setVisibleEventIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const eventId of prev) {
        if (currentEventIdSet.has(eventId)) {
          next.add(eventId);
          continue;
        }
        changed = true;
      }
      if (!changed && next.size === prev.size) return prev;
      return next;
    });

    const nextQueuedEventIds = queuedEventIdsRef.current.filter((eventId) => currentEventIdSet.has(eventId));
    queuedEventIdsRef.current = nextQueuedEventIds;
    queuedEventIdSetRef.current = new Set(nextQueuedEventIds);
    const queuedCount = nextQueuedEventIds.length;
    setInspectorPendingAppendCount((value) => (value === queuedCount ? value : queuedCount));
    if (appendedEventIds.length > 0) {
      const shouldPauseReveal = !autoFollow || expandedEventIds.size > 0 || !eventsPinnedToLatestRef.current;
      if (shouldPauseReveal) {
        queueEventsWithoutReveal(appendedEventIds);
      } else {
        enqueueEventsForAppendReveal(appendedEventIds);
      }
    }
  }, [
    autoFollow,
    clearEventAppendQueue,
    enqueueEventsForAppendReveal,
    expandedEventIds.size,
    filteredPageEvents,
    page,
    queueEventsWithoutReveal,
    selectedId,
    visibleEventKindKey,
  ]);

  useEffect(() => {
    inspectorRefreshRequestRef.current++;
    inspectorDialogRef.current?.close();
    setInspectorStep(null);
    setInspectorPage(null);
    setDetailsModalOpen(false);
    setInspectorRefreshing(false);
    setInspectorRefreshError("");
  }, [selectedId, activeView]);

  const jumpToEvent = (eventId: string): void => {
    const source = inspectorDialogRef.current?.open ? inspectorPage : page;
    const event = source?.events.find(item => item.eventId === eventId);
    if (!event) return;
    if (!inspectorDialogRef.current?.open) {
      inspectorRefreshRequestRef.current++;
      setInspectorPage(source!);
      setInspectorRefreshing(false);
      setInspectorRefreshError("");
    }
    setDetailsModalOpen(false);
    const groups = inspectorDialogRef.current?.open ? inspectorEventGroups : groupInspectorEvents(source!.events);
    const group = groups.find(item => item.event.eventId === eventId || item.call?.eventId === eventId || item.result?.eventId === eventId);
    setInspectorStep({ ...group, event });
    setSelectedEventId(eventId);
    for (const item of group?.call && group.result ? [group.call, group.result] : [event]) void loadExpandedEvent(item.eventId);
    if (!inspectorDialogRef.current?.open) inspectorDialogRef.current?.showModal();
  };

  const loadExpandedEvent = useCallback(
    async (eventId: string): Promise<void> => {
      const requestTraceId = selectedId;
      if (!requestTraceId || expandedEventById[eventId] || loadingExpandedEventIds.has(eventId)) return;
      setLoadingExpandedEventIds((prev) => {
        if (prev.has(eventId)) return prev;
        const next = new Set(prev);
        next.add(eventId);
        return next;
      });
      setExpandedEventErrorById((prev) => {
        if (!(eventId in prev)) return prev;
        const next = { ...prev };
        delete next[eventId];
        return next;
      });

      try {
        const detail = await fetchJson<TraceEventResponse>(
          isAdHocTraceSelection(requestTraceId)
            ? `${API}/api/tracefile/event?path=${encodeURIComponent(requestTraceId.slice(AD_HOC_TRACE_ID_PREFIX.length))}&event_id=${encodeURIComponent(eventId)}&include_meta=${includeMeta ? "1" : "0"}&include_usage=1`
            : `${API}/api/trace/${encodeURIComponent(requestTraceId)}/event/${encodeURIComponent(eventId)}?include_meta=${includeMeta ? "1" : "0"}&include_usage=1`,
        );
        if (selectedIdRef.current !== requestTraceId) return;
        setExpandedEventById((prev) => ({ ...prev, [eventId]: detail.event }));
      } catch (error) {
        if (selectedIdRef.current !== requestTraceId) return;
        setExpandedEventErrorById((prev) => ({
          ...prev,
          [eventId]: error instanceof Error ? error.message : String(error),
        }));
      } finally {
        setLoadingExpandedEventIds((prev) => {
          if (!prev.has(eventId)) return prev;
          const next = new Set(prev);
          next.delete(eventId);
          return next;
        });
      }
    },
    [expandedEventById, includeMeta, loadingExpandedEventIds, selectedId],
  );

  useEffect(() => {
    if (!inspectorStep) return;
    const eventId = inspectorStep.event.eventId;
    const updated = inspectorEventGroups.find(group => group.event.eventId === eventId || group.call?.eventId === eventId || group.result?.eventId === eventId);
    if (!updated || (updated.call?.eventId === inspectorStep.call?.eventId && updated.result?.eventId === inspectorStep.result?.eventId)) return;
    setInspectorStep({ ...updated, event: inspectorStep.event });
    if (updated.call) void loadExpandedEvent(updated.call.eventId);
    if (updated.result) void loadExpandedEvent(updated.result.eventId);
  }, [inspectorEventGroups, inspectorStep, loadExpandedEvent]);

  const refreshInspector = useCallback(async (options: { mode?: "append" | "replace" } = {}): Promise<void> => {
    const mode = options.mode ?? "append";
    if (!inspectorPage || (mode !== "replace" && inspectorRefreshing)) return;
    const snapshot = inspectorPage;
    const request = ++inspectorRefreshRequestRef.current;
    setInspectorRefreshing(true);
    setInspectorRefreshError("");
    try {
      const fresh = await fetchJson<TracePage>(isAdHocTraceSelection(selectedId)
        ? `${API}/api/tracefile?path=${encodeURIComponent(selectedId.slice(AD_HOC_TRACE_ID_PREFIX.length))}&limit=${TRACE_DETAIL_EVENT_LIMIT}&include_meta=${includeMeta ? "1" : "0"}&include_usage=1&payload=${TRACE_DETAIL_PAYLOAD}`
        : `${API}/api/trace/${encodeURIComponent(snapshot.summary.id)}?limit=${TRACE_DETAIL_EVENT_LIMIT}&include_meta=${includeMeta ? "1" : "0"}&include_usage=1&payload=${TRACE_DETAIL_PAYLOAD}`);
      if (request !== inspectorRefreshRequestRef.current || !inspectorDialogRef.current?.open) return;
      if (fresh.summary.id !== snapshot.summary.id) throw new Error("Refresh returned a different session.");
      if (mode === "replace") {
        setInspectorPage(fresh);
      } else {
        const merged = appendLatestEventsToTracePage(snapshot, fresh.events);
        setInspectorPage({ ...merged, summary: fresh.summary });
      }
    } catch (error) {
      if (request === inspectorRefreshRequestRef.current) setInspectorRefreshError(error instanceof Error ? error.message : String(error));
    } finally {
      if (request === inspectorRefreshRequestRef.current) setInspectorRefreshing(false);
    }
  }, [includeMeta, inspectorPage, inspectorRefreshing, selectedId]);

  const prevIncludeMetaForDrawerRef = useRef(includeMeta);
  useEffect(() => {
    if (prevIncludeMetaForDrawerRef.current === includeMeta) return;
    prevIncludeMetaForDrawerRef.current = includeMeta;
    if (inspectorDialogRef.current?.open && inspectorPage) {
      void refreshInspector({ mode: "replace" });
    }
  }, [includeMeta, inspectorPage, refreshInspector]);

  const toggleExpanded = (eventIds: string[]): void => {
    const willExpand = !eventIds.some((id) => expandedEventIds.has(id));
    setExpandedEventIds((prev) => {
      const next = new Set(prev);
      for (const id of eventIds) {
        if (willExpand) next.add(id);
        else next.delete(id);
      }
      return next;
    });
    if (willExpand) for (const id of eventIds) void loadExpandedEvent(id);
  };

  const toggleTracePathExpanded = (traceId: string): void => {
    setExpandedPathTraceIds((prev) => {
      const next = new Set(prev);
      if (next.has(traceId)) next.delete(traceId);
      else next.add(traceId);
      return next;
    });
  };

  const openTraceSession = useCallback(async (traceId: string): Promise<void> => {
    setOpeningTraceIds((prev) => {
      if (prev.has(traceId)) return prev;
      const next = new Set(prev);
      next.add(traceId);
      return next;
    });
    setOpenErrorByTraceId((prev) => {
      if (!(traceId in prev)) return prev;
      const next = { ...prev };
      delete next[traceId];
      return next;
    });

    try {
      const response = await fetch(`${API}/api/trace/${encodeURIComponent(traceId)}/open`, {
        method: "POST",
        cache: "no-store",
      });
      const payload = (await response.json().catch(() => ({}))) as OpenTraceResponse;
      if (!response.ok || payload.ok !== true) {
        const errorMessage = payload.error?.trim() ? payload.error : `HTTP ${response.status}`;
        setOpenErrorByTraceId((prev) => ({ ...prev, [traceId]: errorMessage }));
        flashHeaderStatus(`Open failed: ${errorMessage}`);
        return;
      }
      const openedAtMs = Date.now();
      const openStatus = payload.status?.trim() ?? "";
      const openMessage = payload.message?.trim() ?? "";
      const targetLabel =
        payload.target &&
        typeof payload.target.tmuxSession === "string" &&
        typeof payload.target.windowIndex === "number" &&
        typeof payload.target.paneIndex === "number"
          ? `${payload.target.tmuxSession}:${payload.target.windowIndex}.${payload.target.paneIndex}`
          : "";
      const pidLabel = typeof payload.pid === "number" ? ` pid ${payload.pid}` : "";
      const ttyLabel = payload.tty?.trim() ? ` tty ${payload.tty.trim()}` : "";
      const detailBits = [targetLabel, pidLabel.trim(), ttyLabel.trim()].filter(Boolean).join(" · ");
      const detailSuffix = detailBits ? ` (${detailBits})` : "";
      if (openStatus === "focused_pane") {
        flashHeaderStatus(`Open focused_pane: ${openMessage || `session ${traceId}`}${detailSuffix}`);
      } else if (openStatus === "ghostty_activated") {
        flashHeaderStatus(`Open ghostty_activated: ${openMessage || `session ${traceId}`}${detailSuffix}`);
      } else {
        flashHeaderStatus(`Open ${openStatus || "unknown"}: ${openMessage || `session ${traceId}`}${detailSuffix}`);
      }
      setLastLiveUpdateMs(openedAtMs);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      setOpenErrorByTraceId((prev) => ({ ...prev, [traceId]: errorMessage }));
      flashHeaderStatus(`Open failed: ${errorMessage}`);
    } finally {
      setOpeningTraceIds((prev) => {
        if (!prev.has(traceId)) return prev;
        const next = new Set(prev);
        next.delete(traceId);
        return next;
      });
    }
  }, [flashHeaderStatus]);

  const stopTraceSession = useCallback(async (traceId: string): Promise<void> => {
    setStoppingTraceIds((prev) => {
      if (prev.has(traceId)) return prev;
      const next = new Set(prev);
      next.add(traceId);
      return next;
    });
    setStopErrorByTraceId((prev) => {
      if (!(traceId in prev)) return prev;
      const next = { ...prev };
      delete next[traceId];
      return next;
    });

    try {
      const response = await fetch(`${API}/api/trace/${encodeURIComponent(traceId)}/stop`, {
        method: "POST",
        cache: "no-store",
      });
      const payload = (await response.json().catch(() => ({}))) as StopTraceResponse;
      if (!response.ok || payload.ok !== true) {
        const errorMessage = payload.error?.trim() ? payload.error : `HTTP ${response.status}`;
        setStopErrorByTraceId((prev) => ({ ...prev, [traceId]: errorMessage }));
        flashHeaderStatus(`Stop failed: ${errorMessage}`);
        return;
      }
      const stoppedAtMs = Date.now();
      manualStopAtByTraceIdRef.current[traceId] = stoppedAtMs;
      const markTraceStopped = (prev: TraceSummary[]): TraceSummary[] => {
        const index = prev.findIndex((trace) => trace.id === traceId);
        if (index < 0) return prev;
        const current = prev[index];
        if (!current) return prev;
        const next = [...prev];
        next[index] = {
          ...current,
          activityStatus: "idle",
          activityReason: "manually_stopped",
        };
        return sortTraces(next);
      };
      setTraces(markTraceStopped);
      setSessionRenderTraces(markTraceStopped);
      const signalLabel = payload.signal?.trim() ? payload.signal : "signal";
      flashHeaderStatus(`Stop requested (${signalLabel}) for ${traceId}`);
      setLastLiveUpdateMs(stoppedAtMs);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      setStopErrorByTraceId((prev) => ({ ...prev, [traceId]: errorMessage }));
      flashHeaderStatus(`Stop failed: ${errorMessage}`);
    } finally {
      setStoppingTraceIds((prev) => {
        if (!prev.has(traceId)) return prev;
        const next = new Set(prev);
        next.delete(traceId);
        return next;
      });
    }
  }, [flashHeaderStatus]);

  const setTraceInput = useCallback((traceId: string, value: string): void => {
    setTraceInputByTraceId((prev) => {
      const current = prev[traceId] ?? "";
      if (current === value) return prev;
      return { ...prev, [traceId]: value };
    });
    setInputErrorByTraceId((prev) => {
      if (!(traceId in prev)) return prev;
      const next = { ...prev };
      delete next[traceId];
      return next;
    });
  }, []);

  const sendTraceInput = useCallback(
    async (traceId: string, inputValue: string): Promise<void> => {
      const text = inputValue.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      if (!text.trim()) {
        const errorMessage = "input text is required";
        setInputErrorByTraceId((prev) => ({ ...prev, [traceId]: errorMessage }));
        flashHeaderStatus(`Input failed: ${errorMessage}`);
        return;
      }

      setSendingInputTraceIds((prev) => {
        if (prev.has(traceId)) return prev;
        const next = new Set(prev);
        next.add(traceId);
        return next;
      });
      setInputErrorByTraceId((prev) => {
        if (!(traceId in prev)) return prev;
        const next = { ...prev };
        delete next[traceId];
        return next;
      });

      try {
        const response = await fetch(`${API}/api/trace/${encodeURIComponent(traceId)}/input`, {
          method: "POST",
          cache: "no-store",
          headers: {
            "content-type": "application/json",
          },
          body: JSON.stringify({
            text,
            submit: true,
          }),
        });
        const payload = (await response.json().catch(() => ({}))) as InputTraceResponse;
        if (!response.ok || payload.ok !== true) {
          const errorMessage = payload.error?.trim() ? payload.error : `HTTP ${response.status}`;
          setInputErrorByTraceId((prev) => ({ ...prev, [traceId]: errorMessage }));
          flashHeaderStatus(`Input failed: ${errorMessage}`);
          return;
        }
        const sentAtMs = Date.now();
        setTraceInputByTraceId((prev) => {
          if (!(traceId in prev)) return prev;
          const latestValue = prev[traceId] ?? "";
          if (latestValue !== inputValue) return prev;
          const next = { ...prev };
          delete next[traceId];
          return next;
        });
        const inputStatus = payload.status?.trim() ?? "sent";
        const detail = payload.message?.trim() ?? traceId;
        flashHeaderStatus(`Input ${inputStatus}: ${detail}`);
        setLastLiveUpdateMs(sentAtMs);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        setInputErrorByTraceId((prev) => ({ ...prev, [traceId]: errorMessage }));
        flashHeaderStatus(`Input failed: ${errorMessage}`);
      } finally {
        setSendingInputTraceIds((prev) => {
          if (!prev.has(traceId)) return prev;
          const next = new Set(prev);
          next.delete(traceId);
          return next;
        });
      }
    },
    [flashHeaderStatus],
  );

  const handleFilterProject = useCallback((project: string): void => {
    setQuery((current) => (current.trim().toLowerCase() === project.toLowerCase() ? "" : project));
  }, []);

  const toggleSubagentGroup = useCallback(
    (traceId: string): void => {
      const node = renderSessionForest.byId.get(traceId);
      const currentlyExpanded = node ? isSubagentGroupExpanded(node) : false;
      setSubagentExpansionById((prev) => {
        const next = new Map(prev);
        next.set(traceId, currentlyExpanded ? "collapsed" : "expanded");
        return next;
      });
    },
    [isSubagentGroupExpanded, renderSessionForest.byId],
  );

  const renderTraceNode = (node: SessionTreeNode): JSX.Element => {
    const trace = node.trace;
    const isActive = trace.id === selectedId;
    const isPathExpanded = expandedPathTraceIds.has(trace.id);
    const pulseSeq = pulseSeqByTraceId[trace.id] ?? 0;
    const activityStatus = trace.activityStatus;
    const subagentExpanded = node.children.length > 0 ? isSubagentGroupExpanded(node) : false;
    return (
      <SessionTraceRow
        key={trace.id}
        trace={trace}
        activityStatus={activityStatus}
        isActive={isActive}
        isPathExpanded={isPathExpanded}
        isEntering={enteringTraceIds.has(trace.id)}
        isOpening={openingTraceIds.has(trace.id)}
        isStopping={stoppingTraceIds.has(trace.id)}
        openError={openErrorByTraceId[trace.id] ?? ""}
        stopError={stopErrorByTraceId[trace.id] ?? ""}
        pulseSeq={pulseSeq}
        nowMs={clockNowMs}
        onSelect={setSelectedId}
        onOpen={openTraceSession}
        onTogglePath={toggleTracePathExpanded}
        onStop={stopTraceSession}
        onFilterProject={handleFilterProject}
        subagentDepth={node.depth}
        subagentRollup={node.rollup.totalSubagents > 0 ? node.rollup : undefined}
        subagentExpanded={subagentExpanded}
        onToggleSubagents={node.children.length > 0 ? toggleSubagentGroup : undefined}
        rowRef={bindTraceRowRef(trace.id)}
        fmtTime={fmtTime}
      />
    );
  };

  const eventKindFilterControl = (
    <div className="event-kind-filter" ref={eventTypeFilterRef}>
                  <button
                    type="button"
                    className="mono event-kind-filter-trigger"
                    aria-haspopup="menu"
                    aria-expanded={isEventTypeFilterMenuOpen}
                    aria-controls="event-type-filter-menu"
                    onClick={() => setIsEventTypeFilterMenuOpen((prev) => !prev)}
                  >
                    {eventTypeFilterLabel}
                  </button>
                  {isEventTypeFilterMenuOpen && (
                    <div id="event-type-filter-menu" className="event-kind-filter-menu" role="menu">
                      <div className="event-kind-filter-actions">
                        <button type="button" className="mono event-kind-filter-action" onClick={showAllEventKinds}>
                          show all
                        </button>
                        <button type="button" className="mono event-kind-filter-action" onClick={resetEventKindsToDefault}>
                          default (hide meta)
                        </button>
                      </div>
                      <div className="event-kind-filter-options">
                        {EVENT_KIND_OPTIONS.map((eventKind) => (
                          <label key={eventKind} className="mono checkbox event-kind-option" data-event-kind={eventKind}>
                            <input
                              type="checkbox"
                              checked={visibleEventKinds.has(eventKind)}
                              onChange={() => toggleEventKindVisibility(eventKind)}
                            />
                            <span className={`toc-dot kind-${kindClassSuffix(eventKind)}`} aria-hidden="true" />
                            <span>{EVENT_KIND_LABEL_BY_KIND[eventKind]}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
  );

  return (
    <main className={`shell${sidebarCollapsed ? " sidebar-collapsed" : ""}`}>
      <header className="hero">
        <div className="hero-main">
          <div className="hero-title-line">
            <h1 title={PRIMARY_VIEWS.find((view) => view.id === activeView)?.description}>
              {PRIMARY_VIEWS.find((view) => view.id === activeView)?.label}
            </h1>
            <div className={heroStatusClassName} title={headerStatus}>
              {headerStatus}
            </div>
          </div>
          {deepLinkWarning && (
            <div className="hero-warning mono" role="status">
              {deepLinkWarning}
            </div>
          )}
        </div>
        <div className="hero-right">
          <div className="hero-metrics">
            <span>{`sessions ${overview?.sessionCount ?? overview?.traceCount ?? 0}`}</span>
            <span>{`events ${overview?.eventCount ?? 0}`}</span>
            <span>{`errors ${overview?.errorCount ?? 0}`}</span>
            <span>{`tool io ${(overview?.toolUseCount ?? 0) + (overview?.toolResultCount ?? 0)}`}</span>
            {startupSummary ? <span>{startupSummary}</span> : null}
          </div>
          <button
            type="button"
            className="theme-toggle"
            aria-label={`Switch to ${theme === "light" ? "dark" : "light"} mode`}
            title={`Switch to ${theme === "light" ? "dark" : "light"} mode`}
            onClick={() => setTheme(current => current === "light" ? "dark" : "light")}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
              {theme === "light" ? <path d="M20 15.5A8.5 8.5 0 0 1 8.5 4 8.5 8.5 0 1 0 20 15.5Z" /> : <><circle cx="12" cy="12" r="4" /><path d="M12 2v2 M12 20v2 M2 12h2 M20 12h2 M5 5l1.5 1.5 M17.5 17.5 19 19 M5 19l1.5-1.5 M17.5 6.5 19 5" /></>}
            </svg>
            <span>{theme === "light" ? "Dark" : "Light"}</span>
          </button>
          <nav id="workspace-sidebar" className="hero-actions" aria-label="Primary navigation">
            <div className="workspace-brand">
              <span className="workspace-logo" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="10" cy="10" r="6" /><path d="m15 15 5 5 M7 10h6 M10 7v6" /></svg>
              </span>
              <strong className="nav-brand-title">AgentLens</strong>
            </div>
            <div className="hero-view-toggle" role="tablist" aria-label="Primary view selector">
              {PRIMARY_VIEWS.map((view) => (
                <button
                  key={view.id}
                  type="button"
                  role="tab"
                  aria-label={view.label}
                  title={view.label}
                  aria-selected={activeView === view.id}
                  className={`hero-view-button ${activeView === view.id ? "active" : ""}`}
                  onClick={(event) => {
                    setActiveView(view.id);
                    if (event.detail > 0) event.currentTarget.blur();
                  }}
                >
                  <svg className="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={view.icon} /></svg>
                  <span className="nav-label">{view.label}</span>
                </button>
              ))}
            </div>
            <div className="sidebar-footer">
              <button
                type="button"
                className="sidebar-toggle"
                aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
                title={sidebarCollapsed ? "Pin sidebar open" : "Collapse sidebar to rail"}
                aria-expanded={!sidebarCollapsed}
                aria-controls="workspace-sidebar"
                onClick={(event) => {
                  setSidebarCollapsed((collapsed) => !collapsed);
                  if (event.detail > 0) event.currentTarget.blur();
                }}
              >
                <svg className="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d={sidebarCollapsed ? "M4 5v14M9 12h11m-4-4 4 4-4 4" : "M4 5v14M20 12H9m4-4-4 4 4 4"} />
                </svg>
                <span className="nav-label">{sidebarCollapsed ? "Pin sidebar" : "Collapse"}</span>
              </button>
              <a className="hero-github-tag mono" href="https://github.com/RobertTLange/agentlens" title="AgentLens on GitHub">
                <svg className="hero-github-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <path
                    fill="currentColor"
                    d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49C4 14.09 3.48 13.22 3.32 12.77c-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82A7.7 7.7 0 0 1 8 4.84c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"
                  />
                </svg>
                <span className="nav-label">agentlens</span>
              </a>
            </div>
          </nav>
        </div>
      </header>

      {activeView === "inspector" ? (
        <>
          <section
            className={`timeline-strip-panel ${timelineStripShowsRightGlow ? "timeline-strip-has-right-glow" : ""}`}
            aria-label={
              timelineStripShowsRightGlow
                ? `Session timeline summary, ${timelineOffscreenAppendCount} new events off-screen to the right`
                : "Session timeline summary"
            }
          >
            <div className="timeline-strip-heading"><span>Session timeline</span><span>{timelineStripEvents.length.toLocaleString()} loaded events</span></div>
            {timelineStripEvents.length > 0 ? (
              <div
                className="timeline-strip-scroll"
                ref={timelineStripRef}
                onScroll={handleTimelineStripScroll}
                data-at-latest={timelineStripPinnedToLatest ? "true" : "false"}
                data-has-overflow={timelineStripHasOverflow ? "true" : "false"}
              >
                <div className="timeline-strip-track" aria-label="Chronological timeline events">
                  {timelineStripEvents.map((event) => {
                    const isActive = event.eventId === selectedEventId;
                    const eventTime = fmtTime(event.timestampMs);
                    const eventLabel = event.label || event.eventKind;
                    const duration = timelineMeasurements.get(event.eventId);
                    return (
                      <button
                        key={event.eventId}
                        type="button"
                        className={`timeline-segment kind-${kindClassSuffix(event.colorKey)} ${isActive ? "active" : ""} ${enteringEventIds.has(event.eventId) ? "timeline-segment-enter" : ""}`}
                        onClick={() => jumpToEvent(event.eventId)}
                        title={`${eventLabel} (${event.eventKind}) #${event.index} ${eventTime}${duration?.durationSeconds != null ? ` · ${duration.durationEstimated ? "~" : ""}${duration.durationSeconds.toLocaleString(undefined, { maximumFractionDigits: 2 })} s` : ""}`}
                        aria-current={isActive ? "true" : undefined}
                        aria-label={`Jump to event #${event.index} ${event.eventKind}: ${eventLabel}`}
                      />
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="timeline-strip-empty">No timeline events</div>
            )}
          </section>

          <div className="grid sessions-workspace">
        <section className="panel list-panel">
          <div className="panel-head">
            <div className="session-head-top">
              <h2>Sessions</h2>
              <div className="session-head-counters mono">
                <span className="session-head-counter status-running">{`running ${sessionStatusCounts.running}`}</span>
                <span className="session-head-counter status-waiting">{`waiting ${sessionStatusCounts.waiting_input}`}</span>
              </div>
            </div>
            <input
              className="search"
              aria-label="Search sessions"
              placeholder="Search project, topic, or path"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            {traces.length > 0 && (
              <div className="session-filter-pills" role="group" aria-label="Filter sessions by status or agent">
                {([
                  { id: "running" as const, label: "Running", count: sessionStatusCounts.running },
                  { id: "waiting_input" as const, label: "Waiting", count: sessionStatusCounts.waiting_input },
                  { id: "errors" as const, label: "Errors", count: sessionErrorCount },
                ]).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`session-filter-pill status-${item.id} ${sessionStatusFilter === item.id ? "active" : ""}`}
                    aria-pressed={sessionStatusFilter === item.id}
                    onClick={() => setSessionStatusFilter((current) => (current === item.id ? "all" : item.id))}
                  >
                    <span>{item.label}</span>
                    {item.count > 0 && <span className="session-filter-count mono">{item.count}</span>}
                  </button>
                ))}
                {availableSessionAgents.length > 1 && availableSessionAgents.map(({ agent, count }) => (
                  <button
                    key={agent}
                    type="button"
                    className={`session-filter-pill agent-pill ${sessionAgentFilter === agent ? "active" : ""}`}
                    aria-pressed={sessionAgentFilter === agent}
                    onClick={() => setSessionAgentFilter((current) => (current === agent ? "" : agent))}
                  >
                    <span className="session-filter-dot" style={{ backgroundColor: `var(--agent-border-${agent})` }} aria-hidden="true" />
                    <span>{agent}</span>
                    <span className="session-filter-count mono">{count}</span>
                  </button>
                ))}
                {(sessionStatusFilter !== "all" || sessionAgentFilter !== "") && (
                  <button
                    type="button"
                    className="session-filter-pill session-filter-clear"
                    onClick={() => {
                      setSessionStatusFilter("all");
                      setSessionAgentFilter("");
                    }}
                  >
                    Reset
                  </button>
                )}
              </div>
            )}
          </div>
          <div className="list-scroll">
            {visiblePrimaryNodes.map((node) => renderTraceNode(node))}
            {olderTraces.length > 0 && (
              <section className="older-traces-block" aria-label="Older sessions">
                <button
                  type="button"
                  className="mono older-traces-toggle"
                  onClick={toggleOlderTraceVisibility}
                  aria-expanded={showOlderTraces}
                >
                  {showOlderTraces
                    ? `Hide older sessions (${olderTraces.length})`
                    : `Show older sessions (${olderTraces.length})`}
                </button>
                {showOlderTraces && (
                  <>
                    {visibleOlderNodes.map((node) => renderTraceNode(node))}
                    {hiddenOlderTraceCount > 0 && (
                      <button type="button" className="load-more mono older-traces-load-more" onClick={loadMoreOlderTraces}>
                        {`Load ${Math.min(OLDER_TRACE_PAGE_SIZE, hiddenOlderTraceCount)} more older sessions`}
                      </button>
                    )}
                  </>
                )}
              </section>
            )}
            {filteredTraces.length === 0 && (
              <div className="empty workspace-empty">
                <strong>{hasActiveSessionFilter ? "No matching sessions" : status.startsWith("Loading") ? "Loading your sessions…" : "No sessions yet"}</strong>
                <p>{hasActiveSessionFilter ? "Try a different agent, status, session ID, or path." : "Start an agent session in a configured source directory. New sessions appear here automatically."}</p>
                {hasActiveSessionFilter && (
                  <button
                    type="button"
                    className="load-more"
                    onClick={() => {
                      setQuery("");
                      setSessionStatusFilter("all");
                      setSessionAgentFilter("");
                    }}
                  >
                    Clear search
                  </button>
                )}
              </div>
            )}
          </div>
          {selectedTraceSummary && (
            <div className="session-composer" data-composer-trace-id={selectedTraceSummary.id}>
              <div className="trace-input-row">
                <input
                  ref={composerInputRef}
                  type="text"
                  className="trace-input-field mono"
                  value={traceInputByTraceId[selectedTraceSummary.id] ?? ""}
                  placeholder={`Continue${selectedTraceSummary.projectName ? ` (${selectedTraceSummary.projectName})` : ""}`}
                  aria-label="Send input to session"
                  title="Send input to selected session"
                  disabled={sendingInputTraceIds.has(selectedTraceSummary.id)}
                  onChange={(event) => setTraceInput(selectedTraceSummary.id, event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    void sendTraceInput(selectedTraceSummary.id, event.currentTarget.value);
                  }}
                />
                <button
                  type="button"
                  className={`trace-input-send-button mono ${sendingInputTraceIds.has(selectedTraceSummary.id) ? "pending" : ""}`}
                  onClick={() => {
                    void sendTraceInput(
                      selectedTraceSummary.id,
                      composerInputRef.current?.value ?? traceInputByTraceId[selectedTraceSummary.id] ?? "",
                    );
                  }}
                  aria-label={sendingInputTraceIds.has(selectedTraceSummary.id) ? "Sending session input" : "Send session input"}
                  title={sendingInputTraceIds.has(selectedTraceSummary.id) ? "Sending session input..." : "Send session input"}
                  disabled={sendingInputTraceIds.has(selectedTraceSummary.id)}
                >
                  {sendingInputTraceIds.has(selectedTraceSummary.id) ? "..." : "send"}
                </button>
              </div>
              {inputErrorByTraceId[selectedTraceSummary.id] && (
                <div className="trace-input-error mono" role="status">
                  {inputErrorByTraceId[selectedTraceSummary.id]}
                </div>
              )}
            </div>
          )}
        </section>

        <TraceTree
          key={selectedId}
          sessionSummary={page?.summary ?? selectedTraceSummary}
          parentTrace={selectedParentTrace}
          rootMasterTrace={selectedRootMasterTrace}
          subagents={selectedDirectSubagents}
          onSelectTrace={setSelectedId}
          events={visibleTimelineEvents}
          measurements={timelineMeasurements}
          selectedEventId={selectedEventId}
          onSelectEvent={jumpToEvent}
        />

        <section className="panel toc-panel">
          <div className="panel-head toc-head">
            <div className="toc-head-top">
              <h2>Timeline TOC</h2>
              <div className="toc-head-actions">
                <button
                  type="button"
                  className="toc-details-button"
                  title="Open session summary cards and full event feed"
                  onClick={() => {
                    setInspectorStep(null);
                    setDetailsModalOpen(true);
                    if (!inspectorDialogRef.current?.open) inspectorDialogRef.current?.showModal();
                  }}
                >
                  Details
                </button>
                <button
                  type="button"
                  className="sort-toggle sort-icon"
                  title={`Order: ${timelineSortDirection === "latest-first" ? "latest to first" : "first to latest"}. Click to reverse.`}
                  aria-label={`Timeline order: ${timelineSortDirection === "latest-first" ? "latest to first" : "first to latest"}`}
                  onClick={() =>
                    setTimelineSortDirection((prev) => (prev === "latest-first" ? "first-latest" : "latest-first"))
                  }
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d={timelineSortDirection === "latest-first" ? "M7 4v16m-4-4 4 4 4-4M14 5h7M14 10h5M14 15h3" : "M7 20V4m-4 4 4-4 4 4M14 5h3M14 10h5M14 15h7"} /></svg>
                </button>
              </div>
            </div>
            <input
              className="search"
              aria-label="Filter timeline events"
              placeholder="Filter by kind/text"
              value={tocQuery}
              onChange={(event) => setTocQuery(event.target.value)}
            />
            <div className="toc-controls detail-controls">
              {!inspectorStep && !detailsModalOpen && eventKindFilterControl}
              {!detailsModalOpen && (
                <label className="mono checkbox">
                  <input type="checkbox" checked={autoFollow} onChange={(event) => setAutoFollow(event.target.checked)} />
                  auto follow
                </label>
              )}
              {hasInspectorSummary && (
                <button type="button" className="mono inspector-summary-button" onClick={openSelectedTraceSummary}>
                  View summary
                </button>
              )}
              {!detailsModalOpen && inspectorPendingAppendCount > 0 && (
                <button type="button" className="mono inspector-resume-follow-button" onClick={resumeInspectorFollow}>
                  {`Jump to latest · ${inspectorPendingAppendCount} new`}
                </button>
              )}
            </div>
          </div>
          <div
            className="toc-scroll"
            onScroll={(event: UIEvent<HTMLDivElement>) => maybeGrowTimelineRenderWindow(event.currentTarget)}
          >
            {renderedTocRows.map((row) => {
              const isActive = row.eventId === selectedEventId;
              const event = pageEventById.get(row.eventId);
              const snippet = extractTocSnippet(row, event);
              const hasError = Boolean(event?.hasError);
              const isTurn = row.eventKind === "user";
              const rowTooltip = [
                `#${row.index} · ${row.eventKind}${row.toolType ? ` · ${row.toolType}` : ""}${hasError ? " · Error" : ""}`,
                snippet || row.label,
              ]
                .filter(Boolean)
                .join("\n");
              return (
                <button
                  key={row.eventId}
                  className={`toc-row ${isActive ? "active" : ""} ${isTurn ? "toc-row-turn" : ""} ${hasError ? "has-error" : ""} ${enteringEventIds.has(row.eventId) ? "toc-row-enter" : ""}`}
                  title={rowTooltip}
                  onClick={() => jumpToEvent(row.eventId)}
                  ref={bindTocRowRef(row.eventId)}
                >
                  <span className={`toc-dot kind-${kindClassSuffix(row.colorKey)}`} />
                  <span className="mono toc-index">{`#${row.index}`}</span>
                  <span className={classForKind(row.eventKind)}>{row.eventKind}</span>
                  {row.toolType && <span className="kind kind-tool-type">{row.toolType}</span>}
                  {snippet && <span className="toc-snippet">{snippet}</span>}
                  <span className="mono toc-timestamp">{fmtTimeAgo(row.timestampMs, clockNowMs)}</span>
                </button>
              );
            })}
            {renderedTocRows.length < tocRows.length && (
              <button type="button" className="load-more mono" onClick={growTimelineRenderWindow}>
                {`Load ${Math.min(TIMELINE_EVENT_RENDER_STEP, tocRows.length - renderedTocRows.length)} more`}
              </button>
            )}
            {tocRows.length === 0 && <div className="empty">No timeline rows</div>}
          </div>
        </section>

        <dialog
          className="inspector-drawer"
          ref={inspectorDialogRef}
          aria-labelledby="inspector-title"
          onClose={() => {
            inspectorRefreshRequestRef.current++;
            setInspectorStep(null);
            setInspectorPage(null);
            setDetailsModalOpen(false);
            setExpandedEventIds((prev) => (prev.size > 0 ? new Set() : prev));
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) event.currentTarget.close();
          }}
        >
        {inspectorStep ? <section className="inspector-explorer">
          <div className="inspector-drawer-bar">
            <div><strong id="inspector-title">Trace Inspector</strong><span className="inspector-session-label">{selectedTraceLabel}</span></div>
            <div className="inspector-drawer-bar-actions">
              <span className="inspector-kbd-hint mono" aria-hidden="true">↑/↓ or j/k step · Esc close</span>
              <button type="button" autoFocus aria-label="Close trace inspector" onClick={() => { setInspectorStep(null); inspectorDialogRef.current?.close(); }}>Close <span aria-hidden="true">×</span></button>
            </div>
          </div>
          <div className="inspector-session-summary">
            {eventKindFilterControl}
            <span className="inspector-snapshot-label">Session snapshot</span>
            <span>{formatCompactNumber(inspectorPage?.summary.tokenTotals?.totalTokens)} session tokens</span>
            <span>{formatUsd(inspectorPage?.summary.costEstimateUsd)} estimated cost</span>
            <span>{inspectorPage?.summary.eventCount ?? 0} events</span>
            <button type="button" onClick={() => {
              const latest = inspectorVisibleEvents.at(-1);
              if (latest) jumpToEvent(latest.eventId);
            }}>Go to latest</button>
          </div>
          {inspectorRefreshError && <p className="inspector-refresh-error" role="alert">{inspectorRefreshError}</p>}
          <div className="inspector-explorer-panes">
            <TraceTree
              key={selectedId}
              keyboardNavigation="active"
              initialExpansion="reveal_selected"
              parentTrace={selectedParentTrace}
              rootMasterTrace={selectedRootMasterTrace}
              subagents={selectedDirectSubagents}
              onSelectTrace={setSelectedId}
              headerActions={<button type="button" className="trace-tree-refresh" aria-label="Refresh events" title={inspectorRefreshing ? "Refreshing events…" : "Refresh events"} aria-busy={inspectorRefreshing} disabled={inspectorRefreshing} onClick={() => void refreshInspector()}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5M6.1 7a7 7 0 0 1 11.6-1L20 9M4 15l2.3 3A7 7 0 0 0 17.9 17" /></svg></button>}
              events={inspectorVisibleEvents}
              measurements={inspectorMeasurements}
              selectedEventId={inspectorStep.event.eventId}
              onSelectEvent={jumpToEvent}
            />
            <InspectorStep key={inspectorStep.event.eventId} group={inspectorStep} details={expandedEventById} loading={[inspectorStep.event, inspectorStep.call, inspectorStep.result].some(item => item && loadingExpandedEventIds.has(item.eventId))} error={[inspectorStep.event, inspectorStep.call, inspectorStep.result].map(item => item ? expandedEventErrorById[item.eventId] : "").filter(Boolean).join(" · ")} measurement={inspectorMeasurements.get(inspectorStep.event.eventId)} groupMeasurement={inspectorGroupMeasurement?.measurement} usageScope={inspectorGroupMeasurement?.scope ?? "group"} groupUsage={inspectorGroupMeasurement?.usage} />
          </div>
        </section> : (
        <section className="panel detail-panel">
            <div className="inspector-drawer-bar">
              <span>Session details</span>
              <button type="button" autoFocus aria-label="Close trace inspector" onClick={() => inspectorDialogRef.current?.close()}>Close <span aria-hidden="true">×</span></button>
            </div>
            <div className="panel-head detail-head">
              <div
                key={`detail-head-pulse-${selectedTraceSummary?.id ?? "none"}-${selectedTracePulseSeq}`}
                className={`detail-head-title-block ${selectedTracePulseSeq > 0 ? "pulse" : ""}`}
              >
                <h2 id="inspector-title">Trace Inspector</h2>
                <div className="detail-head-meta mono" title={selectedTraceLabel || undefined}>
                  {selectedTraceSummary ? `${selectedTraceLabel} · ${selectedTraceMeta}` : selectedTraceMeta}
                </div>
              </div>
              {detailsModalOpen && (
                <div className="detail-controls">
                  {eventKindFilterControl}
                  <label className="mono checkbox">
                    <input type="checkbox" checked={autoFollow} onChange={(event) => setAutoFollow(event.target.checked)} />
                    auto follow
                  </label>
                  {inspectorPendingAppendCount > 0 && (
                    <button type="button" className="mono inspector-resume-follow-button" onClick={resumeInspectorFollow}>
                      {`Jump to latest · ${inspectorPendingAppendCount} new`}
                    </button>
                  )}
                </div>
              )}
            </div>

            {page ? (
              <>
                <section
                  className="detail-summary-cards inspector-usage-cards"
                  aria-label="trace inspector summary cards"
                >
                  <article className="detail-summary-card">
                    <div className="detail-summary-head">
                      <div className="detail-summary-title">estimated cost</div>
                      <div className="detail-summary-value">{formatUsd(page.summary.costEstimateUsd)}</div>
                    </div>
                    <div className="detail-summary-note">USD · session estimate</div>
                  </article>
                  <article className="detail-summary-card">
                    <div className="detail-summary-head">
                      <div className="detail-summary-title">tokens</div>
                      <div className="detail-summary-value">{formatCompactNumber(page.summary.tokenTotals?.totalTokens)}</div>
                    </div>
                    <div className="detail-summary-sub">Input {formatCompactNumber(page.summary.tokenTotals?.inputTokens)} · Output {formatCompactNumber(page.summary.tokenTotals?.outputTokens)}</div>
                    <div className="detail-summary-note">Cumulative session usage</div>
                  </article>
                  <article className="detail-summary-card">
                    <div className="detail-summary-head">
                      <div className="detail-summary-title">cache tokens</div>
                      <div className="detail-summary-value">{formatCompactNumber(page.summary.tokenTotals ? page.summary.tokenTotals.cachedReadTokens + page.summary.tokenTotals.cachedCreateTokens : null)}</div>
                    </div>
                    <div className="detail-summary-sub">Read {formatCompactNumber(page.summary.tokenTotals?.cachedReadTokens)} · Written {formatCompactNumber(page.summary.tokenTotals?.cachedCreateTokens)}</div>
                  </article>
                  <article className="detail-summary-card">
                    <div className="detail-summary-head">
                      <div className="detail-summary-title">context</div>
                      <div className="detail-summary-value">{formatPercent(page.summary.contextWindowPct)}</div>
                    </div>
                    <div className="detail-summary-note">Current context occupancy</div>
                    {typeof page.summary.contextWindowPct === "number" && Number.isFinite(page.summary.contextWindowPct) && (
                      <progress className="inspector-context-meter" aria-label="Current context occupancy" max={100} value={Math.max(0, Math.min(100, page.summary.contextWindowPct))} />
                    )}
                  </article>
                  <article className="detail-summary-card">
                    <div className="detail-summary-head mono">
                      <div className="detail-summary-title">models</div>
                      <div className="detail-summary-value">{`${page.summary.modelTokenSharesTop?.length ?? 0} shown`}</div>
                    </div>
                    {(page.summary.modelTokenSharesTop ?? []).slice(0, 3).map((row) => (
                      <div key={`${row.model}-${row.tokens}`} className="detail-summary-sub mono" title={row.model}>
                        {`${row.model} ${formatPercent(row.percent, 1)}`}
                      </div>
                    ))}
                    {page.summary.modelTokenSharesEstimated && <div className="detail-summary-note mono">estimated</div>}
                  </article>
                  <article className="detail-summary-card">
                    <div className="detail-summary-head mono">
                      <div className="detail-summary-title">tool calls</div>
                      <div className="detail-summary-value">{formatCompactNumber(toolCallCountTotal)}</div>
                    </div>
                    {toolCallTypeCountRows.length > 0 ? (
                      toolCallTypeCountRows.map((row, rowIndex) => (
                        <div
                          key={`tool-count-row-${rowIndex}`}
                          className="detail-summary-sub mono"
                          title={row.map((entry) => entry.toolType).join(", ")}
                        >
                          {row.map((entry) => `${entry.toolType} ${formatCompactNumber(entry.count)}`).join(" · ")}
                        </div>
                      ))
                    ) : (
                      <div className="detail-summary-sub mono">types -</div>
                    )}
                    <div className="detail-summary-note">From loaded event types</div>
                    {hiddenToolCallTypeCount > 0 && (
                      <div className="detail-summary-note mono">{`+${hiddenToolCallTypeCount} more types`}</div>
                    )}
                  </article>
                  {page.summary.compactionCount > 0 && (
                    <article className="detail-summary-card">
                      <div className="detail-summary-head mono">
                        <div className="detail-summary-title">compaction</div>
                        <div className="detail-summary-value">{formatCompactNumber(page.summary.compactionCount)}</div>
                      </div>
                      <div className="detail-summary-sub mono">{`last ${fmtTime(page.summary.lastCompactionTs)}`}</div>
                      <div className="detail-summary-sub mono">
                        {page.summary.lastCompactionTs ? fmtTimeAgo(page.summary.lastCompactionTs, clockNowMs) : "not observed"}
                      </div>
                    </article>
                  )}
                </section>

                <div
                  className="events-scroll"
                  ref={eventsScrollRef}
                  onScroll={(event: UIEvent<HTMLDivElement>) => handleEventsScroll(event.currentTarget)}
                >
                  {inspectorGroups.map(({ event, call, result }) => {
                    const groupEvents = call && result ? [call, result] : [event];
                    const eventIds = groupEvents.map((entry) => entry.eventId);
                    const expanded = eventIds.some((id) => expandedEventIds.has(id));
                    const groupHasError = groupEvents.some((entry) => entry.hasError);
                    const agentBadges = buildAgentBadges(expandedEventById[event.eventId] ?? event);
                    return (
                      <article
                        key={event.eventId}
                        id={domIdForEvent(event.eventId)}
                        className={`${eventCardClass(call ? "tool_use" : event.eventKind)} ${groupHasError ? "has-error" : ""} ${eventIds.includes(selectedEventId) ? "selected" : ""} ${eventIds.some((id) => enteringEventIds.has(id)) ? "event-card-enter" : ""}`}
                      >
                        {groupEvents.filter((entry) => entry.eventId !== event.eventId).map((entry) => (
                          <span key={entry.eventId} id={domIdForEvent(entry.eventId)} className="event-anchor" />
                        ))}
                        <button className="expand-btn" aria-expanded={expanded} onClick={() => toggleExpanded(eventIds)}>
                          {expanded ? "Hide details" : "Show details"}
                        </button>
                        <div className="event-top mono">
                          <span>{`#${event.index}`}</span>
                          <span className={classForKind(event.eventKind)}>{call ? "tool operation" : event.eventKind}</span>
                          {(call?.toolType || event.toolType) && <span className="kind kind-tool-type">{call?.toolType || event.toolType}</span>}
                          <span>{fmtTime(event.timestampMs)}</span>
                          {groupHasError && <span className="event-error-label">Error</span>}
                        </div>
                        <InspectorEventContent
                          event={expandedEventById[event.eventId] ?? event}
                          call={call ? expandedEventById[call.eventId] ?? call : undefined}
                          result={result ? expandedEventById[result.eventId] ?? result : undefined}
                          expanded={expanded}
                          loading={eventIds.some((id) => loadingExpandedEventIds.has(id))}
                          error={eventIds.map((id) => expandedEventErrorById[id]).filter(Boolean).join(" · ")}
                        />
                        {agentBadges.length > 0 && <div className="event-agent-badges mono">
                          {agentBadges.map((badge) => <span key={badge} className="event-agent-badge">{badge}</span>)}
                        </div>}
                      </article>
                    );
                  })}
                  {renderedTimelineEvents.length < timelineEvents.length && (
                    <button type="button" className="load-more mono" onClick={growTimelineRenderWindow}>
                      {`Load ${Math.min(TIMELINE_EVENT_RENDER_STEP, timelineEvents.length - renderedTimelineEvents.length)} more`}
                    </button>
                  )}
                </div>
              </>
            ) : (
              <div className="empty workspace-empty"><strong>Your session, step by step</strong><p>Pick a session to inspect its messages, tool calls, token usage, and estimated cost.</p></div>
            )}
        </section>
        )}
        </dialog>
      </div>
    </>
      ) : activeView === "activity" ? (
        <ActivityView
          startup={startup}
          traceAgentById={traceAgentById}
          traceTokenTotalsById={traceTokenTotalsById}
          traceParentById={traceParentById}
          traceLabelById={traceLabelById}
          selectedHeatmapMetric={selectedHeatmapMetric}
          selectedHeatmapColor={selectedHeatmapColor}
          onSelectHeatmapMetric={setSelectedHeatmapMetric}
          onSelectHeatmapColor={setSelectedHeatmapColor}
          onInspectTrace={(traceId) => {
            setSelectedId(traceId);
            setActiveView("inspector");
          }}
        />
      ) : activeView === "summaries" ? (
        <SummariesView
          selectedTraceId={summariesSelectedTraceId}
          onInspectTrace={(traceId) => {
            setSelectedId(traceId);
            setActiveView("inspector");
          }}
        />
      ) : (
        <AnalysisView
          onInspectTrace={(traceId) => {
            setSelectedId(traceId);
            setActiveView("inspector");
          }}
        />
      )}
    </main>
  );
}
