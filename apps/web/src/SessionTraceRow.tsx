import { memo, useEffect, useRef, useState, type CSSProperties } from "react";
import type { SessionActivityStatus, TraceSummary } from "@agentlens/contracts";
import type { SubagentRollup } from "./subagent-tree.js";
import { formatUsd, formatUsdCompact, iconForAgent, pathTail } from "./view-model.js";

const ACTIVITY_BIN_COUNT = 12;
const ACTIVITY_SPARKLINE_WIDTH = 56;
const ACTIVITY_SPARKLINE_HEIGHT = 18;
const ACTIVITY_SPARKLINE_PADDING = 1.5;
const COMPOSITION_PIE_SIZE = 18;
const COMPOSITION_PIE_CENTER = COMPOSITION_PIE_SIZE / 2;
const COMPOSITION_PIE_RADIUS = COMPOSITION_PIE_CENTER - 0.6;
const TRACE_ROW_PULSE_MS = 940;

interface SessionTraceRowProps {
  trace: TraceSummary;
  activityStatus: SessionActivityStatus;
  isActive: boolean;
  isPathExpanded: boolean;
  isEntering: boolean;
  isOpening: boolean;
  isStopping: boolean;
  openError: string;
  stopError: string;
  pulseSeq: number;
  nowMs: number;
  onSelect: (traceId: string) => void;
  onOpen: (traceId: string) => void;
  onTogglePath: (traceId: string) => void;
  onStop: (traceId: string) => void;
  onFilterProject?: (projectName: string) => void;
  subagentDepth?: number;
  subagentRollup?: SubagentRollup | undefined;
  subagentExpanded?: boolean;
  onToggleSubagents?: ((traceId: string) => void) | undefined;
  rowRef: (node: HTMLDivElement | null) => void;
  fmtTime: (ms: number | null) => string;
}

interface ActivitySparklineModel {
  bins: number[];
  isFlat: boolean;
  mode: "time" | "event_index";
  windowMinutes: number | undefined;
  binMinutes: number | undefined;
  linePoints: string;
  areaPath: string;
}

interface ActivityHoverSection {
  key: string;
  x: number;
  width: number;
  tooltip: string;
}

type CompositionSliceKey = "assistant" | "user" | "tool_use" | "tool_result";

interface CompositionSlice {
  key: CompositionSliceKey;
  path: string;
}

interface CompositionPieModel {
  assistantCount: number;
  userCount: number;
  toolUseCount: number;
  toolResultCount: number;
  total: number;
  isEmpty: boolean;
  slices: CompositionSlice[];
}

interface CompactAgeLabel {
  short: string;
  long: string;
}

