import { EventEmitter } from "node:events";
import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import type {
  ActivityHydrationProgress,
  ActivityBinsMode,
  AgentKind,
  AppConfig,
  EventKind,
  IndexStartupStatus,
  IndexPerformanceStats,
  NamedCount,
  NormalizedEvent,
  OverviewStats,
  ResidentTier,
  SessionActivityStatus,
  SessionDetail,
  StreamEnvelope,
  TraceEventPayloadMode,
  TracePage,
  TraceTocItem,
  TraceSummary,
} from "@agentlens/contracts";
import {
  discoverTraceFiles,
  hasPathSegment,
  isAntigravityTranscriptFullPath,
  isGeminiSessionLogPath,
  isInternalAgentLensTracePath,
  sessionLogDirectoryOwners,
  type DiscoveredTraceFile,
} from "./discovery.js";
import { ParserRegistry } from "./parsers/index.js";
import { loadPricedConfig } from "./pricingCache.js";
import {
  attachEventTokenUsage,
  attachSingleEventTokenUsage,
  collectUsageCheckpointEventIds,
  deriveSessionMetrics,
  type SessionMetrics,
  type SessionUsagePoint,
} from "./metrics.js";
import { redactEvents, redactText } from "./redaction.js";
import { inferSessionNaming, lookupAntigravitySummaryMeta } from "./sessionNaming.js";
import { inferSubagentLink, resolveParentTraceLinks } from "./subagentLink.js";
import {
  DEFAULT_MAX_WATCHED_SAKANA_DIRS,
  SAKANA_FAILURE_COOLDOWN_MS,
  getSakanaStoreStamp,
  isSafeSakanaSessionDir,
  isSafeSakanaTranscriptFile,
  isSakanaDbPath,
  isSakanaEventsSidecarPath,
  isSakanaSessionTranscriptPath,
  lookupSakanaSessionMeta,
  normalizeSakanaStoreHome,
  readSakanaSessionDirs,
  readSakanaSessions,
  readSakanaSessionsWithStatus,
  resolveSakanaDbPath,
  resolveSakanaHome,
  statSafeSakanaTranscriptFile,
} from "./sakanaStore.js";
import {
  createTraceWatcher,
  defaultTraceWatchStrategy,
  dropNestedRoots,
  type TraceWatcher,
  type TraceWatcherOptions,
  type TraceWatchStrategy,
} from "./traceWatcher.js";
import { asRecord, asString, expandHome, nowMs, stableId } from "./utils.js";

const EVENT_KIND_KEYS: EventKind[] = [
  "system",
  "assistant",
  "user",
  "tool_use",
  "tool_result",
  "reasoning",
  "compaction",
  "meta",
];

const WAITING_INPUT_PATTERN =
  /\b(?:await(?:ing)?\s+(?:user|input)|waiting\s+for\s+(?:user|input|approval)|user\s+input\s+required|needs?\s+user\s+input|permission\s+required|approval\s+required|confirm(?:ation)?\s+(?:required|needed)|press\s+enter\s+to\s+continue)\b/i;
const WAITING_PROMPT_PATTERN =
  /\b(?:do\s+you\s+want(?:\s+me)?|would\s+you\s+like(?:\s+me)?|should\s+i\b|can\s+you\s+confirm|please\s+confirm|let\s+me\s+know\s+if\s+you(?:'d)?\s+like|which\s+(?:option|approach)|choose\s+(?:one|an?\s+option)|pick\s+(?:one|an?\s+option)|approve(?:\s+this)?|permission\s+to)\b/i;
const ACTIVITY_BIN_COUNT = 12;
const ACTIVE_IDLE_GAP_MS = 20 * 60_000;
const MATERIALIZED_TTL_MS = 5 * 60_000;
const DIRTY_BATCH_LIMIT = 64;
const DIRTY_REFRESH_DELAY_MS = 25;
const WATCH_WRITE_STABILITY_MIN_MS = 35;
const WATCH_WRITE_STABILITY_MAX_MS = 75;
const STARTUP_RECENT_TRACE_LIMIT = 120;
const BACKGROUND_HYDRATE_BATCH_SIZE = 25;
const BACKGROUND_HYDRATE_DELAY_MS = 25;
/** Shortest candidate hydrateMatching accepts, so a short id can't hydrate everything. */
const MIN_HYDRATE_MATCH_LENGTH = 8;

interface TraceEntry {
  file: DiscoveredTraceFile;
  summary: TraceSummary;
  residentEvents: NormalizedEvent[];
  cachedFullEvents: NormalizedEvent[] | null;
  cachedRawEvents: NormalizedEvent[] | null;
  activityArtifacts: SessionActivityArtifacts | null;
  usageArtifacts: SessionUsageArtifacts | null;
  pinnedMaterializedAtMs: number;
}

export interface TracePageOptions {
  limit?: number;
  before?: string;
  /** Live tail: events from this filtered-list position on (a previous page's liveCursor). */
  after?: string;
  includeMeta?: boolean;
  includeUsage?: boolean;
  eventPayload?: TraceEventPayloadMode;
}

export interface TraceIndexEvent {
  envelope: StreamEnvelope;
}

interface ActivityStatus {
  status: SessionActivityStatus;
  reason: string;
}

interface ActivityStatusOptions {
  events: NormalizedEvent[];
  unmatchedToolUses: number;
  updatedMs: number;
  nowMs: number;
  scanConfig: AppConfig["scan"];
}

interface ActivityBinsMeta {
  bins: number[];
  mode: ActivityBinsMode;
  binCount: number;
  windowMinutes?: number;
  binMinutes?: number;
}

interface SessionActivitySpan {
  startMs: number;
  endMs: number;
}

interface SessionActivityArtifacts {
  eventCount: number;
  eventTimestamps: number[];
  activeSegments: SessionActivitySpan[];
}

export interface SessionUsageArtifacts {
  eventCount: number;
  usagePoints: SessionUsagePoint[];
}

interface RefreshStats {
  parsedFileCount: number;
  dirtyPathCount: number;
  usedFullRefresh: boolean;
  hadFileMutations: boolean;
}

interface ParserCursorState {
  parsedSizeBytes: number;
  pendingText: string;
  parserName: string;
}

function createInitialStartupStatus(): IndexStartupStatus {
  return {
    phase: "cold",
    inspectorReady: false,
    fullReady: false,
    isPartial: false,
    discoveredTraceCount: 0,
    hydratedTraceCount: 0,
    startupError: "",
  };
}

function emptyEventKindCounts(): Record<EventKind, number> {
  return {
    system: 0,
    assistant: 0,
    user: 0,
    tool_use: 0,
    tool_result: 0,
    reasoning: 0,
    compaction: 0,
    meta: 0,
  };
}

function collectTimestampMs(events: ReadonlyArray<{ timestampMs: number | null }>): number[] {
  const timestamps: number[] = [];
  for (const event of events) {
    const timestampMs = event.timestampMs;
    if (timestampMs === null || !Number.isFinite(timestampMs) || timestampMs <= 0) continue;
    timestamps.push(timestampMs);
  }
  timestamps.sort((left, right) => left - right);
  return timestamps;
}

function buildActiveSegmentsFromEventTimestamps(eventTimestamps: number[]): SessionActivitySpan[] {
  if (eventTimestamps.length === 0) return [];
  const segments: SessionActivitySpan[] = [];
  let segmentStartMs = eventTimestamps[0] ?? 0;
  let previousTsMs = segmentStartMs;

  for (let index = 1; index < eventTimestamps.length; index += 1) {
    const nextTsMs = eventTimestamps[index] ?? previousTsMs;
    const gapMs = Math.max(0, nextTsMs - previousTsMs);
    if (gapMs > ACTIVE_IDLE_GAP_MS) {
      segments.push({ startMs: segmentStartMs, endMs: previousTsMs });
      segmentStartMs = nextTsMs;
    }
    previousTsMs = nextTsMs;
  }

  segments.push({ startMs: segmentStartMs, endMs: previousTsMs });
  return segments;
}

function buildSessionActivityArtifacts(events: NormalizedEvent[]): SessionActivityArtifacts {
  const eventTimestamps = collectTimestampMs(events);
  return {
    eventCount: events.length,
    eventTimestamps,
    activeSegments: buildActiveSegmentsFromEventTimestamps(eventTimestamps),
  };
}

function buildSessionUsageArtifactsFromPoints(
  eventCount: number,
  usagePoints: SessionUsagePoint[],
): SessionUsageArtifacts {
  return { eventCount, usagePoints };
}

function buildSessionUsageArtifacts(
  events: NormalizedEvent[],
  agent: AgentKind,
  config: AppConfig,
): SessionUsageArtifacts {
  return buildSessionUsageArtifactsFromPoints(events.length, deriveSessionMetrics(events, agent, config).usagePoints);
}

function compactActivityArtifacts(artifacts: SessionActivityArtifacts): SessionActivityArtifacts {
  if (artifacts.eventTimestamps.length === 0) return artifacts;
  return {
    eventCount: artifacts.eventCount,
    eventTimestamps: [],
    activeSegments: artifacts.activeSegments,
  };
}

function normalizeActivityCounts(counts: number[]): number[] {
  let maxCount = 0;
  for (const count of counts) {
    if (count > maxCount) maxCount = count;
  }
  if (maxCount <= 0) return counts.map(() => 0);
  return counts.map((count) => count / maxCount);
}

function buildTimeActivityBins(timestampMsValues: number[]): ActivityBinsMeta | undefined {
  if (timestampMsValues.length < 2) return undefined;
  const firstTimestampMs = timestampMsValues[0] ?? 0;
  const lastTimestampMs = timestampMsValues[timestampMsValues.length - 1] ?? 0;
  const spanMs = lastTimestampMs - firstTimestampMs;
  if (spanMs <= 0) return undefined;

  const bins = Array.from({ length: ACTIVITY_BIN_COUNT }, () => 0);
  for (const timestampMs of timestampMsValues) {
    const elapsedMs = timestampMs - firstTimestampMs;
    const rawBinIndex = Math.floor((elapsedMs / spanMs) * ACTIVITY_BIN_COUNT);
    const binIndex = Math.max(0, Math.min(ACTIVITY_BIN_COUNT - 1, rawBinIndex));
    bins[binIndex] = (bins[binIndex] ?? 0) + 1;
  }

  const windowMinutes = spanMs / 60_000;
  return {
    bins: normalizeActivityCounts(bins),
    mode: "time",
    binCount: ACTIVITY_BIN_COUNT,
    windowMinutes,
    binMinutes: windowMinutes / ACTIVITY_BIN_COUNT,
  };
}

function buildEventIndexActivityBins(events: NormalizedEvent[]): ActivityBinsMeta {
  const bins = Array.from({ length: ACTIVITY_BIN_COUNT }, () => 0);
  const totalEvents = events.length;

  for (let index = 0; index < totalEvents; index += 1) {
    const rawBinIndex = Math.floor((index / totalEvents) * ACTIVITY_BIN_COUNT);
    const binIndex = Math.max(0, Math.min(ACTIVITY_BIN_COUNT - 1, rawBinIndex));
    bins[binIndex] = (bins[binIndex] ?? 0) + 1;
  }

  return {
    bins: normalizeActivityCounts(bins),
    mode: "event_index",
    binCount: ACTIVITY_BIN_COUNT,
  };
}

function buildActivityBins(events: NormalizedEvent[]): ActivityBinsMeta {
  const timestampMsValues: number[] = [];
  for (const event of events) {
    const timestampMs = event.timestampMs;
    if (timestampMs === null || timestampMs <= 0) continue;
    timestampMsValues.push(timestampMs);
  }
  return buildTimeActivityBins(timestampMsValues) ?? buildEventIndexActivityBins(events);
}

function numericMetaEqual(left: number | undefined, right: number | undefined): boolean {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  return Math.abs(left - right) <= 1e-9;
}

function activityBinsEqual(left: number[] | undefined, right: number[]): boolean {
  if (!left || left.length !== right.length) return false;
  for (let idx = 0; idx < right.length; idx += 1) {
    const lhs = left[idx];
    const rhs = right[idx] ?? 0;
    if (lhs === undefined || Math.abs(lhs - rhs) > 1e-9) return false;
  }
  return true;
}

function normalizeMarkerText(value: unknown): string {
  return asString(value)
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, " ");
}

function isStructuredWaitingValue(value: unknown): boolean {
  const normalized = normalizeMarkerText(value);
  if (!normalized) return false;

  if (normalized === "waiting") return true;
  if (normalized.includes("awaiting") && (normalized.includes("user") || normalized.includes("input"))) return true;
  if (normalized.includes("waiting for") && (normalized.includes("user") || normalized.includes("input"))) return true;
  if ((normalized.includes("needs") || normalized.includes("requires")) && normalized.includes("input")) return true;
  if (normalized.includes("approval required") || normalized.includes("permission required")) return true;
  if (normalized.includes("confirmation required") || normalized.includes("confirmation needed")) return true;
  if (normalized.includes("press enter to continue")) return true;
  return false;
}

function hasStructuredWaitingSignal(event: NormalizedEvent): boolean {
  const raw = asRecord(event.raw);
  const payload = asRecord(raw.payload);
  const part = asRecord(raw.part);
  const partState = asRecord(part.state);
  const message = asRecord(raw.message);

  const candidates: unknown[] = [
    event.rawType,
    raw.type,
    raw.subtype,
    raw.status,
    raw.state,
    raw.phase,
    raw.reason,
    payload.type,
    payload.subtype,
    payload.status,
    payload.state,
    payload.phase,
    payload.reason,
    part.type,
    part.status,
    part.state,
    part.phase,
    part.reason,
    partState.status,
    partState.state,
    partState.phase,
    partState.reason,
    message.status,
    message.state,
    message.phase,
  ];

  return candidates.some((value) => isStructuredWaitingValue(value));
}

function hasTextWaitingSignal(event: NormalizedEvent): boolean {
  const latestText = [
    event.rawType,
    event.preview,
    ...event.textBlocks,
    event.toolArgsText,
    event.toolResultText,
  ].join(" ");
  return WAITING_INPUT_PATTERN.test(latestText) || WAITING_PROMPT_PATTERN.test(latestText);
}

function isWaitResolutionEvent(event: NormalizedEvent): boolean {
  return event.eventKind === "user" || event.eventKind === "tool_use" || event.eventKind === "tool_result";
}

function isPassiveActivityEvent(event: NormalizedEvent): boolean {
  const raw = asRecord(event.raw);
  const payload = asRecord(raw.payload);
  const part = asRecord(raw.part);
  const rawType = normalizeMarkerText(event.rawType || raw.type);
  const payloadType = normalizeMarkerText(payload.type);
  const partType = normalizeMarkerText(part.type);

  if (rawType === "api request" || payloadType === "task started") return false;
  if (rawType === "token count" || payloadType === "token count") return true;
  if (rawType === "token usage" || rawType === "middleware" || rawType === "queue" || rawType === "accepted") return true;
  if (rawType === "last prompt" || rawType === "ai title" || rawType === "custom title" || rawType === "permission mode") return true;
  if (rawType === "turn duration" || rawType === "stop hook summary" || rawType === "away summary") return true;
  if (rawType === "mode" || rawType === "session owner" || rawType === "atis latch" || rawType === "cost state" || rawType === "continued in") return true;
  if (rawType === "attachment" || rawType === "file history snapshot" || rawType === "queue operation") return true;
  if (rawType === "model change" || rawType === "thinking level change") return true;
  if (rawType === "info" || rawType === "session" || rawType === "session meta" || rawType === "session diff meta") return true;
  if (partType === "snapshot" || partType === "patch" || partType === "file") return true;
  if (Object.prototype.hasOwnProperty.call(raw, "$set")) return true;
  if (event.eventKind === "system" && event.textBlocks.length === 0) return true;
  if (event.eventKind === "meta" && !payloadType && !partType && event.textBlocks.length === 0) return true;
  return false;
}

function findPendingWaitSignalEvent(events: NormalizedEvent[]): NormalizedEvent | undefined {
  for (let idx = events.length - 1; idx >= 0; idx -= 1) {
    const event = events[idx];
    if (!event) continue;
    if (isWaitResolutionEvent(event)) return undefined;
    if (hasStructuredWaitingSignal(event) || hasTextWaitingSignal(event)) return event;
    if (isPassiveActivityEvent(event)) continue;
    if (event.eventKind === "assistant" && event.textBlocks.length > 0) return undefined;
  }
  return undefined;
}

function parseJsonRecord(value: string): Record<string, unknown> {
  try {
    return asRecord(JSON.parse(value) as unknown);
  } catch {
    return {};
  }
}

function hasFinalAnswerMarker(event: NormalizedEvent): boolean {
  const raw = asRecord(event.raw);
  const message = asRecord(raw.message);
  const part = asRecord(raw.part);
  const partMetadata = asRecord(part.metadata);
  const partOpenaiMetadata = asRecord(partMetadata.openai);
  if (normalizeMarkerText(partMetadata.phase) === "final answer") return true;
  if (normalizeMarkerText(partOpenaiMetadata.phase) === "final answer") return true;

  for (const item of Array.isArray(message.content) ? message.content : []) {
    const itemRecord = asRecord(item);
    if (normalizeMarkerText(itemRecord.phase) === "final answer") return true;
    const signature = asString(itemRecord.textSignature);
    if (signature && normalizeMarkerText(parseJsonRecord(signature).phase) === "final answer") return true;
  }

  return false;
}

function isTerminalDoneEvent(event: NormalizedEvent): boolean {
  const raw = asRecord(event.raw);
  const payload = asRecord(raw.payload);
  const message = asRecord(raw.message);
  const part = asRecord(raw.part);
  const rawType = normalizeMarkerText(raw.type || event.rawType);
  const eventRawType = normalizeMarkerText(event.rawType);
  const payloadType = normalizeMarkerText(payload.type);
  const messageStopReason = normalizeMarkerText(message.stop_reason || message.stopReason || raw.stop_reason || raw.stopReason);
  const partType = normalizeMarkerText(part.type);
  const partReason = normalizeMarkerText(part.reason);

  if (payloadType === "task complete") return true;
  if (rawType === "turn failed" || eventRawType === "turn failed") return true;
  if (rawType === "assistant" && messageStopReason === "end turn") return true;
  if (event.eventKind === "assistant" && messageStopReason === "stop") return true;
  if (partType === "step finish" && partReason === "stop") return true;
  if (hasFinalAnswerMarker(event)) return true;
  if (
    event.eventKind === "assistant" &&
    eventRawType === "planner response" &&
    event.textBlocks.length > 0 &&
    normalizeMarkerText(raw.status) === "done" &&
    (!Array.isArray(raw.tool_calls) || raw.tool_calls.length === 0)
  ) {
    return true;
  }
  if (
    event.eventKind === "assistant" &&
    (rawType === "gemini" ||
      rawType === "model" ||
      rawType === "cursor jsonl assistant" ||
      rawType === "cursor assistant" ||
      eventRawType === "sakana assistant") &&
    event.textBlocks.length > 0
  ) {
    return true;
  }

  return false;
}

const USER_INTERRUPT_PATTERN = /\[Request interrupted by user[^\]]*\]/i;