async function copyPathText(path: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(path);
    return;
  }

  const hiddenField = document.createElement("textarea");
  hiddenField.value = path;
  hiddenField.setAttribute("readonly", "true");
  hiddenField.style.position = "fixed";
  hiddenField.style.opacity = "0";
  hiddenField.style.pointerEvents = "none";
  document.body.append(hiddenField);
  hiddenField.select();
  if (typeof document.execCommand === "function") {
    document.execCommand("copy");
  }
  hiddenField.remove();
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function sanitizeCount(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function pluralize(value: number, unit: string): string {
  return `${value} ${unit}${value === 1 ? "" : "s"}`;
}

function formatCompactAge(lastEventTs: number | null, nowMs: number): CompactAgeLabel | null {
  if (typeof lastEventTs !== "number" || !Number.isFinite(lastEventTs)) return null;
  const deltaSeconds = Math.floor(Math.max(0, nowMs - lastEventTs) / 1_000);

  if (deltaSeconds < 10) {
    return { short: "now", long: "Last event just now" };
  }
  if (deltaSeconds < 60) {
    return {
      short: `${deltaSeconds}s`,
      long: `Last event ${pluralize(deltaSeconds, "second")} ago`,
    };
  }
  if (deltaSeconds < 3_600) {
    const minutes = Math.floor(deltaSeconds / 60);
    return {
      short: `${minutes}m`,
      long: `Last event ${pluralize(minutes, "minute")} ago`,
    };
  }
  if (deltaSeconds < 86_400) {
    const hours = Math.floor(deltaSeconds / 3_600);
    return {
      short: `${hours}h`,
      long: `Last event ${pluralize(hours, "hour")} ago`,
    };
  }
  if (deltaSeconds < 604_800) {
    const days = Math.floor(deltaSeconds / 86_400);
    return {
      short: `${days}d`,
      long: `Last event ${pluralize(days, "day")} ago`,
    };
  }
  if (deltaSeconds < 2_592_000) {
    const weeks = Math.floor(deltaSeconds / 604_800);
    return {
      short: `${weeks}w`,
      long: `Last event ${pluralize(weeks, "week")} ago`,
    };
  }
  if (deltaSeconds < 31_536_000) {
    const months = Math.floor(deltaSeconds / 2_592_000);
    return {
      short: `${months}mo`,
      long: `Last event ${pluralize(months, "month")} ago`,
    };
  }
  const years = Math.floor(deltaSeconds / 31_536_000);
  return {
    short: `${years}y`,
    long: `Last event ${pluralize(years, "year")} ago`,
  };
}

function sanitizeActivityBins(rawBins: number[] | undefined): number[] {
  const numericBins = Array.isArray(rawBins)
    ? rawBins
        .filter((value) => typeof value === "number" && Number.isFinite(value))
        .map((value) => clamp01(value))
    : [];
  if (numericBins.length > ACTIVITY_BIN_COUNT) return numericBins.slice(-ACTIVITY_BIN_COUNT);
  if (numericBins.length === 0) return Array.from({ length: ACTIVITY_BIN_COUNT }, () => 0);
  return numericBins;
}

function formatBinMinutes(minutes: number): string {
  if (Number.isInteger(minutes)) return String(minutes);
  return minutes.toFixed(1).replace(/\.0$/, "");
}

function buildActivitySparkline(trace: TraceSummary): ActivitySparklineModel {
  const bins = sanitizeActivityBins(trace.activityBins);
  const mode = trace.activityBinsMode === "event_index" ? "event_index" : "time";
  const windowMinutes =
    typeof trace.activityWindowMinutes === "number" && Number.isFinite(trace.activityWindowMinutes) && trace.activityWindowMinutes > 0
      ? trace.activityWindowMinutes
      : undefined;
  const binMinutes =
    typeof trace.activityBinMinutes === "number" && Number.isFinite(trace.activityBinMinutes) && trace.activityBinMinutes > 0
      ? trace.activityBinMinutes
      : windowMinutes && bins.length > 0
        ? windowMinutes / bins.length
        : undefined;
  const isFlat = bins.every((value) => value <= 0);

  const baselineY = ACTIVITY_SPARKLINE_HEIGHT - ACTIVITY_SPARKLINE_PADDING;
  const chartHeight = ACTIVITY_SPARKLINE_HEIGHT - ACTIVITY_SPARKLINE_PADDING * 2;
  const xStep = bins.length > 1 ? ACTIVITY_SPARKLINE_WIDTH / (bins.length - 1) : ACTIVITY_SPARKLINE_WIDTH;
  const points = bins.map((value, index) => {
    const x = index * xStep;
    const y = baselineY - value * chartHeight;
    return { x, y };
  });

  const linePoints = points.map((point) => `${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(" ");
  const areaPath = [
    `M ${points[0]?.x.toFixed(2) ?? "0.00"},${baselineY.toFixed(2)}`,
    ...points.map((point) => `L ${point.x.toFixed(2)},${point.y.toFixed(2)}`),
    `L ${(points[points.length - 1]?.x ?? ACTIVITY_SPARKLINE_WIDTH).toFixed(2)},${baselineY.toFixed(2)}`,
    "Z",
  ].join(" ");

  return {
    bins,
    isFlat,
    mode,
    windowMinutes,
    binMinutes,
    linePoints,
    areaPath,
  };
}

function describeActivity(sparkline: ActivitySparklineModel): string {
  const peak = Math.round(Math.max(...sparkline.bins) * 100);
  const latest = Math.round((sparkline.bins[sparkline.bins.length - 1] ?? 0) * 100);

  if (sparkline.mode === "event_index") {
    if (sparkline.isFlat) {
      return "Activity trend: timestamp data unavailable; event-order density is flat.";
    }
    return `Activity trend: event-order density fallback, peak ${peak}% and latest ${latest}%.`;
  }

  if (sparkline.isFlat) {
    return "Activity trend: no timestamped activity across this session lifetime.";
  }
  if (sparkline.windowMinutes && sparkline.binMinutes) {
    return `Activity trend: peak ${peak}% and latest ${latest}% over this session lifetime (${Math.round(sparkline.windowMinutes)} minutes) in ${formatBinMinutes(sparkline.binMinutes)}-minute bins.`;
  }
  return `Activity trend: peak ${peak}% and latest ${latest}% over this session lifetime.`;
}

function describeActivitySectionTooltip(
  trace: TraceSummary,
  sparkline: ActivitySparklineModel,
  sectionIndex: number,
  fmtTime: (ms: number | null) => string,
): string {
  const level = Math.round((sparkline.bins[sectionIndex] ?? 0) * 100);
  const sectionCount = Math.max(1, sparkline.bins.length);
  const firstTs = trace.firstEventTs ?? null;
  const lastTs = trace.lastEventTs ?? null;

  if (
    sparkline.mode === "time" &&
    typeof firstTs === "number" &&
    Number.isFinite(firstTs) &&
    typeof lastTs === "number" &&
    Number.isFinite(lastTs) &&
    lastTs > firstTs
  ) {
    const spanMs = lastTs - firstTs;
    const sectionStartMs = Math.round(firstTs + (sectionIndex / sectionCount) * spanMs);
    const sectionEndMs =
      sectionIndex >= sectionCount - 1
        ? lastTs
        : Math.round(firstTs + ((sectionIndex + 1) / sectionCount) * spanMs);
    return `Activity ${level}%\n${fmtTime(sectionStartMs)} to ${fmtTime(sectionEndMs)}`;
  }

  if (
    typeof firstTs === "number" &&
    Number.isFinite(firstTs) &&
    typeof lastTs === "number" &&
    Number.isFinite(lastTs) &&
    lastTs === firstTs
  ) {
    return `Activity ${level}%\n${fmtTime(firstTs)}`;
  }

  return `Activity ${level}%\nTimestamp unavailable for this section`;
}

function buildActivityHoverSections(
  trace: TraceSummary,
  sparkline: ActivitySparklineModel,
  fmtTime: (ms: number | null) => string,
): ActivityHoverSection[] {
  if (sparkline.bins.length <= 0) return [];
  const sectionWidth = ACTIVITY_SPARKLINE_WIDTH / sparkline.bins.length;
  return sparkline.bins.map((_, index) => ({
    key: `section-${index}`,
    x: index * sectionWidth,
    width: sectionWidth,
    tooltip: describeActivitySectionTooltip(trace, sparkline, index, fmtTime),
  }));
}

function formatRatioPercent(count: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((count / total) * 100);
}

function polarPoint(angleRad: number): { x: number; y: number } {
  return {
    x: COMPOSITION_PIE_CENTER + COMPOSITION_PIE_RADIUS * Math.cos(angleRad),
    y: COMPOSITION_PIE_CENTER + COMPOSITION_PIE_RADIUS * Math.sin(angleRad),
  };
}

function fullCircleSlicePath(): string {
  const topY = COMPOSITION_PIE_CENTER - COMPOSITION_PIE_RADIUS;
  const bottomY = COMPOSITION_PIE_CENTER + COMPOSITION_PIE_RADIUS;
  return [
    `M ${COMPOSITION_PIE_CENTER.toFixed(2)} ${COMPOSITION_PIE_CENTER.toFixed(2)}`,
    `L ${COMPOSITION_PIE_CENTER.toFixed(2)} ${topY.toFixed(2)}`,
    `A ${COMPOSITION_PIE_RADIUS.toFixed(2)} ${COMPOSITION_PIE_RADIUS.toFixed(2)} 0 1 1 ${COMPOSITION_PIE_CENTER.toFixed(2)} ${bottomY.toFixed(2)}`,
    `A ${COMPOSITION_PIE_RADIUS.toFixed(2)} ${COMPOSITION_PIE_RADIUS.toFixed(2)} 0 1 1 ${COMPOSITION_PIE_CENTER.toFixed(2)} ${topY.toFixed(2)}`,
    "Z",
  ].join(" ");
}

function pieSlicePath(startAngle: number, endAngle: number): string {
  const delta = Math.max(0, endAngle - startAngle);
  if (delta >= Math.PI * 2 - 1e-6) {
    return fullCircleSlicePath();
  }

  const start = polarPoint(startAngle);
  const end = polarPoint(endAngle);
  const largeArcFlag = delta > Math.PI ? 1 : 0;
  return [
    `M ${COMPOSITION_PIE_CENTER.toFixed(2)} ${COMPOSITION_PIE_CENTER.toFixed(2)}`,
    `L ${start.x.toFixed(2)} ${start.y.toFixed(2)}`,
    `A ${COMPOSITION_PIE_RADIUS.toFixed(2)} ${COMPOSITION_PIE_RADIUS.toFixed(2)} 0 ${largeArcFlag} 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`,
    "Z",
  ].join(" ");
}

function buildCompositionPie(trace: TraceSummary): CompositionPieModel {
  const counts = trace.eventKindCounts;
  const assistantCount = sanitizeCount(counts.assistant);
  const userCount = sanitizeCount(counts.user);
  const toolUseCount = sanitizeCount(counts.tool_use);
  const toolResultCount = sanitizeCount(counts.tool_result);
  const total = assistantCount + userCount + toolUseCount + toolResultCount;

  if (total <= 0) {
    return {
      assistantCount,
      userCount,
      toolUseCount,
      toolResultCount,
      total: 0,
      isEmpty: true,
      slices: [],
    };
  }

  const ordered: Array<{ key: CompositionSliceKey; count: number }> = [
    { key: "assistant", count: assistantCount },
    { key: "user", count: userCount },
    { key: "tool_use", count: toolUseCount },
    { key: "tool_result", count: toolResultCount },
  ];

  let cursor = -Math.PI / 2;
  const slices: CompositionSlice[] = [];
  for (const item of ordered) {
    if (item.count <= 0) continue;
    const ratio = item.count / total;
    const nextCursor = cursor + ratio * Math.PI * 2;
    slices.push({
      key: item.key,
      path: pieSlicePath(cursor, nextCursor),
    });
    cursor = nextCursor;
  }

  return {
    assistantCount,
    userCount,
    toolUseCount,
    toolResultCount,
    total,
    isEmpty: false,
    slices,
  };
}

function describeComposition(pie: CompositionPieModel): string {
  if (pie.isEmpty) {
    return "Event mix: no user, assistant, tool use, or tool result events yet.";
  }
  const assistantPercent = formatRatioPercent(pie.assistantCount, pie.total);
  const userPercent = formatRatioPercent(pie.userCount, pie.total);
  const toolUsePercent = formatRatioPercent(pie.toolUseCount, pie.total);
  const toolResultPercent = formatRatioPercent(pie.toolResultCount, pie.total);
  return `Event mix: assistant ${assistantPercent}%, user ${userPercent}%, tool use ${toolUsePercent}%, tool result ${toolResultPercent}%.`;
}

function describeCompositionTooltip(pie: CompositionPieModel): string {
  if (pie.isEmpty) {
    return "No user, assistant, tool use, or tool result events yet.";
  }
  const assistantPercent = formatRatioPercent(pie.assistantCount, pie.total);
  const userPercent = formatRatioPercent(pie.userCount, pie.total);
  const toolUsePercent = formatRatioPercent(pie.toolUseCount, pie.total);
  const toolResultPercent = formatRatioPercent(pie.toolResultCount, pie.total);
  return [
    `Assistant: ${pie.assistantCount} (${assistantPercent}%)`,
    `User: ${pie.userCount} (${userPercent}%)`,
    `Tool use: ${pie.toolUseCount} (${toolUsePercent}%)`,
    `Tool result: ${pie.toolResultCount} (${toolResultPercent}%)`,
    `Total: ${pie.total}`,
  ].join("\n");
}

function SessionTraceRowComponent(props: SessionTraceRowProps): JSX.Element {
  const {
    trace,
    activityStatus,
    isActive,
    isPathExpanded,
    isEntering,
    isOpening,
    isStopping,
    openError,
    stopError,
    pulseSeq,
    nowMs,
    onSelect,
    onOpen,
    onTogglePath,
    onStop,
    onFilterProject,
    subagentDepth = 0,
    subagentRollup,
    subagentExpanded = false,
    onToggleSubagents,
    rowRef,
    fmtTime,
  } = props;
  const isNestedSubagent = subagentDepth > 0;
  const isOrphanSubagent = !isNestedSubagent && Boolean(trace.parentSessionId);
  const subagentCount = subagentRollup?.totalSubagents ?? 0;
  const runningSubagents = subagentRollup?.runningSubagents ?? 0;
  const effectiveStatus: SessionActivityStatus =
    subagentRollup && subagentCount > 0 ? subagentRollup.effectiveStatus : activityStatus;
  const subagentRunningOnly = effectiveStatus === "running" && activityStatus !== "running";
  const traceIcon = iconForAgent(trace.agent);
  const rawSessionId = trace.sessionId || trace.id;
  const displayTitle = trace.title?.trim() || "";
  const latestPrompt = trace.latestUserPrompt?.trim() || "";
  const lastAction = trace.lastAction?.trim() || "";
  const showLastAction = Boolean(lastAction && (effectiveStatus !== "idle" || latestPrompt));
  const showCurrentFocus = Boolean(latestPrompt || showLastAction);
  const projectName = !isNestedSubagent ? (trace.projectName?.trim() || "") : "";
  const subagentRoleLabel = (isNestedSubagent || isOrphanSubagent) ? (trace.subagentRole?.trim() || "subagent") : "";
  const sessionName = displayTitle || rawSessionId;
  const sessionNameTooltip = displayTitle
    ? [
        displayTitle,
        latestPrompt ? `Latest: ${latestPrompt}` : "",
        lastAction ? `Last action: ${lastAction}` : "",
        trace.cwd || trace.projectName?.trim() || "",
        rawSessionId,
      ]
        .filter(Boolean)
        .join("\n")
    : rawSessionId;
  const shortSessionId =
    rawSessionId && !rawSessionId.includes("/") && !rawSessionId.includes("\\")
      ? rawSessionId.length > 10
        ? rawSessionId.slice(0, 8)
        : rawSessionId
      : "";
  const tailPath = pathTail(trace.path);
  const compactPathLabel =
    tailPath === "transcript.jsonl" && shortSessionId
      ? `${shortSessionId}/${tailPath}`
      : displayTitle && shortSessionId && !tailPath.includes(shortSessionId)
        ? `${shortSessionId} · ${tailPath}`
        : tailPath;
  const startMs = trace.firstEventTs ?? null;
  const updatedMs =
    typeof trace.lastEventTs === "number" && Number.isFinite(trace.lastEventTs) && trace.lastEventTs > 0
      ? trace.lastEventTs
      : trace.mtimeMs;
  const lastEventAge = formatCompactAge(trace.lastEventTs ?? null, nowMs);
  const statusClass =
    effectiveStatus === "waiting_input"
      ? "status-waiting"
      : effectiveStatus === "running"
        ? "status-running"
        : "status-idle";
  const statusLabel =
    effectiveStatus === "waiting_input" ? "Waiting" : effectiveStatus === "running" ? "Running" : "Idle";
  const activitySparkline = buildActivitySparkline(trace);
  const activityHoverSections = buildActivityHoverSections(trace, activitySparkline, fmtTime);
  const compositionPie = buildCompositionPie(trace);
  const compositionTooltip = describeCompositionTooltip(compositionPie);
  const displayCostUsd =
    subagentRollup && subagentCount > 0 && subagentRollup.combinedCostUsd !== null
      ? subagentRollup.combinedCostUsd
      : trace.costEstimateUsd;
  const compactCost =
    typeof displayCostUsd === "number" && Number.isFinite(displayCostUsd) && displayCostUsd > 0
      ? formatUsdCompact(displayCostUsd)
      : "";
  const hasOwnCost =
    typeof trace.costEstimateUsd === "number" && Number.isFinite(trace.costEstimateUsd) && trace.costEstimateUsd >= 0;
  const costTooltip =
    subagentRollup && subagentCount > 0 && subagentRollup.subagentsCostUsd !== null && subagentRollup.subagentsCostUsd > 0
      ? hasOwnCost
        ? `Estimated cost: ${formatUsd(displayCostUsd)} (${formatUsd(trace.costEstimateUsd)} session + ${formatUsd(subagentRollup.subagentsCostUsd)} across ${pluralize(subagentCount, "subagent")})`
        : `Estimated cost: ${formatUsd(displayCostUsd)} (across ${pluralize(subagentCount, "subagent")})`
      : `Estimated cost: ${formatUsd(displayCostUsd)}`;
  const ctxPct =
    typeof trace.contextWindowPct === "number" && Number.isFinite(trace.contextWindowPct)
      ? Math.max(0, Math.min(100, trace.contextWindowPct))
      : null;
  const ctxTone = ctxPct != null ? (ctxPct >= 90 ? "ctx-high" : ctxPct >= 75 ? "ctx-warn" : "") : "";
  const pulseRafRef = useRef<number | null>(null);
  const pulseClearTimerRef = useRef<number | null>(null);
  const latestPulseSeqRef = useRef(0);
  const [isPulseActive, setIsPulseActive] = useState(false);

  useEffect(() => {
    if (pulseSeq <= 0 || pulseSeq === latestPulseSeqRef.current) return;
    latestPulseSeqRef.current = pulseSeq;

    if (pulseRafRef.current !== null) {
      window.cancelAnimationFrame(pulseRafRef.current);
      pulseRafRef.current = null;
    }
    if (pulseClearTimerRef.current !== null) {
      window.clearTimeout(pulseClearTimerRef.current);
      pulseClearTimerRef.current = null;
    }

    // Drop + re-add class to restart the pulse animation without remounting the row.
    setIsPulseActive(false);
    pulseRafRef.current = window.requestAnimationFrame(() => {
      pulseRafRef.current = null;
      setIsPulseActive(true);
      pulseClearTimerRef.current = window.setTimeout(() => {
        pulseClearTimerRef.current = null;
        setIsPulseActive(false);
      }, TRACE_ROW_PULSE_MS);
    });
  }, [pulseSeq]);

  useEffect(
    () => () => {
      if (pulseRafRef.current !== null) {
        window.cancelAnimationFrame(pulseRafRef.current);
        pulseRafRef.current = null;
      }
      if (pulseClearTimerRef.current !== null) {
        window.clearTimeout(pulseClearTimerRef.current);
        pulseClearTimerRef.current = null;
      }
    },
    [],
  );

  return (
    <div
      className={`trace-row ${statusClass} ${isActive ? "active" : ""} ${isEntering ? "trace-row-enter" : ""}${isNestedSubagent ? " is-subagent-row" : ""}`}
      data-trace-id={trace.id}
      data-subagent-depth={subagentDepth > 0 ? String(subagentDepth) : undefined}
      style={subagentDepth > 0 ? ({ "--subagent-depth": Math.min(subagentDepth, 4) } as CSSProperties) : undefined}
      ref={rowRef}
      onClick={() => onSelect(trace.id)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect(trace.id);
        }
      }}
      role="button"
      tabIndex={0}
    >
      <div className={`trace-row-inner ${isPulseActive ? "pulse" : ""}`}>
        <div className="trace-topline">
          <div className="trace-title-group">
            {subagentRoleLabel && (
              <span className="trace-subagent-role mono" title={`Subagent role: ${subagentRoleLabel}`}>
                <span aria-hidden="true">↳</span>
                {subagentRoleLabel}
              </span>
            )}
            {projectName && (
              <button
                type="button"
                className="trace-project-pill mono"
                title={trace.cwd ? `Filter by project: ${trace.cwd}` : `Filter by project: ${projectName}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onFilterProject?.(projectName);
                }}
              >
                {projectName}
              </button>
            )}
            <span className={`trace-session-name ${displayTitle ? "is-titled" : "mono"}`} title={sessionNameTooltip}>
              {sessionName}
            </span>
          </div>
          <div className="trace-topline-right">
            {effectiveStatus === "running" && (
              <span
                className="trace-running-indicator"
                role="img"
                aria-label={subagentRunningOnly ? "Subagent active" : "Session active"}
                title={subagentRunningOnly ? "Subagent active" : "Session active"}
              >
                <svg className="trace-running-spinner" viewBox="0 0 14 14" aria-hidden="true">
                  <circle className="trace-running-spinner-track" cx="7" cy="7" r="5.2" />
                  <circle className="trace-running-spinner-head" cx="7" cy="7" r="5.2" />
                </svg>
              </span>
            )}
            <span
              className={`trace-status-chip mono ${statusClass}`}
              title={subagentRunningOnly ? "Active subagent running" : undefined}
            >
              {statusLabel}
            </span>
            <button
              type="button"
              className={`trace-open-button mono ${isOpening ? "pending" : ""}`}
              onClick={(event) => {
                event.stopPropagation();
                onOpen(trace.id);
              }}
              aria-label={isOpening ? "Opening terminal pane" : "Open terminal pane"}
              title={isOpening ? "Opening terminal pane…" : "Open terminal pane"}
              disabled={isOpening}
            >
              <svg className="trace-open-icon" viewBox="0 0 14 14" aria-hidden="true">
                <path
                  d="M4 4.5h6M10 4.5v6M10 4.5L4.6 9.9"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <rect x="2.2" y="2.2" width="9.6" height="9.6" rx="1.6" fill="none" stroke="currentColor" strokeWidth="1.1" />
              </svg>
            </button>
            <button
              type="button"
              className={`trace-stop-button mono ${isStopping ? "pending" : ""}`}
              onClick={(event) => {
                event.stopPropagation();
                onStop(trace.id);
              }}
              aria-label={isStopping ? "Stopping session process" : "Stop session process"}
              title={isStopping ? "Stopping session process…" : "Stop session process"}
              disabled={isStopping}
            >
              <svg className="trace-stop-icon" viewBox="0 0 14 14" aria-hidden="true">
                <circle cx="7" cy="7" r="5.2" fill="none" stroke="currentColor" strokeWidth="1.2" />
                <rect x="5.1" y="5.1" width="3.8" height="3.8" rx="0.5" fill="currentColor" />
              </svg>
            </button>
            <span className="trace-agent-chip mono">{trace.agent}</span>
          </div>
        </div>
        {showCurrentFocus && (
          <div className="trace-current-focus">
            {latestPrompt && (
              <span className="trace-focus-prompt" title={`Latest prompt: ${latestPrompt}`}>
                <span className="trace-focus-arrow" aria-hidden="true">↳</span>
                <span className="trace-focus-text">{latestPrompt}</span>
              </span>
            )}
            {showLastAction && (
              <span
                className={`trace-focus-action mono ${activityStatus === "running" ? "is-running" : ""}`}
                title={`Latest tool action: ${lastAction}`}
              >
                {lastAction}
              </span>
            )}
          </div>
        )}
        <div className="trace-time-grid mono">
          <span className="trace-time-label">updated</span>
          <span className="trace-time-value">{fmtTime(updatedMs)}</span>
          <span className="trace-time-label">start</span>
          <span className="trace-time-value">{fmtTime(startMs)}</span>
          <span className="trace-time-graph-wrap">
            {lastEventAge && (
              <span
                className={`trace-last-event-chip mono ${statusClass}`}
                title={lastEventAge.long}
                aria-label={lastEventAge.long}
              >
                {lastEventAge.short}
              </span>
            )}
            <span className="trace-composition-wrap">
              <svg
                className="trace-composition-pie"
                viewBox={`0 0 ${COMPOSITION_PIE_SIZE} ${COMPOSITION_PIE_SIZE}`}
                role="img"
                aria-label={describeComposition(compositionPie)}
                data-total={compositionPie.total}
                data-assistant-count={compositionPie.assistantCount}
                data-user-count={compositionPie.userCount}
                data-tool-use-count={compositionPie.toolUseCount}
                data-tool-result-count={compositionPie.toolResultCount}
              >
                {compositionPie.isEmpty ? (
                  <circle
                    className="trace-composition-empty"
                    cx={COMPOSITION_PIE_CENTER}
                    cy={COMPOSITION_PIE_CENTER}
                    r={COMPOSITION_PIE_RADIUS}
                  />
                ) : (
                  compositionPie.slices.map((slice) => (
                    <path key={slice.key} className={`trace-composition-slice ${slice.key}`} d={slice.path} />
                  ))
                )}
                <circle
                  className="trace-composition-outline"
                  cx={COMPOSITION_PIE_CENTER}
                  cy={COMPOSITION_PIE_CENTER}
                  r={COMPOSITION_PIE_RADIUS}
                />
              </svg>
              <span className="trace-composition-tooltip mono" aria-hidden="true">
                {compositionTooltip}
              </span>
            </span>
            <svg
              className={`trace-activity-sparkline ${statusClass} ${activitySparkline.isFlat ? "is-flat" : ""}`}
              viewBox={`0 0 ${ACTIVITY_SPARKLINE_WIDTH} ${ACTIVITY_SPARKLINE_HEIGHT}`}
              role="img"
              aria-label={describeActivity(activitySparkline)}
              data-flat={activitySparkline.isFlat ? "true" : "false"}
              data-point-count={activitySparkline.bins.length}
              data-mode={activitySparkline.mode}
            >
              <line
                className="trace-activity-baseline"
                x1={0}
                y1={ACTIVITY_SPARKLINE_HEIGHT - ACTIVITY_SPARKLINE_PADDING}
                x2={ACTIVITY_SPARKLINE_WIDTH}
                y2={ACTIVITY_SPARKLINE_HEIGHT - ACTIVITY_SPARKLINE_PADDING}
              />
              <path className="trace-activity-area" d={activitySparkline.areaPath} />
              <polyline className="trace-activity-line" points={activitySparkline.linePoints} />
              {activityHoverSections.map((section) => (
                <rect
                  key={section.key}
                  className="trace-activity-hover-zone"
                  x={section.x}
                  y={0}
                  width={section.width}
                  height={ACTIVITY_SPARKLINE_HEIGHT}
                >
                  <title>{section.tooltip}</title>
                </rect>
              ))}
            </svg>
          </span>
        </div>
        <div className="trace-footer">
          <div className={`trace-path-box ${isPathExpanded ? "expanded" : ""}`}>
            <button
              type="button"
              className="trace-path-toggle mono"
              onClick={(event) => {
                event.stopPropagation();
                onTogglePath(trace.id);
              }}
              aria-label={isPathExpanded ? "Collapse full log path" : "Expand full log path"}
              aria-expanded={isPathExpanded}
            >
              path
            </button>
            <span className={`trace-path-text mono ${isPathExpanded ? "expanded" : ""}`} title={trace.path}>
              {isPathExpanded ? trace.path : compactPathLabel}
            </span>
            {isPathExpanded && (
              <button
                type="button"
                className="trace-path-copy"
                onClick={(event) => {
                  event.stopPropagation();
                  void copyPathText(trace.path).catch(() => {});
                }}
                aria-label="Copy full log path"
                title="Copy full log path"
              >
                <svg viewBox="0 0 14 14" aria-hidden="true">
                  <rect x="4" y="1.5" width="8.5" height="9.5" rx="1.4" fill="none" stroke="currentColor" />
                  <rect x="1.5" y="4" width="8.5" height="8.5" rx="1.4" fill="none" stroke="currentColor" />
                </svg>
              </button>
            )}
          </div>
          {subagentCount > 0 && onToggleSubagents && (
            <button
              type="button"
              className={`trace-subagent-toggle mono${runningSubagents > 0 ? " has-running" : ""}`}
              aria-expanded={subagentExpanded}
              aria-label={`${subagentExpanded ? "Collapse" : "Expand"} ${pluralize(subagentCount, "subagent")}`}
              title={
                runningSubagents > 0
                  ? `${runningSubagents} running across ${pluralize(subagentCount, "subagent")}`
                  : `${pluralize(subagentCount, "subagent")} linked to this session`
              }
              onClick={(event) => {
                event.stopPropagation();
                onToggleSubagents(trace.id);
              }}
            >
              {runningSubagents > 0 && <span className="trace-subagent-running-dot" aria-hidden="true" />}
              <span>
                {runningSubagents > 0
                  ? `${runningSubagents} running · ${pluralize(subagentCount, "subagent")}`
                  : pluralize(subagentCount, "subagent")}
              </span>
              <span className="trace-subagent-chevron" aria-hidden="true">
                {subagentExpanded ? "▾" : "▸"}
              </span>
            </button>
          )}
          {(compactCost || ctxPct != null) && (
            <span className="trace-row-vitals mono">
              {compactCost && (
                <span className="trace-row-cost" title={costTooltip}>
                  {compactCost}
                </span>
              )}
              {ctxPct != null && (
                <span className={`trace-row-ctx ${ctxTone}`} title={`Context window occupancy: ${ctxPct.toFixed(1)}%`}>
                  {`${Math.round(ctxPct)}% ctx`}
                </span>
              )}
            </span>
          )}
          <span className="trace-agent-icon-wrap">
            {traceIcon ? (
              <img className="trace-agent-icon" src={traceIcon} alt={`${trace.agent} icon`} loading="lazy" />
            ) : (
              <span className="trace-agent-fallback mono" role="img" aria-label="unknown agent">
                ?
              </span>
            )}
          </span>
        </div>
        {openError && (
          <div className="trace-open-error mono" role="status">
            {openError}
          </div>
        )}
        {stopError && (
          <div className="trace-stop-error mono" role="status">
            {stopError}
          </div>
        )}
      </div>
    </div>
  );
}