function isUserInterruptEvent(event: NormalizedEvent): boolean {
  const raw = asRecord(event.raw);
  const payload = asRecord(raw.payload);
  const rawType = normalizeMarkerText(event.rawType || raw.type);
  const payloadType = normalizeMarkerText(payload.type);
  if (rawType === "turn aborted" || payloadType === "turn aborted") return true;
  if (rawType === "interrupted" || payloadType === "interrupted") return true;
  const text = [event.preview, ...event.textBlocks, event.toolResultText].join(" ");
  return USER_INTERRUPT_PATTERN.test(text);
}

function hasPendingModelResponse(events: NormalizedEvent[]): boolean {
  for (let idx = events.length - 1; idx >= 0; idx -= 1) {
    const event = events[idx];
    if (!event) continue;
    const raw = asRecord(event.raw);
    const payload = asRecord(raw.payload);
    const rawType = normalizeMarkerText(event.rawType || raw.type);
    const payloadType = normalizeMarkerText(payload.type);

    if (rawType === "api request" || payloadType === "task started") return true;
    if (isPassiveActivityEvent(event)) continue;
    if (rawType === "history entry") return false;
    if (isUserInterruptEvent(event)) return false;

    if (
      event.eventKind === "user" ||
      event.eventKind === "tool_result" ||
      event.eventKind === "reasoning" ||
      event.eventKind === "compaction"
    ) {
      return true;
    }
    return false;
  }
  return false;
}

function findLatestTerminalDoneEvent(events: NormalizedEvent[]): NormalizedEvent | undefined {
  for (let idx = events.length - 1; idx >= 0; idx -= 1) {
    const event = events[idx];
    if (!event) continue;
    if (isTerminalDoneEvent(event)) return event;
    if (isPassiveActivityEvent(event)) continue;
    return undefined;
  }
  return undefined;
}

function applyFreshnessTtl(
  activity: ActivityStatus,
  updatedMs: number,
  nowMsValue: number,
  scanConfig: AppConfig["scan"],
  ttlOverrideMs?: number,
): ActivityStatus {
  if (activity.status === "idle") return activity;
  if (updatedMs <= 0) return { status: "idle", reason: "stale_timeout" };

  const ageMs = Math.max(0, nowMsValue - updatedMs);
  const ttlMs =
    ttlOverrideMs !== undefined
      ? Math.max(0, ttlOverrideMs)
      : activity.status === "running"
        ? Math.max(0, scanConfig.statusRunningTtlMs)
        : Math.max(0, scanConfig.statusWaitingTtlMs);
  if (ageMs > ttlMs) {
    return { status: "idle", reason: "stale_timeout" };
  }
  return activity;
}

function deriveActivityStatus(options: ActivityStatusOptions): ActivityStatus {
  if (options.unmatchedToolUses > 0) {
    return applyFreshnessTtl(
      { status: "running", reason: "pending_tool_use_fresh" },
      options.updatedMs,
      options.nowMs,
      options.scanConfig,
      options.scanConfig.statusWaitingTtlMs,
    );
  }

  const pendingWaitSignalEvent = findPendingWaitSignalEvent(options.events);
  if (pendingWaitSignalEvent) {
    return applyFreshnessTtl(
      { status: "waiting_input", reason: "explicit_wait_marker_fresh" },
      options.updatedMs,
      options.nowMs,
      options.scanConfig,
    );
  }

  if (findLatestTerminalDoneEvent(options.events)) {
    return { status: "idle", reason: "terminal_done" };
  }

  if (hasPendingModelResponse(options.events)) {
    return applyFreshnessTtl(
      { status: "running", reason: "pending_model_response_fresh" },
      options.updatedMs,
      options.nowMs,
      options.scanConfig,
      options.scanConfig.statusWaitingTtlMs,
    );
  }

  if (options.updatedMs > 0) {
    const runningAgeMs = Math.max(0, options.nowMs - options.updatedMs);
    const runningTtlMs = Math.max(0, options.scanConfig.statusRunningTtlMs);
    if (runningAgeMs <= runningTtlMs) {
      return { status: "running", reason: "recent_activity_fresh" };
    }
  }

  return { status: "idle", reason: "no_active_signal" };
}

function lastActivityTimestampMs(summary: Pick<TraceSummary, "lastEventTs" | "mtimeMs">): number {
  return typeof summary.lastEventTs === "number" && Number.isFinite(summary.lastEventTs) && summary.lastEventTs > 0
    ? summary.lastEventTs
    : summary.mtimeMs;
}

function withDerivedActivityStatus(
  summary: TraceSummary,
  events: NormalizedEvent[],
  fileMtimeMs: number,
  scanConfig: AppConfig["scan"],
  nowMsValue: number,
): TraceSummary {
  const activityBinsMeta = buildActivityBins(events);
  const activityStatus = deriveActivityStatus({
    events,
    unmatchedToolUses: summary.unmatchedToolUses,
    updatedMs: lastActivityTimestampMs({ lastEventTs: summary.lastEventTs, mtimeMs: fileMtimeMs }),
    nowMs: nowMsValue,
    scanConfig,
  });
  const activityMetaUnchanged =
    summary.activityBinsMode === activityBinsMeta.mode &&
    summary.activityBinCount === activityBinsMeta.binCount &&
    numericMetaEqual(summary.activityWindowMinutes, activityBinsMeta.windowMinutes) &&
    numericMetaEqual(summary.activityBinMinutes, activityBinsMeta.binMinutes);
  const binsUnchanged = activityBinsEqual(summary.activityBins, activityBinsMeta.bins);
  if (
    summary.activityStatus === activityStatus.status &&
    summary.activityReason === activityStatus.reason &&
    binsUnchanged &&
    activityMetaUnchanged
  ) {
    return summary;
  }
  const { activityWindowMinutes: _prevWindowMinutes, activityBinMinutes: _prevBinMinutes, ...rest } = summary;
  return {
    ...rest,
    activityStatus: activityStatus.status,
    activityReason: activityStatus.reason,
    activityBins: activityBinsMeta.bins,
    activityBinsMode: activityBinsMeta.mode,
    activityBinCount: activityBinsMeta.binCount,
    ...(activityBinsMeta.windowMinutes !== undefined ? { activityWindowMinutes: activityBinsMeta.windowMinutes } : {}),
    ...(activityBinsMeta.binMinutes !== undefined ? { activityBinMinutes: activityBinsMeta.binMinutes } : {}),
  };
}

function withAgedActivityStatus(summary: TraceSummary, fileMtimeMs: number, scanConfig: AppConfig["scan"], nowMsValue: number): TraceSummary {
  if (summary.activityStatus === "idle") return summary;
  const updatedMs = lastActivityTimestampMs({ lastEventTs: summary.lastEventTs, mtimeMs: fileMtimeMs });
  if (updatedMs <= 0) {
    return { ...summary, activityStatus: "idle", activityReason: "stale_timeout" };
  }

  const ageMs = Math.max(0, nowMsValue - updatedMs);
  const runningTtlMs = Math.max(0, scanConfig.statusRunningTtlMs);
  const waitingTtlMs = Math.max(0, scanConfig.statusWaitingTtlMs);

  if (ageMs > waitingTtlMs) {
    return { ...summary, activityStatus: "idle", activityReason: "stale_timeout" };
  }
  if (summary.unmatchedToolUses > 0) {
    if (summary.activityStatus === "running" && summary.activityReason === "pending_tool_use_fresh") return summary;
    return { ...summary, activityStatus: "running", activityReason: "pending_tool_use_fresh" };
  }
  if (summary.activityStatus === "running" && summary.activityReason === "pending_model_response_fresh") {
    return summary;
  }
  if (summary.activityStatus === "running" && ageMs > runningTtlMs) {
    return { ...summary, activityStatus: "idle", activityReason: "stale_timeout" };
  }
  return summary;
}

function summarize(
  file: DiscoveredTraceFile,
  agent: TraceSummary["agent"],
  parser: string,
  sessionId: string,
  events: NormalizedEvent[],
  parseError: string,
  config: AppConfig,
  nowMsValue: number,
  precomputedMetrics?: SessionMetrics,
): TraceSummary {
  const eventKindCounts = emptyEventKindCounts();
  const topToolCounts = new Map<string, number>();
  let errorCount = 0;
  let toolUseCount = 0;
  let toolResultCount = 0;
  let compactionCount = 0;
  let lastCompactionTs: number | null = null;
  let firstEventTs: number | null = null;
  let lastEventTs: number | null = null;

  const toolUseIds = new Set<string>();
  const toolResultIds = new Set<string>();

  for (const event of events) {
    eventKindCounts[event.eventKind] += 1;
    if (event.hasError) errorCount += 1;
    if (event.eventKind === "tool_use") {
      toolUseCount += 1;
      const toolName = event.toolName || event.functionName;
      if (toolName) {
        topToolCounts.set(toolName, (topToolCounts.get(toolName) ?? 0) + 1);
      }
      if (event.toolUseId) toolUseIds.add(event.toolUseId);
    }
    if (event.eventKind === "tool_result") {
      toolResultCount += 1;
      if (event.toolUseId) toolResultIds.add(event.toolUseId);
    }
    if (event.eventKind === "compaction") {
      compactionCount += 1;
      if (event.timestampMs !== null) {
        lastCompactionTs = lastCompactionTs === null ? event.timestampMs : Math.max(lastCompactionTs, event.timestampMs);
      }
    }
    if (event.timestampMs !== null) {
      // Preserve file order semantics: start = first timestamped event in file, updated = last.
      firstEventTs ??= event.timestampMs;
      lastEventTs = event.timestampMs;
    }
  }

  let unmatchedToolUses = 0;
  for (const id of toolUseIds) {
    if (!toolResultIds.has(id)) unmatchedToolUses += 1;
  }

  let unmatchedToolResults = 0;
  for (const id of toolResultIds) {
    if (!toolUseIds.has(id)) unmatchedToolResults += 1;
  }

  const updatedMs = lastActivityTimestampMs({ lastEventTs, mtimeMs: file.mtimeMs });
  const activityStatus = deriveActivityStatus({
    events,
    unmatchedToolUses,
    updatedMs,
    nowMs: nowMsValue,
    scanConfig: config.scan,
  });
  const activityBinsMeta = buildActivityBins(events);
  const sessionMetrics = precomputedMetrics ?? deriveSessionMetrics(events, agent, config);
  const agMeta = agent === "antigravity" ? lookupAntigravitySummaryMeta(file.path, sessionId) : null;
  const subagentLink = inferSubagentLink({
    agent,
    path: file.path,
    sessionId,
    events,
    ...(agMeta?.parentId ? { antigravityParentId: agMeta.parentId } : {}),
    ...(agMeta?.agentName ? { antigravityAgentName: agMeta.agentName } : {}),
  });
  const sessionNaming = inferSessionNaming({
    agent,
    sourceProfile: file.sourceProfile,
    path: file.path,
    sessionId,
    events,
    ...(file.sakanaHome ? { sakanaHomes: [file.sakanaHome] } : {}),
    ...(subagentLink.subagentDescription ? { subagentDescription: subagentLink.subagentDescription } : {}),
    ...(agent === "antigravity" ? { antigravityMeta: agMeta } : {}),
  });
  const redactedCwd = sessionNaming.cwd ? redactText(sessionNaming.cwd, config.redaction) : "";
  const redactedProjectName = sessionNaming.projectName
    ? redactText(sessionNaming.projectName, config.redaction)
    : "";
  const redactedTitle = sessionNaming.title ? redactText(sessionNaming.title, config.redaction) : "";
  const redactedLatestPrompt = sessionNaming.latestUserPrompt
    ? redactText(sessionNaming.latestUserPrompt, config.redaction)
    : "";
  const redactedLastAction = sessionNaming.lastAction ? redactText(sessionNaming.lastAction, config.redaction) : "";
  const redactedSubagentRole = subagentLink.subagentRole
    ? redactText(subagentLink.subagentRole, config.redaction)
    : "";
  const topTools: NamedCount[] = Array.from(topToolCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 12)
    .map(([name, count]) => ({ name, count }));

  return {
    id: file.id,
    sourceProfile: file.sourceProfile,
    path: file.path,
    agent,
    parser,
    sessionId,
    ...(subagentLink.parentSessionId ? { parentSessionId: subagentLink.parentSessionId } : {}),
    ...(redactedSubagentRole ? { subagentRole: redactedSubagentRole } : {}),
    ...(subagentLink.parentToolUseId ? { parentToolUseId: subagentLink.parentToolUseId } : {}),
    ...(redactedCwd ? { cwd: redactedCwd } : {}),
    ...(redactedProjectName ? { projectName: redactedProjectName } : {}),
    ...(redactedTitle ? { title: redactedTitle } : {}),
    ...(redactedLatestPrompt ? { latestUserPrompt: redactedLatestPrompt } : {}),
    ...(redactedLastAction ? { lastAction: redactedLastAction } : {}),
    sizeBytes: file.sizeBytes,
    mtimeMs: file.mtimeMs,
    firstEventTs,
    lastEventTs,
    eventCount: events.length,
    parseable: parseError.length === 0,
    parseError,
    errorCount,
    toolUseCount,
    toolResultCount,
    compactionCount,
    lastCompactionTs,
    unmatchedToolUses,
    unmatchedToolResults,
    activityStatus: activityStatus.status,
    activityReason: activityStatus.reason,
    activityBins: activityBinsMeta.bins,
    activityBinsMode: activityBinsMeta.mode,
    activityBinCount: activityBinsMeta.binCount,
    ...(activityBinsMeta.windowMinutes !== undefined ? { activityWindowMinutes: activityBinsMeta.windowMinutes } : {}),
    ...(activityBinsMeta.binMinutes !== undefined ? { activityBinMinutes: activityBinsMeta.binMinutes } : {}),
    tokenTotals: sessionMetrics.tokenTotals,
    modelTokenSharesTop: sessionMetrics.modelTokenSharesTop,
    modelTokenSharesEstimated: sessionMetrics.modelTokenSharesEstimated,
    contextWindowPct: sessionMetrics.contextWindowPct,
    costEstimateUsd: sessionMetrics.costEstimateUsd,
    eventKindCounts,
    residentTier: "hot",
    isMaterialized: true,
    topTools,
  };
}

function sortSummaries(items: TraceSummary[]): TraceSummary[] {
  return [...items].sort(
    (a, b) =>
      lastActivityTimestampMs(b) - lastActivityTimestampMs(a) ||
      b.mtimeMs - a.mtimeMs ||
      a.path.localeCompare(b.path),
  );
}

function buildToc(events: NormalizedEvent[]): TraceTocItem[] {
  return events.map((event) => ({
    eventId: event.eventId,
    index: event.index,
    timestampMs: event.timestampMs,
    eventKind: event.eventKind,
    label: event.tocLabel || event.preview,
    colorKey: event.eventKind,
    toolType: event.toolType,
  }));
}