function areSessionTraceRowPropsEqual(prev: SessionTraceRowProps, next: SessionTraceRowProps): boolean {
  if (
    prev.trace !== next.trace ||
    prev.activityStatus !== next.activityStatus ||
    prev.isActive !== next.isActive ||
    prev.isPathExpanded !== next.isPathExpanded ||
    prev.isEntering !== next.isEntering ||
    prev.isOpening !== next.isOpening ||
    prev.isStopping !== next.isStopping ||
    prev.openError !== next.openError ||
    prev.stopError !== next.stopError ||
    prev.pulseSeq !== next.pulseSeq ||
    prev.onSelect !== next.onSelect ||
    prev.onOpen !== next.onOpen ||
    prev.onTogglePath !== next.onTogglePath ||
    prev.onStop !== next.onStop ||
    prev.onFilterProject !== next.onFilterProject ||
    prev.subagentDepth !== next.subagentDepth ||
    prev.subagentRollup !== next.subagentRollup ||
    prev.subagentExpanded !== next.subagentExpanded ||
    prev.onToggleSubagents !== next.onToggleSubagents ||
    prev.rowRef !== next.rowRef ||
    prev.fmtTime !== next.fmtTime
  ) {
    return false;
  }
  const prevAge = formatCompactAge(prev.trace.lastEventTs ?? null, prev.nowMs);
  const nextAge = formatCompactAge(next.trace.lastEventTs ?? null, next.nowMs);
  return prevAge?.short === nextAge?.short && prevAge?.long === nextAge?.long;
}

export const SessionTraceRow = memo(SessionTraceRowComponent, areSessionTraceRowPropsEqual);