function compactTextField(value: string, maxLength = 240): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength)}...`;
}

function copyStringField(source: Record<string, unknown>, key: string, target: Record<string, unknown>): void {
  const value = source[key];
  if (typeof value === "string" && value) {
    target[key] = value;
  }
}

function buildCompactRaw(raw: Record<string, unknown>): Record<string, unknown> {
  const compact: Record<string, unknown> = {};
  copyStringField(raw, "type", compact);
  copyStringField(raw, "subtype", compact);
  copyStringField(raw, "model", compact);

  const payload = asRecord(raw.payload);
  const compactPayload: Record<string, unknown> = {};
  copyStringField(payload, "model", compactPayload);
  copyStringField(payload, "approval_policy", compactPayload);
  if (Object.keys(compactPayload).length > 0) {
    compact.payload = compactPayload;
  }

  const data = asRecord(raw.data);
  const compactData: Record<string, unknown> = {};
  copyStringField(data, "hookEvent", compactData);
  if (Object.keys(compactData).length > 0) {
    compact.data = compactData;
  }

  return compact;
}

function compactEventForList(event: NormalizedEvent): NormalizedEvent {
  return {
    ...event,
    textBlocks: [],
    toolArgsText: compactTextField(event.toolArgsText),
    toolResultText: compactTextField(event.toolResultText),
    searchText: "",
    raw: buildCompactRaw(event.raw),
  };
}

function byteLengthUtf8(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function looksLikeCompleteJsonObject(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed));
  } catch {
    return false;
  }
}

function splitCompleteJsonlText(chunk: string): { completeText: string; pendingText: string } {
  if (!chunk) return { completeText: "", pendingText: "" };

  const lastNewline = Math.max(chunk.lastIndexOf("\n"), chunk.lastIndexOf("\r"));
  if (lastNewline < 0) {
    return looksLikeCompleteJsonObject(chunk) ? { completeText: chunk, pendingText: "" } : { completeText: "", pendingText: chunk };
  }

  const completeText = chunk.slice(0, lastNewline + 1);
  const pendingText = chunk.slice(lastNewline + 1);
  return { completeText, pendingText };
}

export interface TraceIndexOptions {
  /** Defaults to the strategy that suits the platform. */
  watchStrategy?: TraceWatchStrategy;
  /** Optional watcher factory override (primarily for deterministic tests). */
  watcherFactory?: (options: TraceWatcherOptions) => TraceWatcher;
}

export class TraceIndex extends EventEmitter {
  private readonly parserRegistry = new ParserRegistry();
  private config: AppConfig;
  private entries = new Map<string, TraceEntry>();
  private pathToId = new Map<string, string>();
  private discoveredFilesById = new Map<string, DiscoveredTraceFile>();
  private cursorById = new Map<string, ParserCursorState>();
  private watcher: TraceWatcher | null = null;
  private readonly watchStrategy: TraceWatchStrategy;
  private readonly watcherFactory: (options: TraceWatcherOptions) => TraceWatcher;
  private timer: NodeJS.Timeout | null = null;
  private streamVersion = 0;
  private started = false;
  private refreshInFlight = false;
  private refreshPending = false;
  private queuedForceFullRefresh = false;
  private dirtyPaths = new Set<string>();
  private forceReparsePaths = new Set<string>();
  private watchedRootSet = new Set<string>();
  private watcherRestartInFlight: Promise<void> | null = null;
  private watcherRestartPending = false;
  private sakanaSessionStateByPath = new Map<string, { updatedAtMs: number; model: string }>();
  private sakanaMissingAtUpdatedMsByPath = new Map<string, number>();
  private sakanaDbStampByHome = new Map<string, string>();
  private sakanaDbRetryTimers = new Map<string, NodeJS.Timeout>();
  private pendingHydrationFiles: DiscoveredTraceFile[] = [];
  private pendingHydrationIds = new Set<string>();
  private pendingHydrationPaths = new Set<string>();
  private pendingHydrationCursor = 0;
  private startupStatus: IndexStartupStatus = createInitialStartupStatus();
  private adaptiveIntervalMs: number;
  private perf: IndexPerformanceStats = {
    refreshCount: 0,
    fullRefreshCount: 0,
    dirtyRefreshCount: 0,
    idleRefreshCount: 0,
    parsedFileCount: 0,
    incrementalAppendCount: 0,
    fullReparseCount: 0,
    lastRefreshDurationMs: 0,
    lastRefreshAtMs: 0,
    averageRefreshDurationMs: 0,
    watcherRoots: 0,
    trackedFiles: 0,
    dirtyPathQueue: 0,
    hotTraces: 0,
    warmTraces: 0,
    coldTraces: 0,
    materializedTraces: 0,
  };
  private lastFullRefreshAtMs = 0;

  constructor(config: AppConfig, options: TraceIndexOptions = {}) {
    super();
    this.config = config;
    this.watchStrategy = options.watchStrategy ?? defaultTraceWatchStrategy();
    this.watcherFactory = options.watcherFactory ?? createTraceWatcher;
    this.adaptiveIntervalMs = this.computeBaseIntervalMs();
  }

  static async fromConfigPath(configPath?: string): Promise<TraceIndex> {
    const config = await loadPricedConfig(configPath);
    return new TraceIndex(config);
  }

  getConfig(): AppConfig {
    return this.config;
  }

  setConfig(config: AppConfig): void {
    this.config = config;
    this.adaptiveIntervalMs = this.computeBaseIntervalMs();
    if (this.started) {
      this.restartWatcherInBackground();
      this.scheduleNextRefresh(this.config.scan.batchDebounceMs);
    }
  }

  async start(): Promise<void> {
    this.started = true;
    this.startupStatus = {
      phase: "bootstrapping",
      inspectorReady: false,
      fullReady: false,
      isPartial: false,
      discoveredTraceCount: 0,
      hydratedTraceCount: 0,
      startupError: "",
    };
    this.pendingHydrationFiles = [];
    this.pendingHydrationIds.clear();
    this.pendingHydrationPaths.clear();
    this.pendingHydrationCursor = 0;
    await this.restartWatcher();
    if (!this.started) {
      if (this.watcher) {
        await this.watcher.close();
        this.watcher = null;
      }
      return;
    }
    try {
      await this.bootstrapRecentTraces();
    } catch (error) {
      this.startupStatus = {
        ...this.startupStatus,
        phase: "failed",
        inspectorReady: false,
        fullReady: false,
        isPartial: false,
        startupError: error instanceof Error ? error.message : String(error),
      };
      throw error;
    }
    if (!this.started) return;
    if (this.queuedForceFullRefresh || this.refreshPending || this.dirtyPaths.size > 0) {
      this.scheduleNextRefresh(DIRTY_REFRESH_DELAY_MS);
    } else {
      this.scheduleNextRefresh(this.computeBaseIntervalMs());
    }
  }

  stop(): void {
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.watcher) {
      void this.watcher.close();
      this.watcher = null;
    }
    this.forceReparsePaths.clear();
    this.watchedRootSet.clear();
    this.watcherRestartPending = false;
    this.sakanaSessionStateByPath.clear();
    this.sakanaMissingAtUpdatedMsByPath.clear();
    this.sakanaDbStampByHome.clear();
    for (const timer of this.sakanaDbRetryTimers.values()) {
      clearTimeout(timer);
    }
    this.sakanaDbRetryTimers.clear();
    this.pendingHydrationFiles = [];
    this.pendingHydrationIds.clear();
    this.pendingHydrationPaths.clear();
    this.pendingHydrationCursor = 0;
    this.discoveredFilesById.clear();
  }

  async refresh(): Promise<void> {
    this.queuedForceFullRefresh = true;
    await this.runRefreshLoop();
  }

  async refreshRecent(): Promise<void> {
    await this.bootstrapRecentTraces();
  }

  async hydrateNextPendingBatch(): Promise<number> {
    if (!this.hasPendingHydrationWork()) return 0;
    const refreshNowMs = nowMs();
    const stats: RefreshStats = {
      parsedFileCount: 0,
      dirtyPathCount: 0,
      usedFullRefresh: false,
      hadFileMutations: false,
    };
    await this.hydratePendingBatch(refreshNowMs, stats);
    this.updateStartupProgress();
    this.finishMutationBatch(refreshNowMs, stats);
    return stats.parsedFileCount;
  }

  getPerformanceStats(): IndexPerformanceStats {
    const stats = this.buildRetentionStats();
    return {
      ...this.perf,
      trackedFiles: this.entries.size,
      dirtyPathQueue: this.dirtyPaths.size,
      ...stats,
    };
  }

  getStreamVersion(): number {
    return this.streamVersion;
  }

  getStartupStatus(): IndexStartupStatus {
    return { ...this.startupStatus };
  }

  getStartupState(): IndexStartupStatus {
    return this.getStartupStatus();
  }

  getHydrationProgress(windowStartMs: number): ActivityHydrationProgress {
    if (!this.startupStatus.inspectorReady) {
      return {
        ready: false,
        relevantDiscoveredCount: 0,
        relevantHydratedCount: 0,
        percent: 0,
      };
    }
    let relevantDiscoveredCount = 0;
    let relevantHydratedCount = 0;
    for (const file of this.discoveredFilesById.values()) {
      if (file.mtimeMs < windowStartMs) continue;
      relevantDiscoveredCount += 1;
      if (!this.pendingHydrationIds.has(file.id)) {
        relevantHydratedCount += 1;
      }
    }
    const ready = relevantHydratedCount >= relevantDiscoveredCount;
    const percent = relevantDiscoveredCount === 0 ? 100 : Math.round((relevantHydratedCount / relevantDiscoveredCount) * 100);
    return {
      ready,
      relevantDiscoveredCount,
      relevantHydratedCount,
      percent,
    };
  }

  getTopTools(limit = 12): NamedCount[] {
    const counts = new Map<string, number>();
    for (const entry of this.entries.values()) {
      for (const row of entry.summary.topTools ?? []) {
        counts.set(row.name, (counts.get(row.name) ?? 0) + row.count);
      }
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, Math.max(1, limit))
      .map(([name, count]) => ({ name, count }));
  }

  private async bootstrapRecentTraces(): Promise<void> {
    this.refreshInFlight = true;
    try {
      const bootstrapNowMs = nowMs();
      const files = await discoverTraceFiles(this.config);
      this.seedSakanaSessionState();
      this.lastFullRefreshAtMs = bootstrapNowMs;
      this.forceReparsePaths.clear();

      const nextPathToId = new Map<string, string>();
      const discoveredFilesById = new Map<string, DiscoveredTraceFile>();
      for (const file of files) {
        nextPathToId.set(file.path, file.id);
        discoveredFilesById.set(file.id, file);
      }
      this.pathToId = nextPathToId;
      this.discoveredFilesById = discoveredFilesById;

      const bootstrapFiles = files.slice(0, STARTUP_RECENT_TRACE_LIMIT);
      const pendingFiles = files.slice(bootstrapFiles.length);
      this.pendingHydrationFiles = pendingFiles;
      this.pendingHydrationIds = new Set(pendingFiles.map((file) => file.id));
      this.pendingHydrationPaths = new Set(pendingFiles.map((file) => file.path));
      this.pendingHydrationCursor = 0;
      this.startupStatus = {
        phase: bootstrapFiles.length > 0 ? "bootstrapping" : pendingFiles.length > 0 ? "hydrating" : "ready",
        inspectorReady: false,
        fullReady: pendingFiles.length === 0,
        isPartial: pendingFiles.length > 0,
        discoveredTraceCount: files.length,
        hydratedTraceCount: 0,
        startupError: "",
      };

      const stats: RefreshStats = {
        parsedFileCount: 0,
        dirtyPathCount: 0,
        usedFullRefresh: false,
        hadFileMutations: false,
      };
      for (const file of bootstrapFiles) {
        const changed = await this.upsertFile(file, bootstrapNowMs);
        if (changed) {
          stats.parsedFileCount += 1;
          stats.hadFileMutations = true;
        }
      }

      this.startupStatus = {
        ...this.startupStatus,
        phase: pendingFiles.length > 0 ? "hydrating" : "ready",
        inspectorReady: true,
        fullReady: pendingFiles.length === 0,
        isPartial: pendingFiles.length > 0,
        hydratedTraceCount: this.entries.size,
      };
      this.finishMutationBatch(bootstrapNowMs, stats);
    } finally {
      this.refreshInFlight = false;
    }
  }

  private reconcileParentTraceLinks(options: { mode?: "emit" | "silent" } = {}): void {
    const mode = options.mode ?? "emit";
    const resolved = resolveParentTraceLinks(Array.from(this.entries.values(), (entry) => entry.summary));
    for (const [id, entry] of this.entries.entries()) {
      const nextParent = resolved.get(id);
      if (entry.summary.parentTraceId === nextParent) continue;
      const nextSummary: TraceSummary = { ...entry.summary };
      if (nextParent) {
        nextSummary.parentTraceId = nextParent;
      } else {
        delete nextSummary.parentTraceId;
      }
      entry.summary = nextSummary;
      if (mode === "emit") {
        this.emitStream("trace_updated", { summary: nextSummary });
      }
    }
  }

  private finishMutationBatch(refreshNowMs: number, stats: RefreshStats): void {
    this.applyRetention(refreshNowMs);
    this.refreshActivityStatus(refreshNowMs, stats);
    if (stats.hadFileMutations) {
      this.reconcileParentTraceLinks({ mode: "emit" });
    }
    this.perf.trackedFiles = this.entries.size;
    this.perf.dirtyPathQueue = this.dirtyPaths.size;
    const retentionStats = this.buildRetentionStats();
    this.perf.hotTraces = retentionStats.hotTraces;
    this.perf.warmTraces = retentionStats.warmTraces;
    this.perf.coldTraces = retentionStats.coldTraces;
    this.perf.materializedTraces = retentionStats.materializedTraces;
    this.emitOverviewUpdated();
  }

  private emitOverviewUpdated(): void {
    this.emitStream("overview_updated", {
      overview: this.getOverview(),
      startup: this.getStartupStatus(),
    });
  }

  private hasPendingHydrationWork(): boolean {
    return this.pendingHydrationIds.size > 0;
  }

  private updateStartupProgress(): void {
    const remainingCount = this.pendingHydrationIds.size;
    const discoveredTraceCount = this.startupStatus.discoveredTraceCount;
    this.startupStatus = {
      ...this.startupStatus,
      phase: this.startupStatus.startupError ? "failed" : remainingCount > 0 ? "hydrating" : "ready",
      inspectorReady: true,
      fullReady: remainingCount === 0,
      isPartial: remainingCount > 0,
      discoveredTraceCount,
      hydratedTraceCount: Math.max(0, discoveredTraceCount - remainingCount),
    };
  }

  private buildRetentionStats(): Pick<
    IndexPerformanceStats,
    "hotTraces" | "warmTraces" | "coldTraces" | "materializedTraces"
  > {
    let hotTraces = 0;
    let warmTraces = 0;
    let coldTraces = 0;
    let materializedTraces = 0;
    for (const entry of this.entries.values()) {
      if (entry.summary.residentTier === "hot") hotTraces += 1;
      else if (entry.summary.residentTier === "warm") warmTraces += 1;
      else coldTraces += 1;
      if (entry.summary.isMaterialized) materializedTraces += 1;
    }
    return { hotTraces, warmTraces, coldTraces, materializedTraces };
  }

  private computeBaseIntervalMs(): number {
    if (this.config.scan.mode === "fixed") {
      return Math.max(100, Math.round(this.config.scan.intervalSeconds * 1000));
    }
    return Math.max(50, this.config.scan.intervalMinMs);
  }

  private nextIntervalMs(): number {
    if (this.config.scan.mode === "fixed") {
      return this.computeBaseIntervalMs();
    }
    const minMs = Math.max(50, this.config.scan.intervalMinMs);
    const maxMs = Math.max(minMs, this.config.scan.intervalMaxMs);
    return Math.max(minMs, Math.min(maxMs, this.adaptiveIntervalMs));
  }

  private scheduleNextRefresh(delayMs = this.nextIntervalMs()): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.triggerRefresh(false);
    }, Math.max(25, delayMs));
  }

  private async restartWatcher(): Promise<void> {
    if (this.watcherRestartInFlight) {
      this.watcherRestartPending = true;
      await this.watcherRestartInFlight;
      return;
    }

    const run = (async (): Promise<void> => {
      do {
        this.watcherRestartPending = false;
        const roots = this.collectWatchRoots();
        this.watchedRootSet = new Set(roots);
        this.perf.watcherRoots = roots.length;
        if (this.watcher) {
          const previousWatcher = this.watcher;
          this.watcher = null;
          await previousWatcher.close();
        }
        if (!this.started) {
          this.watchedRootSet.clear();
          this.perf.watcherRoots = 0;
          return;
        }
        if (roots.length === 0) continue;

        const debounceMs = Math.max(50, this.config.scan.batchDebounceMs);
        const writeStabilityMs = Math.max(
          WATCH_WRITE_STABILITY_MIN_MS,
          Math.min(WATCH_WRITE_STABILITY_MAX_MS, debounceMs),
        );
        const onDirty = (resolvedPath: string): void => {
          if (isSakanaDbPath(resolvedPath)) {
            const matchedHome = this.matchConfiguredSakanaHomeForDbPath(resolvedPath);
            if (matchedHome) {
              this.handleSakanaDbChange(matchedHome);
            }
            return;
          }
          const normalizedResolvedPath = resolvedPath.replace(/\\/g, "/");
          const opencodeSessionPaths = this.resolveOpencodeSessionPathsForDirtyPath(resolvedPath);
          const candidatePaths = opencodeSessionPaths.length > 0 ? opencodeSessionPaths : [resolvedPath];
          const forceReparseFromAuxiliaryOpencodePath =
            opencodeSessionPaths.length > 0 && !normalizedResolvedPath.includes("/storage/session/");
          for (const candidatePath of candidatePaths) {
            const resolvedCandidatePath = path.resolve(candidatePath);
            this.dirtyPaths.add(resolvedCandidatePath);
            if (forceReparseFromAuxiliaryOpencodePath) {
              this.forceReparsePaths.add(resolvedCandidatePath);
            }
          }
          this.perf.dirtyPathQueue = this.dirtyPaths.size;
          this.scheduleNextRefresh(DIRTY_REFRESH_DELAY_MS);
        };
        this.watcher = this.watcherFactory({
          roots,
          strategy: this.watchStrategy,
          writeStabilityMs,
          onChange: onDirty,
          onRootAttached: () => void this.triggerRefresh(true),
        });
      } while (this.watcherRestartPending && this.started);
    })();

    this.watcherRestartInFlight = run;
    try {
      await run;
    } finally {
      this.watcherRestartInFlight = null;
    }
  }

  private restartWatcherInBackground(): void {
    void this.restartWatcher().catch(() => {
      // Watcher errors are non-fatal; periodic full rescan recovers missed events.
    });
  }

  private scheduleSakanaDbRetry(sakanaHome: string, delayMs: number): void {
    if (!this.started) return;
    if (this.sakanaDbRetryTimers.has(sakanaHome)) return;
    const timer = setTimeout(() => {
      this.sakanaDbRetryTimers.delete(sakanaHome);
      if (!this.started) return;
      this.handleSakanaDbChange(sakanaHome);
    }, Math.max(25, delayMs));
    this.sakanaDbRetryTimers.set(sakanaHome, timer);
  }

  private ensureWatchRoots(newDirs: string[]): void {
    if (!this.started || newDirs.length === 0) return;
    const missing: string[] = [];
    const seen = new Set<string>();
    for (const dir of newDirs) {
      const resolved = path.resolve(dir);
      if (seen.has(resolved) || this.isPathCoveredByWatchRoots(resolved)) continue;
      seen.add(resolved);
      missing.push(resolved);
    }
    if (missing.length === 0) return;

    if (this.watcher?.addRoots && this.watchedRootSet.size + missing.length <= DEFAULT_MAX_WATCHED_SAKANA_DIRS + 16) {
      for (const dir of missing) {
        this.watchedRootSet.add(dir);
      }
      this.perf.watcherRoots = this.watchedRootSet.size;
      this.watcher.addRoots(missing);
      return;
    }
    this.restartWatcherInBackground();
  }

  private matchConfiguredSakanaHomeForDbPath(filePath: string): string | null {
    const resolved = path.resolve(filePath);
    for (const home of this.collectSakanaHomes()) {
      const dbPath = resolveSakanaDbPath(home);
      if (resolved === dbPath || resolved === `${dbPath}-wal`) {
        return home;
      }
    }
    return null;
  }

  private collectSakanaHomes(): string[] {
    const homes = new Set<string>();
    for (const entry of this.config.sessionLogDirectories) {
      if (entry.logType === "sakana") {
        homes.add(normalizeSakanaStoreHome(entry.directory));
      }
    }
    for (const profile of Object.values(this.config.sources)) {
      if (!profile.enabled || profile.agentHint !== "sakana") continue;
      for (const root of profile.roots) {
        homes.add(normalizeSakanaStoreHome(root));
      }
    }
    return Array.from(homes);
  }

  private seedSakanaSessionState(): void {
    this.sakanaSessionStateByPath.clear();
    this.sakanaMissingAtUpdatedMsByPath.clear();
    this.sakanaDbStampByHome.clear();
    for (const sakanaHome of this.collectSakanaHomes()) {
      this.sakanaDbStampByHome.set(sakanaHome, getSakanaStoreStamp(sakanaHome));
      for (const row of readSakanaSessions(sakanaHome)) {
        this.sakanaSessionStateByPath.set(row.transcriptPath, {
          updatedAtMs: row.updatedAtMs,
          model: row.model,
        });
      }
    }
  }

  private handleSakanaDbChange(sakanaHome: string): void {
    if (!this.started) return;
    if (this.startupStatus.phase === "bootstrapping") {
      this.scheduleSakanaDbRetry(sakanaHome, DIRTY_REFRESH_DELAY_MS);
      return;
    }

    if (this.syncSakanaDbHome(sakanaHome)) {
      this.perf.dirtyPathQueue = this.dirtyPaths.size;
      this.scheduleNextRefresh(DIRTY_REFRESH_DELAY_MS);
    }
  }

  // On macOS, recursive fs.watch (FSEvents) does not emit events for in-place
  // SQLite WAL writes while the writer keeps sessions.db-wal open. Checking the
  // lightweight db+wal stat stamp each refresh catches live Sakana sessions.
  private pollSakanaDbHomes(): void {
    if (!this.started || this.startupStatus.phase === "bootstrapping") return;
    for (const sakanaHome of this.collectSakanaHomes()) {
      const nextStamp = getSakanaStoreStamp(sakanaHome);
      if (nextStamp !== this.sakanaDbStampByHome.get(sakanaHome)) {
        this.syncSakanaDbHome(sakanaHome);
      }
    }
    if (this.sakanaMissingAtUpdatedMsByPath.size > 0) {
      const newWatchDirs: string[] = [];
      for (const transcriptPath of Array.from(this.sakanaMissingAtUpdatedMsByPath.keys())) {
        if (!isSafeSakanaTranscriptFile(transcriptPath)) continue;
        this.sakanaMissingAtUpdatedMsByPath.delete(transcriptPath);
        const sessionDir = path.dirname(transcriptPath);
        if (!this.isPathCoveredByWatchRoots(sessionDir) && isSafeSakanaSessionDir(sessionDir)) {
          newWatchDirs.push(sessionDir);
        }
        this.dirtyPaths.add(transcriptPath);
      }
      this.ensureWatchRoots(newWatchDirs);
    }
  }

  private syncSakanaDbHome(sakanaHome: string): boolean {
    const read = readSakanaSessionsWithStatus(sakanaHome, { bypassCache: true });
    if (read.failed) {
      this.scheduleSakanaDbRetry(sakanaHome, SAKANA_FAILURE_COOLDOWN_MS + 100);
      return false;
    }
    this.sakanaDbStampByHome.set(sakanaHome, getSakanaStoreStamp(sakanaHome));

    let queuedAny = false;
    const newWatchDirs: string[] = [];
    const checkedDirs = new Set<string>();

    for (const row of read.rows) {
      const transcriptPath = row.transcriptPath;
      const sessionDir = path.dirname(transcriptPath);
      const prev = this.sakanaSessionStateByPath.get(transcriptPath);
      const isNew = !this.pathToId.has(transcriptPath);
      const modelChanged = prev !== undefined && prev.model !== row.model;
      const updatedChanged = prev === undefined || row.updatedAtMs !== prev.updatedAtMs;
      if (!isNew && !modelChanged && !updatedChanged) continue;
      if (isNew && !modelChanged && this.sakanaMissingAtUpdatedMsByPath.get(transcriptPath) === row.updatedAtMs) {
        continue;
      }

      if (!isSafeSakanaTranscriptFile(transcriptPath)) {
        this.sakanaMissingAtUpdatedMsByPath.set(transcriptPath, row.updatedAtMs);
        if (prev === undefined && !checkedDirs.has(sessionDir)) {
          checkedDirs.add(sessionDir);
          if (!this.isPathCoveredByWatchRoots(sessionDir) && isSafeSakanaSessionDir(sessionDir)) {
            newWatchDirs.push(sessionDir);
          }
        }
        continue;
      }

      this.sakanaMissingAtUpdatedMsByPath.delete(transcriptPath);
      this.sakanaSessionStateByPath.set(transcriptPath, {
        updatedAtMs: row.updatedAtMs,
        model: row.model,
      });

      if (!checkedDirs.has(sessionDir)) {
        checkedDirs.add(sessionDir);
        if (!this.isPathCoveredByWatchRoots(sessionDir) && isSafeSakanaSessionDir(sessionDir)) {
          newWatchDirs.push(sessionDir);
        }
      }

      this.dirtyPaths.add(transcriptPath);
      if (modelChanged) {
        this.forceReparsePaths.add(transcriptPath);
      }
      queuedAny = true;
    }

    this.ensureWatchRoots(newWatchDirs);
    return queuedAny;
  }

  private isPathCoveredByWatchRoots(targetDir: string): boolean {
    const resolved = path.resolve(targetDir);
    for (const root of this.watchedRootSet) {
      if (resolved === root || resolved.startsWith(`${root}${path.sep}`)) return true;
    }
    return false;
  }

  private collectWatchRoots(): string[] {
    const dedup = new Set<string>();

    const sakanaHomesVisited = new Set<string>();
    const addSakanaRoots = (rawDirectory: string): void => {
      const resolvedDir = resolveSakanaHome(rawDirectory);
      const storeHome = normalizeSakanaStoreHome(rawDirectory);
      dedup.add(resolvedDir);
      dedup.add(storeHome);
      if (sakanaHomesVisited.has(storeHome)) return;
      sakanaHomesVisited.add(storeHome);
      for (const sessionDir of readSakanaSessionDirs(storeHome)) {
        dedup.add(sessionDir);
      }
    };

    for (const entry of this.config.sessionLogDirectories) {
      if (entry.logType === "sakana") {
        addSakanaRoots(entry.directory);
        continue;
      }
      const baseRoot = path.resolve(expandHome(entry.directory));
      const watchRoot =
        entry.logType === "codex"
          ? hasPathSegment(baseRoot, "sessions")
            ? baseRoot
            : path.join(baseRoot, "sessions")
          : entry.logType === "claude"
            ? hasPathSegment(baseRoot, "projects")
              ? baseRoot
              : path.join(baseRoot, "projects")
            : entry.logType === "cursor"
              ? hasPathSegment(baseRoot, "projects")
                ? baseRoot
                : path.join(baseRoot, "projects")
              : entry.logType === "opencode"
                ? hasPathSegment(baseRoot, "storage")
                  ? baseRoot
                  : path.join(baseRoot, "storage")
              : entry.logType === "gemini"
                ? hasPathSegment(baseRoot, "tmp") || hasPathSegment(baseRoot, "chats")
                  ? baseRoot
                  : path.join(baseRoot, "tmp")
              : entry.logType === "antigravity"
                ? hasPathSegment(baseRoot, "brain")
                  ? baseRoot
                  : path.join(baseRoot, "brain")
              : entry.logType === "pi"
                ? hasPathSegment(baseRoot, "sessions")
                  ? baseRoot
                  : hasPathSegment(baseRoot, "agent")
                    ? path.join(baseRoot, "sessions")
                    : path.join(baseRoot, "agent", "sessions")
            : baseRoot;
      dedup.add(watchRoot);
    }
    for (const profile of Object.values(this.config.sources)) {
      if (!profile.enabled) continue;
      for (const root of profile.roots) {
        if (profile.agentHint === "sakana") {
          addSakanaRoots(root);
          continue;
        }
        dedup.add(path.resolve(expandHome(root)));
      }
    }
    return dropNestedRoots(Array.from(dedup.values()));
  }

  private resolveOpencodeSessionPathsForDirtyPath(filePath: string): string[] {
    const normalizedPath = filePath.replace(/\\/g, "/");
    const matches = new Set<string>();

    const addBySessionId = (sessionIdRaw: string): void => {
      const sessionId = sessionIdRaw.trim();
      if (!sessionId) return;
      const suffix = `/${sessionId}.json`;
      for (const trackedPath of this.pathToId.keys()) {
        const normalizedTrackedPath = trackedPath.replace(/\\/g, "/");
        if (!normalizedTrackedPath.includes("/storage/session/")) continue;
        if (!normalizedTrackedPath.endsWith(suffix)) continue;
        matches.add(path.resolve(trackedPath));
      }
    };

    if (normalizedPath.includes("/storage/session/")) {
      return [path.resolve(filePath)];
    }

    const messageMarker = "/storage/message/";
    const messageMarkerIndex = normalizedPath.indexOf(messageMarker);
    if (messageMarkerIndex >= 0) {
      const tail = normalizedPath.slice(messageMarkerIndex + messageMarker.length);
      const sessionId = tail.split("/", 1)[0] ?? "";
      addBySessionId(sessionId);
    }

    const sessionDiffMarker = "/storage/session_diff/";
    const sessionDiffMarkerIndex = normalizedPath.indexOf(sessionDiffMarker);
    if (sessionDiffMarkerIndex >= 0) {
      const tail = normalizedPath.slice(sessionDiffMarkerIndex + sessionDiffMarker.length);
      const fileName = tail.split("/", 1)[0] ?? "";
      if (fileName.toLowerCase().endsWith(".json")) {
        addBySessionId(fileName.slice(0, -5));
      }
    }

    const partMarker = "/storage/part/";
    if (normalizedPath.includes(partMarker) && existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
        const part = asRecord(parsed);
        addBySessionId(asString(part.sessionID));
      } catch {
        // Ignore temporary/invalid write states.
      }
    }

    return Array.from(matches.values());
  }

  private shouldRunFullRefresh(nowMsValue: number): boolean {
    if (this.hasPendingHydrationWork()) return false;
    if (this.lastFullRefreshAtMs <= 0) return true;
    const fullIntervalMs = Math.max(1_000, this.config.scan.fullRescanIntervalMs);
    return nowMsValue - this.lastFullRefreshAtMs >= fullIntervalMs;
  }

  private async triggerRefresh(forceFull: boolean): Promise<void> {
    if (forceFull) this.queuedForceFullRefresh = true;
    await this.runRefreshLoop();
  }

  private async runRefreshLoop(): Promise<void> {
    if (this.refreshInFlight) {
      this.refreshPending = true;
      return;
    }
    this.refreshInFlight = true;
    try {
      this.refreshPending = false;
      const startedAtMs = nowMs();
      const useFullRefresh = this.queuedForceFullRefresh || this.shouldRunFullRefresh(startedAtMs);
      this.queuedForceFullRefresh = false;
      const stats = await this.performRefresh(useFullRefresh, startedAtMs);
      this.recordRefreshPerf(stats, startedAtMs);
    } finally {
      this.refreshInFlight = false;
      if (this.refreshPending || this.queuedForceFullRefresh) {
        this.scheduleNextRefresh(25);
      } else if (this.hasPendingHydrationWork()) {
        this.scheduleNextRefresh(BACKGROUND_HYDRATE_DELAY_MS);
      } else if (this.started) {
        this.scheduleNextRefresh();
      }
    }
  }

  private recordRefreshPerf(stats: RefreshStats, startedAtMs: number): void {
    const finishedAtMs = nowMs();
    const durationMs = Math.max(0, finishedAtMs - startedAtMs);
    this.perf.refreshCount += 1;
    this.perf.parsedFileCount += stats.parsedFileCount;
    this.perf.lastRefreshDurationMs = durationMs;
    this.perf.lastRefreshAtMs = finishedAtMs;
    this.perf.averageRefreshDurationMs =
      this.perf.refreshCount === 1
        ? durationMs
        : this.perf.averageRefreshDurationMs + (durationMs - this.perf.averageRefreshDurationMs) / this.perf.refreshCount;
    if (stats.usedFullRefresh) this.perf.fullRefreshCount += 1;
    else if (stats.dirtyPathCount > 0) this.perf.dirtyRefreshCount += 1;
    else this.perf.idleRefreshCount += 1;

    if (this.config.scan.mode === "adaptive") {
      const minMs = Math.max(50, this.config.scan.intervalMinMs);
      const maxMs = Math.max(minMs, this.config.scan.intervalMaxMs);
      if (stats.hadFileMutations) this.adaptiveIntervalMs = minMs;
      else this.adaptiveIntervalMs = Math.min(maxMs, Math.round(Math.max(minMs, this.adaptiveIntervalMs) * 1.4));
    }
  }

  private async performRefresh(useFullRefresh: boolean, refreshNowMs: number): Promise<RefreshStats> {
    const stats: RefreshStats = {
      parsedFileCount: 0,
      dirtyPathCount: this.dirtyPaths.size,
      usedFullRefresh: useFullRefresh,
      hadFileMutations: false,
    };
    if (useFullRefresh) {
      await this.refreshFull(refreshNowMs, stats);
    } else {
      this.pollSakanaDbHomes();
      stats.dirtyPathCount = this.dirtyPaths.size;
      if (this.dirtyPaths.size > 0) {
        await this.refreshDirty(refreshNowMs, stats);
      } else if (this.hasPendingHydrationWork()) {
        await this.hydratePendingBatch(refreshNowMs, stats);
      }
    }
    if (this.startupStatus.inspectorReady && this.hasPendingHydrationWork()) {
      this.updateStartupProgress();
    } else if (this.startupStatus.inspectorReady && !this.startupStatus.fullReady) {
      this.startupStatus = {
        ...this.startupStatus,
        phase: "ready",
        fullReady: true,
        isPartial: false,
        hydratedTraceCount: this.startupStatus.discoveredTraceCount,
      };
    }
    this.finishMutationBatch(refreshNowMs, stats);
    return stats;
  }

  private async refreshFull(refreshNowMs: number, stats: RefreshStats): Promise<void> {
    const prevSakanaState = new Map(this.sakanaSessionStateByPath);
    const pendingForceReparse = new Set(this.forceReparsePaths);
    const files = await discoverTraceFiles(this.config);
    this.seedSakanaSessionState();
    for (const [transcriptPath, nextState] of this.sakanaSessionStateByPath.entries()) {
      const prevState = prevSakanaState.get(transcriptPath);
      if (prevState && prevState.model !== nextState.model) {
        pendingForceReparse.add(transcriptPath);
      }
    }
    this.lastFullRefreshAtMs = refreshNowMs;
    this.forceReparsePaths.clear();
    this.pendingHydrationFiles = [];
    this.pendingHydrationIds.clear();
    this.pendingHydrationPaths.clear();
    this.pendingHydrationCursor = 0;
    this.discoveredFilesById.clear();

    const nextIds = new Set(files.map((file) => file.id));
    const nextPathToId = new Map<string, string>();
    const discoveredFilesById = new Map<string, DiscoveredTraceFile>();
    const newSakanaWatchDirs: string[] = [];
    for (const file of files) {
      nextPathToId.set(file.path, file.id);
      discoveredFilesById.set(file.id, file);
      if (file.agentHint === "sakana") {
        const sessionDir = path.dirname(file.path);
        if (!this.isPathCoveredByWatchRoots(sessionDir) && isSafeSakanaSessionDir(sessionDir)) {
          newSakanaWatchDirs.push(sessionDir);
        }
      }
    }
    this.pathToId = nextPathToId;
    this.discoveredFilesById = discoveredFilesById;

    for (const existingId of this.entries.keys()) {
      if (!nextIds.has(existingId)) {
        this.entries.delete(existingId);
        this.cursorById.delete(existingId);
        this.emitStream("trace_removed", { id: existingId });
        stats.hadFileMutations = true;
      }
    }

    for (const file of files) {
      const changed = await this.upsertFile(file, refreshNowMs, { forceReparse: pendingForceReparse.has(file.path) });
      if (changed) {
        stats.parsedFileCount += 1;
        stats.hadFileMutations = true;
      }
      this.applyRetention(refreshNowMs);
    }
    this.ensureWatchRoots(newSakanaWatchDirs);
    this.startupStatus = {
      phase: "ready",
      inspectorReady: true,
      fullReady: true,
      isPartial: false,
      discoveredTraceCount: files.length,
      hydratedTraceCount: files.length,
      startupError: "",
    };
  }

  private async refreshDirty(refreshNowMs: number, stats: RefreshStats): Promise<void> {
    if (this.dirtyPaths.size === 0) return;
    const dirtyEntries: { path: string; forceReparse: boolean }[] = [];
    for (const dirtyPath of this.dirtyPaths) {
      const normalizedPath = path.resolve(dirtyPath);
      dirtyEntries.push({
        path: normalizedPath,
        forceReparse: this.forceReparsePaths.delete(normalizedPath),
      });
      this.dirtyPaths.delete(dirtyPath);
      if (dirtyEntries.length >= DIRTY_BATCH_LIMIT) break;
    }
    if (this.dirtyPaths.size > 0) {
      this.refreshPending = true;
    }
    this.perf.dirtyPathQueue = this.dirtyPaths.size;
    stats.dirtyPathCount = dirtyEntries.length;

    const processedIds = new Set<string>();
    for (const dirtyEntry of dirtyEntries) {
      const normalizedPath = dirtyEntry.path;
      const existingId = this.pathToId.get(normalizedPath);
      const file = await this.discoverSingleTraceFile(normalizedPath, existingId);
      if (!file) {
        if (existingId && this.entries.delete(existingId)) {
          this.cursorById.delete(existingId);
          this.emitStream("trace_removed", { id: existingId });
          stats.hadFileMutations = true;
        }
        this.pendingHydrationPaths.delete(normalizedPath);
        this.pendingHydrationIds.delete(existingId ?? "");
        if (existingId) this.discoveredFilesById.delete(existingId);
        this.pathToId.delete(normalizedPath);
        continue;
      }

      this.pathToId.set(file.path, file.id);
      this.discoveredFilesById.set(file.id, file);
      if (existingId && existingId !== file.id && this.entries.delete(existingId)) {
        this.cursorById.delete(existingId);
        this.emitStream("trace_removed", { id: existingId });
        stats.hadFileMutations = true;
        this.discoveredFilesById.delete(existingId);
      }
      if (processedIds.has(file.id)) {
        if (!dirtyEntry.forceReparse) continue;
      } else {
        processedIds.add(file.id);
      }

      const changed = await this.upsertFile(file, refreshNowMs, { forceReparse: dirtyEntry.forceReparse });
      if (changed) {
        stats.parsedFileCount += 1;
        stats.hadFileMutations = true;
      }
      this.pendingHydrationIds.delete(file.id);
      this.pendingHydrationPaths.delete(file.path);
    }
  }

  private async hydratePendingBatch(refreshNowMs: number, stats: RefreshStats): Promise<void> {
    if (!this.hasPendingHydrationWork()) return;
    let processedCount = 0;
    while (this.pendingHydrationCursor < this.pendingHydrationFiles.length && processedCount < BACKGROUND_HYDRATE_BATCH_SIZE) {
      const file = this.pendingHydrationFiles[this.pendingHydrationCursor];
      this.pendingHydrationCursor += 1;
      if (!file) continue;
      if (!this.pendingHydrationIds.has(file.id) || !this.pendingHydrationPaths.has(file.path)) continue;
      this.pendingHydrationIds.delete(file.id);
      this.pendingHydrationPaths.delete(file.path);
      const changed = await this.upsertFile(file, refreshNowMs);
      if (changed) {
        stats.parsedFileCount += 1;
        stats.hadFileMutations = true;
      }
      processedCount += 1;
    }
    if (this.pendingHydrationCursor >= this.pendingHydrationFiles.length) {
      this.pendingHydrationFiles = [];
      this.pendingHydrationCursor = 0;
    }
  }

  private inferSourceMetadata(
    filePath: string,
  ): Pick<DiscoveredTraceFile, "sourceProfile" | "agentHint" | "parserHint" | "sakanaHome"> | null {
    const normalizedPath = filePath.replace(/\\/g, "/").toLowerCase();
    for (const entry of sessionLogDirectoryOwners(this.config)(filePath)) {
      if (entry.logType === "codex" && !normalizedPath.includes("/sessions/")) continue;
      if (entry.logType === "claude" && !normalizedPath.includes("/projects/")) continue;
      if (entry.logType === "cursor" && (!normalizedPath.includes("/projects/") || !normalizedPath.includes("/agent-transcripts/"))) {
        continue;
      }
      if (entry.logType === "opencode" && !normalizedPath.includes("/storage/session/") && !normalizedPath.includes("/storage/session_diff/")) {
        continue;
      }
      if (entry.logType === "gemini" && !isGeminiSessionLogPath(entry.directory, filePath)) continue;
      if (entry.logType === "antigravity" && !/\/brain\/[^/]+\/\.system_generated\/logs\/transcript\.jsonl$/.test(normalizedPath)) {
        continue;
      }
      if (entry.logType === "pi" && !normalizedPath.includes("/agent/sessions/")) {
        continue;
      }
      if (entry.logType === "sakana" && !normalizedPath.includes("/sessions/")) {
        continue;
      }
      return {
        sourceProfile: "session_log",
        agentHint: entry.logType,
        parserHint: entry.logType,
        ...(entry.logType === "sakana" ? { sakanaHome: normalizeSakanaStoreHome(entry.directory) } : {}),
      };
    }

    const sakanaHomes = this.collectSakanaHomes();
    if (sakanaHomes.length > 0 && isSakanaSessionTranscriptPath(filePath)) {
      const matchedHome = sakanaHomes.find((home) => lookupSakanaSessionMeta(filePath, [home]) !== null);
      if (matchedHome) {
        return {
          sourceProfile: "session_log",
          agentHint: "sakana",
          parserHint: "sakana",
          sakanaHome: matchedHome,
        };
      }
    }

    const sourceNames = Object.keys(this.config.sources).sort();
    for (const sourceName of sourceNames) {
      const profile = this.config.sources[sourceName];
      if (!profile?.enabled) continue;
      for (const rootRaw of profile.roots) {
        const root = profile.agentHint === "sakana" ? resolveSakanaHome(rootRaw) : path.resolve(expandHome(rootRaw));
        const normalizedRoot = root.replace(/\\/g, "/").toLowerCase();
        if (normalizedPath !== normalizedRoot && !normalizedPath.startsWith(`${normalizedRoot}/`)) continue;
        const hint = profile.agentHint ?? "unknown";
        return {
          sourceProfile: sourceName,
          agentHint: hint,
          ...(hint !== "unknown" ? { parserHint: hint } : {}),
          ...(hint === "sakana" ? { sakanaHome: normalizeSakanaStoreHome(root) } : {}),
        };
      }
    }
    return null;
  }

  private async discoverSingleTraceFile(filePath: string, existingId?: string): Promise<DiscoveredTraceFile | null> {
    if (isInternalAgentLensTracePath(filePath)) return null;
    if (isAntigravityTranscriptFullPath(filePath)) return null;
    if (isSakanaEventsSidecarPath(filePath)) return null;
    const normalizedPath = filePath.toLowerCase();
    const isJsonl = normalizedPath.endsWith(".jsonl");
    const isJson = normalizedPath.endsWith(".json");
    const isTxt = normalizedPath.endsWith(".txt");
    if (!isJsonl && !isJson && !isTxt) return null;
    try {
      const existingEntry = existingId ? this.entries.get(existingId) : undefined;
      if (existingEntry && existingEntry.file.path === filePath) {
        const fileStat =
          existingEntry.file.agentHint === "sakana"
            ? await statSafeSakanaTranscriptFile(filePath)
            : await stat(filePath);
        if (!fileStat) return null;
        return {
          ...existingEntry.file,
          sizeBytes: fileStat.size,
          mtimeMs: fileStat.mtimeMs,
          ino: Number(fileStat.ino),
          dev: Number(fileStat.dev),
        };
      }

      const inferred = this.inferSourceMetadata(filePath);
      if (!inferred) return null;
      const normalizedSlashPath = normalizedPath.replace(/\\/g, "/");
      const isCursorTranscript = isTxt || isJsonl;
      const isGeminiSessionJson = /\/tmp\/[^/]+\/chats\/session-[^/]+\.json$/i.test(normalizedSlashPath);
      const matchesExpectedType =
        inferred.agentHint === "opencode"
          ? isJson
          : inferred.agentHint === "cursor"
            ? isCursorTranscript
            : inferred.agentHint === "gemini"
              ? isJsonl || isGeminiSessionJson
              : inferred.agentHint === "antigravity"
                ? isJsonl && /\/brain\/[^/]+\/\.system_generated\/logs\/transcript\.jsonl$/.test(normalizedSlashPath)
              : inferred.agentHint === "pi"
                ? isJsonl && normalizedSlashPath.includes("/agent/sessions/")
              : inferred.agentHint === "sakana"
                ? isJsonl && !normalizedSlashPath.endsWith(".events.jsonl") && /\/sessions\/[^/]+\.jsonl$/.test(normalizedSlashPath)
              : isJsonl;
      if (!matchesExpectedType) return null;
      const fileStat =
        inferred.agentHint === "sakana"
          ? await statSafeSakanaTranscriptFile(filePath)
          : await stat(filePath);
      if (!fileStat) return null;
      const id = stableId([filePath, String(fileStat.dev), String(fileStat.ino)]);
      return {
        id,
        path: filePath,
        sourceProfile: inferred.sourceProfile,
        agentHint: inferred.agentHint,
        ...(inferred.parserHint ? { parserHint: inferred.parserHint } : {}),
        ...(inferred.sakanaHome ? { sakanaHome: inferred.sakanaHome } : {}),
        sizeBytes: fileStat.size,
        mtimeMs: fileStat.mtimeMs,
        ino: Number(fileStat.ino),
        dev: Number(fileStat.dev),
      };
    } catch {
      return null;
    }
  }

  private async upsertFile(
    file: DiscoveredTraceFile,
    refreshNowMs: number,
    options: { forceReparse?: boolean } = {},
  ): Promise<boolean> {
    const forceReparse = options.forceReparse === true;
    const current = this.entries.get(file.id);
    const changed = forceReparse || !current || current.file.mtimeMs !== file.mtimeMs || current.file.sizeBytes !== file.sizeBytes;
    if (!changed) {
      if (current) current.file = file;
      return false;
    }

    if (current && !forceReparse) {
      let appendApplied = false;
      try {
        appendApplied = await this.tryIncrementalAppend(current, file, refreshNowMs);
      } catch {
        appendApplied = false;
      }
      if (appendApplied) {
        return true;
      }
    }

    this.perf.fullReparseCount += 1;
    try {
      const parsed = await this.parserRegistry.parseFile(file);
      const sessionMetrics = deriveSessionMetrics(parsed.events, parsed.agent, this.config);
      const summary = summarize(
        file,
        parsed.agent,
        parsed.parser,
        parsed.sessionId,
        parsed.events,
        parsed.parseError,
        this.config,
        refreshNowMs,
        sessionMetrics,
      );
      const redactedEvents = redactEvents(parsed.events, this.config.redaction);
      const activityArtifacts = buildSessionActivityArtifacts(redactedEvents);
      const previousCount = current?.summary.eventCount ?? 0;

      this.entries.set(file.id, {
        file,
        summary,
        residentEvents: redactedEvents,
        cachedFullEvents: redactedEvents,
        cachedRawEvents: parsed.events,
        activityArtifacts,
        usageArtifacts: buildSessionUsageArtifactsFromPoints(parsed.events.length, sessionMetrics.usagePoints),
        pinnedMaterializedAtMs: current?.pinnedMaterializedAtMs ?? 0,
      });
      this.cursorById.set(file.id, {
        parsedSizeBytes: file.sizeBytes,
        pendingText: "",
        parserName: parsed.parser,
      });
      const eventType = current ? "trace_updated" : "trace_added";
      this.emitStream(eventType, { summary });

      const appended = Math.max(0, redactedEvents.length - previousCount);
      if (appended > 0) {
        const tailEvents = redactedEvents.slice(-Math.min(40, appended));
        this.emitStream("events_appended", {
          id: file.id,
          appended,
          latestEvents: attachEventTokenUsage(tailEvents, this.getSessionUsageArtifacts(file.id).usagePoints),
        });
      }
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const summary = summarize(file, file.agentHint, "unknown", "", [], message, this.config, refreshNowMs);
      this.entries.set(file.id, {
        file,
        summary,
        residentEvents: [],
        cachedFullEvents: [],
        cachedRawEvents: [],
        activityArtifacts: null,
        usageArtifacts: null,
        pinnedMaterializedAtMs: 0,
      });
      this.cursorById.set(file.id, {
        parsedSizeBytes: file.sizeBytes,
        pendingText: "",
        parserName: current?.summary.parser ?? "unknown",
      });
      this.emitStream(current ? "trace_updated" : "trace_added", { summary });
      return true;
    }
  }

  private async tryIncrementalAppend(current: TraceEntry, file: DiscoveredTraceFile, refreshNowMs: number): Promise<boolean> {
    if (!current.cachedFullEvents || !current.cachedRawEvents || current.summary.parseError) return false;
    if (file.sizeBytes < current.file.sizeBytes) return false;
    const cursor = this.cursorById.get(file.id);
    if (!cursor) return false;
    if (file.sizeBytes <= cursor.parsedSizeBytes) return false;
    if (cursor.parsedSizeBytes < 0 || cursor.parsedSizeBytes > file.sizeBytes) return false;

    const newChunk = await this.readFileChunk(file.path, cursor.parsedSizeBytes, file.sizeBytes - cursor.parsedSizeBytes);
    if (!newChunk) {
      current.file = file;
      this.entries.set(file.id, current);
      return false;
    }

    const combined = cursor.pendingText + newChunk;
    const { completeText, pendingText } = splitCompleteJsonlText(combined);
    if (!completeText.trim()) {
      this.cursorById.set(file.id, {
        parsedSizeBytes: file.sizeBytes,
        pendingText,
        parserName: cursor.parserName,
      });
      current.file = file;
      this.entries.set(file.id, current);
      return false;
    }

    const parsed = this.parserRegistry.parseText(file, completeText, cursor.parserName);
    const redactedNewEvents = redactEvents(parsed.events, this.config.redaction);
    if (redactedNewEvents.length === 0) {
      this.cursorById.set(file.id, {
        parsedSizeBytes: file.sizeBytes,
        pendingText,
        parserName: parsed.parser,
      });
      current.file = file;
      this.entries.set(file.id, current);
      return false;
    }

    const priorToolByCallId = new Map<string, { toolName: string; toolType: string }>();
    const priorResultCallIds = new Set<string>();
    for (const prior of current.cachedRawEvents) {
      const callId = prior.toolCallId || prior.toolUseId;
      if (!callId) continue;
      if (prior.eventKind === "tool_use") {
        priorToolByCallId.set(callId, { toolName: prior.toolName, toolType: prior.toolType });
      } else if (prior.eventKind === "tool_result") {
        priorResultCallIds.add(callId);
      }
    }
    const pendingPriorTools: Array<{ id: string; toolName: string; toolType: string }> = [];
    for (const [id, info] of priorToolByCallId.entries()) {
      if (!priorResultCallIds.has(id)) {
        pendingPriorTools.push({ id, ...info });
      }
    }
    const baseIndex = current.summary.eventCount;
    const baseOffset = Math.max(0, cursor.parsedSizeBytes - byteLengthUtf8(cursor.pendingText));
    const rebaseEvents = (events: NormalizedEvent[]): NormalizedEvent[] => {
      const remainingPriorTools = [...pendingPriorTools];
      const chunkToolIds = new Set<string>();
      for (const item of events) {
        if (item.eventKind === "tool_use") {
          const id = item.toolCallId || item.toolUseId;
          if (id) chunkToolIds.add(id);
        }
      }
      return events.map((event, idx) => {
        const nextIndex = baseIndex + idx + 1;
        const nextOffset = baseOffset + event.offset;
        let toolUseId = event.toolUseId;
        let toolCallId = event.toolCallId;
        let toolName = event.toolName;
        let toolType = event.toolType;
        let tocLabel = event.tocLabel;
        let searchText = event.searchText;
        if (event.eventKind === "tool_result") {
          const callId = toolCallId || toolUseId;
          let prior = callId ? priorToolByCallId.get(callId) : undefined;
          if (
            !prior &&
            (!callId || !chunkToolIds.has(callId)) &&
            current.summary.agent === "antigravity" &&
            remainingPriorTools.length > 0
          ) {
            const matchIdx =
              toolType && toolType !== "generic"
                ? remainingPriorTools.findIndex((entry) => entry.toolType === toolType)
                : 0;
            const matched = matchIdx >= 0 ? remainingPriorTools.splice(matchIdx, 1)[0] : remainingPriorTools.shift();
            if (matched) {
              toolUseId = matched.id;
              toolCallId = matched.id;
              prior = { toolName: matched.toolName, toolType: matched.toolType };
            }
          }
          if (prior) {
            if ((!toolName || toolName === "GENERIC") && prior.toolName) {
              toolName = prior.toolName;
              if (tocLabel === "Result: tool" || tocLabel === "Result: GENERIC") {
                tocLabel = `Result: ${toolName}`;
              }
              searchText = `${searchText}\n${toolName.toLowerCase()}`;
            }
            if ((!toolType || toolType === "generic") && prior.toolType) {
              toolType = prior.toolType;
              searchText = `${searchText}\n${toolType.toLowerCase()}`;
            }
          }
        }
        return {
          ...event,
          index: nextIndex,
          offset: nextOffset,
          sessionId: event.sessionId || current.summary.sessionId,
          eventId: `${event.traceId}:${nextIndex}:${nextOffset}`,
          toolUseId,
          toolCallId,
          toolName,
          toolType,
          tocLabel,
          searchText,
        };
      });
    };

    const rebasedEvents = rebaseEvents(redactedNewEvents);
    const rebasedRawEvents = rebaseEvents(parsed.events);
    const mergedEvents = current.cachedFullEvents.concat(rebasedEvents);
    const mergedRawEvents = current.cachedRawEvents.concat(rebasedRawEvents);
    const activityArtifacts = buildSessionActivityArtifacts(mergedEvents);
    const sessionMetrics = deriveSessionMetrics(mergedRawEvents, current.summary.agent, this.config);
    const mergedSummary = summarize(
      file,
      current.summary.agent,
      current.summary.parser,
      current.summary.sessionId || parsed.sessionId,
      mergedRawEvents,
      "",
      this.config,
      refreshNowMs,
      sessionMetrics,
    );
    const summary: TraceSummary = {
      ...mergedSummary,
      ...(current.summary.parentTraceId ? { parentTraceId: current.summary.parentTraceId } : {}),
      residentTier: current.summary.residentTier,
      isMaterialized: true,
    };
    this.entries.set(file.id, {
      ...current,
      file,
      summary,
      residentEvents: mergedEvents,
      cachedFullEvents: mergedEvents,
      cachedRawEvents: mergedRawEvents,
      activityArtifacts,
      usageArtifacts: buildSessionUsageArtifactsFromPoints(mergedRawEvents.length, sessionMetrics.usagePoints),
      pinnedMaterializedAtMs: current.pinnedMaterializedAtMs,
    });
    this.cursorById.set(file.id, {
      parsedSizeBytes: file.sizeBytes,
      pendingText,
      parserName: parsed.parser,
    });
    this.perf.incrementalAppendCount += 1;

    const tailEvents = rebasedEvents.slice(-Math.min(40, rebasedEvents.length));
    this.emitStream("trace_updated", { summary });
    this.emitStream("events_appended", {
      id: file.id,
      appended: rebasedEvents.length,
      latestEvents: attachEventTokenUsage(tailEvents, this.getSessionUsageArtifacts(file.id).usagePoints),
    });
    return true;
  }

  private async readFileChunk(filePath: string, offset: number, length: number): Promise<string> {
    if (length <= 0) return "";
    const fileHandle = await open(filePath, "r");
    try {
      const buffer = Buffer.alloc(Math.max(0, length));
      const { bytesRead } = await fileHandle.read(buffer, 0, buffer.length, offset);
      if (bytesRead <= 0) return "";
      return buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await fileHandle.close();
    }
  }

  private applyRetention(nowMsValue: number): void {
    const sortedSummaries = sortSummaries(Array.from(this.entries.values(), (entry) => entry.summary));
    const hotLimit = this.config.retention.hotTraceCount;
    const warmLimit = this.config.retention.warmTraceCount;
    const hotMaxEvents = this.config.retention.maxResidentEventsPerHotTrace;
    const warmMaxEvents = this.config.retention.maxResidentEventsPerWarmTrace;

    for (const [idx, summary] of sortedSummaries.entries()) {
      const entry = this.entries.get(summary.id);
      if (!entry) continue;

      const tier: ResidentTier =
        this.config.retention.strategy === "full_memory"
          ? "hot"
          : idx < hotLimit
            ? "hot"
            : idx < hotLimit + warmLimit
              ? "warm"
              : "cold";
      const maxResidentEvents =
        this.config.retention.strategy === "full_memory" ? Number.MAX_SAFE_INTEGER : tier === "hot" ? hotMaxEvents : tier === "warm" ? warmMaxEvents : 0;
      const sourceEvents = entry.cachedFullEvents ?? entry.residentEvents;
      entry.residentEvents =
        maxResidentEvents === 0
          ? []
          : sourceEvents.slice(-Math.min(sourceEvents.length, Math.max(1, maxResidentEvents)));

      const keepPinned = entry.pinnedMaterializedAtMs > 0 && nowMsValue - entry.pinnedMaterializedAtMs <= MATERIALIZED_TTL_MS;
      if (this.config.retention.strategy !== "full_memory" && tier !== "hot" && !keepPinned) {
        entry.cachedFullEvents = null;
        entry.cachedRawEvents = null;
      }
      if (this.config.retention.strategy !== "full_memory" && tier !== "hot" && entry.activityArtifacts) {
        entry.activityArtifacts = compactActivityArtifacts(entry.activityArtifacts);
      }
      if (this.config.retention.strategy === "full_memory" && !entry.cachedFullEvents) {
        entry.cachedFullEvents = sourceEvents;
      }

      const isMaterialized =
        (entry.cachedFullEvents?.length ?? 0) >= summary.eventCount || entry.residentEvents.length >= summary.eventCount;
      if (summary.residentTier !== tier || summary.isMaterialized !== isMaterialized) {
        const nextSummary: TraceSummary = {
          ...summary,
          residentTier: tier,
          isMaterialized,
        };
        entry.summary = nextSummary;
        this.emitStream("trace_updated", { summary: nextSummary });
      }
    }
  }

  private refreshActivityStatus(refreshNowMs: number, stats: RefreshStats): void {
    for (const [id, entry] of this.entries) {
      const nextSummary = withAgedActivityStatus(entry.summary, entry.file.mtimeMs, this.config.scan, refreshNowMs);
      if (nextSummary === entry.summary) continue;
      entry.summary = nextSummary;
      this.entries.set(id, entry);
      this.emitStream("trace_updated", { summary: nextSummary });
      stats.hadFileMutations = true;
    }
  }

  private emitStream(type: StreamEnvelope["type"], payload: Record<string, unknown>): void {
    this.streamVersion += 1;
    const envelope: StreamEnvelope = {
      id: String(this.streamVersion),
      type,
      version: this.streamVersion,
      payload,
    };
    this.emit("stream", { envelope } as TraceIndexEvent);
  }

  getSummaries(): TraceSummary[] {
    return sortSummaries(Array.from(this.entries.values(), (entry) => entry.summary));
  }

  getSubagents(parentTraceId: string): TraceSummary[] {
    const childrenByParent = new Map<string, TraceSummary[]>();
    for (const entry of this.entries.values()) {
      const parentId = entry.summary.parentTraceId;
      if (!parentId) continue;
      const list = childrenByParent.get(parentId);
      if (list) list.push(entry.summary);
      else childrenByParent.set(parentId, [entry.summary]);
    }
    const descendants: TraceSummary[] = [];
    const seen = new Set<string>([parentTraceId]);
    const queue = [...(childrenByParent.get(parentTraceId) ?? [])];
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const current = queue[cursor]!;
      if (seen.has(current.id)) continue;
      seen.add(current.id);
      descendants.push(current);
      const nested = childrenByParent.get(current.id);
      if (nested) queue.push(...nested);
    }
    return sortSummaries(descendants);
  }

  getOverview(): OverviewStats {
    const byAgent: Record<string, number> = {};
    const byEventKind = emptyEventKindCounts();

    let traceCount = 0;
    let sessionCount = 0;
    let eventCount = 0;
    let errorCount = 0;
    let toolUseCount = 0;
    let toolResultCount = 0;

    for (const summary of this.getSummaries()) {
      traceCount += 1;
      if (summary.sessionId) sessionCount += 1;
      eventCount += summary.eventCount;
      errorCount += summary.errorCount;
      toolUseCount += summary.toolUseCount;
      toolResultCount += summary.toolResultCount;
      byAgent[summary.agent] = (byAgent[summary.agent] ?? 0) + 1;
      for (const key of EVENT_KIND_KEYS) {
        byEventKind[key] += summary.eventKindCounts[key] ?? 0;
      }
    }

    return {
      traceCount,
      sessionCount,
      eventCount,
      errorCount,
      toolUseCount,
      toolResultCount,
      byAgent,
      byEventKind,
      updatedAtMs: nowMs(),
    };
  }

  private hydrateEventsForEntry(entry: TraceEntry): NormalizedEvent[] {
    if (entry.cachedFullEvents && entry.cachedFullEvents.length >= entry.summary.eventCount) {
      return entry.cachedFullEvents;
    }
    if (entry.residentEvents.length >= entry.summary.eventCount) {
      return entry.residentEvents;
    }

    const parsed = this.parserRegistry.parseFileSync(entry.file, entry.summary.parser);
    const redactedEvents = redactEvents(parsed.events, this.config.redaction);
    const sessionMetrics = deriveSessionMetrics(parsed.events, parsed.agent, this.config);
    const refreshedSummary = summarize(
      entry.file,
      parsed.agent,
      parsed.parser,
      parsed.sessionId,
      parsed.events,
      parsed.parseError,
      this.config,
      nowMs(),
      sessionMetrics,
    );
    entry.cachedFullEvents = redactedEvents;
    entry.cachedRawEvents = parsed.events;
    entry.activityArtifacts = buildSessionActivityArtifacts(redactedEvents);
    entry.usageArtifacts = buildSessionUsageArtifactsFromPoints(parsed.events.length, sessionMetrics.usagePoints);
    entry.pinnedMaterializedAtMs = nowMs();
    entry.summary = {
      ...refreshedSummary,
      ...(entry.summary.parentTraceId ? { parentTraceId: entry.summary.parentTraceId } : {}),
      residentTier: entry.summary.residentTier,
      isMaterialized: true,
    };
    return redactedEvents;
  }

  getSessionDetail(id: string): SessionDetail {
    const found = this.entries.get(id);
    if (!found) {
      throw new Error(`unknown trace id: ${id}`);
    }
    const events = this.hydrateEventsForEntry(found);
    return {
      summary: found.summary,
      events,
    };
  }

  getSessionDetailUncached(id: string): SessionDetail {
    const found = this.entries.get(id);
    if (!found) {
      throw new Error(`unknown trace id: ${id}`);
    }
    if (found.cachedFullEvents && found.cachedFullEvents.length >= found.summary.eventCount) {
      return {
        summary: found.summary,
        events: found.cachedFullEvents,
      };
    }
    if (found.residentEvents.length >= found.summary.eventCount) {
      return {
        summary: found.summary,
        events: found.residentEvents,
      };
    }
    const parsed = this.parserRegistry.parseFileSync(found.file, found.summary.parser);
    return {
      summary: found.summary,
      events: redactEvents(parsed.events, this.config.redaction),
    };
  }

  getSessionActivityArtifacts(id: string): Readonly<SessionActivityArtifacts> {
    const found = this.entries.get(id);
    if (!found) {
      throw new Error(`unknown trace id: ${id}`);
    }
    if (found.activityArtifacts && found.activityArtifacts.eventCount === found.summary.eventCount) {
      return found.activityArtifacts;
    }
    const artifacts = (() => {
      if (found.cachedFullEvents && found.cachedFullEvents.length >= found.summary.eventCount) {
        return buildSessionActivityArtifacts(found.cachedFullEvents);
      }
      if (found.residentEvents.length >= found.summary.eventCount) {
        return buildSessionActivityArtifacts(found.residentEvents);
      }
      const parsed = this.parserRegistry.parseFileSync(found.file, found.summary.parser);
      const redactedEvents = redactEvents(parsed.events, this.config.redaction);
      return buildSessionActivityArtifacts(redactedEvents);
    })();
    if (this.config.retention.strategy === "full_memory" || found.summary.residentTier === "hot") {
      found.activityArtifacts = artifacts;
    }
    return artifacts;
  }

  getSessionUsageArtifacts(id: string): Readonly<SessionUsageArtifacts> {
    const found = this.entries.get(id);
    if (!found) {
      throw new Error(`unknown trace id: ${id}`);
    }
    if (found.usageArtifacts && found.usageArtifacts.eventCount === found.summary.eventCount) {
      return found.usageArtifacts;
    }
    const artifacts = (() => {
      if (found.cachedRawEvents && found.cachedRawEvents.length >= found.summary.eventCount) {
        return buildSessionUsageArtifacts(found.cachedRawEvents, found.summary.agent, this.config);
      }
      const parsed = this.parserRegistry.parseFileSync(found.file, found.summary.parser);
      return buildSessionUsageArtifacts(parsed.events, parsed.agent, this.config);
    })();
    if (this.config.retention.strategy === "full_memory" || found.summary.residentTier === "hot") {
      found.usageArtifacts = artifacts;
    }
    return artifacts;
  }

  getTracePage(id: string, options: TracePageOptions = {}): TracePage {
    const detail = this.getSessionDetail(id);
    const includeMeta = options.includeMeta ?? this.config.scan.includeMetaDefault;
    const includeUsage = options.includeUsage ?? false;
    const usagePoints = this.getSessionUsageArtifacts(id).usagePoints;
    const filtered = includeMeta
      ? detail.events
      : includeUsage
        ? (() => {
            const usageIds = collectUsageCheckpointEventIds(usagePoints);
            return detail.events.filter((event) => event.eventKind !== "meta" || usageIds.has(event.eventId));
          })()
        : detail.events.filter((event) => event.eventKind !== "meta");
    const eventPayload = options.eventPayload ?? "full";

    const limit = Math.max(1, Math.min(5000, options.limit ?? this.config.scan.recentEventWindow));
    const { start, end } = tracePageRange(filtered.length, limit, options);
    const pageEvents = attachEventTokenUsage(filtered.slice(start, end), usagePoints);
    const events = eventPayload === "compact" ? pageEvents.map(compactEventForList) : pageEvents;

    return {
      summary: detail.summary,
      events,
      toc: buildToc(pageEvents),
      nextBefore: start > 0 ? String(start) : "",
      liveCursor: String(filtered.length),
      eventPayload,
      ...(options.after !== undefined ? { afterCursor: String(start) } : {}),
    };
  }

  getTraceEvent(id: string, eventId: string, options: Pick<TracePageOptions, "includeMeta" | "includeUsage"> = {}): NormalizedEvent {
    const detail = this.getSessionDetail(id);
    const includeMeta = options.includeMeta ?? this.config.scan.includeMetaDefault;
    const includeUsage = options.includeUsage ?? false;
    const rawFound = detail.events.find((event) => event.eventId === eventId);
    if (!rawFound) {
      throw new Error(`unknown trace event: ${eventId}`);
    }
    const found = attachSingleEventTokenUsage(rawFound, this.getSessionUsageArtifacts(id).usagePoints);
    if (!includeMeta && found.eventKind === "meta" && !(includeUsage && found.modelUsage)) {
      throw new Error(`unknown trace event: ${eventId}`);
    }
    return found;
  }

  resolveId(candidate: string): string {
    if (this.entries.has(candidate)) {
      return candidate;
    }
    const bySession = this.getSummaries().filter((summary) => summary.sessionId === candidate);
    if (bySession.length > 0) {
      return preferMainSession(bySession, candidate).id;
    }
    throw new Error(`unknown trace/session: ${candidate}`);
  }

  /**
   * Hydrates, right away, startup files still waiting for background hydration whose
   * file name contains the candidate (a session id), so a session asked for by id
   * resolves before the background fill reaches it. Returns whether any were loaded.
   */
  async hydrateMatching(candidate: string): Promise<boolean> {
    if (candidate.length < MIN_HYDRATE_MATCH_LENGTH || !this.hasPendingHydrationWork()) return false;
    const matches = this.pendingHydrationFiles.filter(
      (file) => this.pendingHydrationIds.has(file.id) && path.basename(file.path).includes(candidate),
    );
    const nowMs = Date.now();
    for (const file of matches) {
      this.pendingHydrationIds.delete(file.id);
      this.pendingHydrationPaths.delete(file.path);
      await this.upsertFile(file, nowMs);
    }
    if (matches.length > 0) {
      this.reconcileParentTraceLinks({ mode: "emit" });
    }
    return matches.length > 0;
  }
}

/** Page bounds: `after` tails forward from a cursor, else the page ends at `before` (or the end). */
function tracePageRange(total: number, limit: number, options: TracePageOptions): { start: number; end: number } {
  if (options.after !== undefined) {
    const start = clampCursor(options.after, total);
    return { start, end: Math.min(total, start + limit) };
  }
  const end = options.before ? clampCursor(options.before, total) : total;
  return { start: Math.max(0, end - limit), end };
}

function clampCursor(cursor: string, total: number): number {
  const value = Number(cursor);
  return Number.isFinite(value) ? Math.max(0, Math.min(total, Math.trunc(value))) : total;
}

/**
 * Among traces sharing a session id, the session's own file: Claude subagent logs
 * (`subagents/`) carry their parent's session id, and the main log is named after it.
 */
function preferMainSession(summaries: TraceSummary[], sessionId: string): TraceSummary {
  const rank = (summary: TraceSummary): number => {
    const normalized = summary.path.replace(/\\/g, "/");
    const subagent = normalized.includes("/subagents/") ? 2 : 0;
    const named = path.basename(normalized).includes(sessionId) ? 0 : 1;
    return subagent + named;
  };
  return summaries.reduce((best, summary) => (rank(summary) < rank(best) ? summary : best));
}
