import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { EventKind, NormalizedEvent, TraceSummary } from "@agentlens/contracts";
import { buildAgentLoopTree, traceTreeMeasurements, type TraceTreeMeasurement, type TraceTreeNode } from "./trace-tree-model.js";
import { formatCompactNumber, formatUsd, formatUsdCompact, type TimelineSortDirection } from "./view-model.js";

interface TraceTreeProps {
  headerActions?: ReactNode;
  sessionSummary?: TraceSummary | null;
  keyboardNavigation?: "active" | "off";
  events: NormalizedEvent[];
  measurementEvents?: NormalizedEvent[];
  measurements?: Map<string, TraceTreeMeasurement>;
  selectedEventId: string;
  onSelectEvent: (eventId: string) => void;
}

const EVENT_ICONS: Record<EventKind | "model", string> = {
  user: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8M4 21v-2a8 8 0 0 1 16 0v2",
  assistant: "M5 4h14v12H9l-4 4V4m4 5h6m-6 3h4",
  reasoning: "M9 18h6m-5 3h4M8 14a6 6 0 1 1 8 0l-1 2H9l-1-2",
  tool_use: "m9 6-6 6 6 6m6-12 6 6-6 6m-2-15-2 18",
  tool_result: "M9 4H5v16h14V4h-4M9 3h6v4H9V3m-1 11 3 3 5-6",
  system: "M12 3 3 7v5c0 5 9 9 9 9s9-4 9-9V7l-9-4m0 5v5m0 3v1",
  compaction: "M4 4h16v4H4V4m2 8h12m-10 4h8m-6 4h4",
  meta: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18m0 7v7m0-10v.5",
  model: "M7 7h10v10H7V7m3-4v4m4-4v4m-4 10v4m4-4v4M3 10h4m-4 4h4m10-4h4m-4 4h4m-11-4h4v4h-4v-4",
};

const ROW_STEP = 160;
const EXPAND_ALL_MAX_ROWS = 640;
const TOOL_ARG_KEYS = ["command", "cmd", "file_path", "filePath", "path", "pattern", "query", "url", "target", "prompt", "description", "recipient", "text", "name"] as const;

function collapseSingleLine(value: string, maxLength: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, maxLength - 1)}…`;
}

function extractToolArgSnippet(event: NormalizedEvent): string {
  const rawArgs = event.toolArgsText?.trim();
  if (rawArgs) {
    if (rawArgs.startsWith("{")) {
      try {
        const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const key of TOOL_ARG_KEYS) {
            const candidate = parsed[key];
            if (typeof candidate === "string" && candidate.trim()) {
              return collapseSingleLine(candidate, 72);
            }
          }
          for (const candidate of Object.values(parsed)) {
            if (typeof candidate === "string" && candidate.trim()) {
              return collapseSingleLine(candidate, 72);
            }
          }
        }
      } catch { /* Fall through to plain text preview. */ }
    }
    return collapseSingleLine(rawArgs, 72);
  }
  const preview = event.preview?.trim() ?? "";
  if (!preview || preview === "[]") return "";
  const prefix = `${event.toolName || event.toolType}:`;
  const stripped = event.toolName && preview.toLowerCase().startsWith(prefix.toLowerCase())
    ? preview.slice(prefix.length).trim()
    : preview;
  if (!stripped || stripped.toLowerCase() === `tool ${event.toolName}`.toLowerCase()) return "";
  return collapseSingleLine(stripped, 72);
}

function extractErrorSnippet(event: NormalizedEvent): string {
  if (!event.hasError) return "";
  const source = event.toolResultText || event.preview || "";
  const firstLine = source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && line !== "{}" && line !== "[]");
  return firstLine ? collapseSingleLine(firstLine, 84) : "";
}

function filterTreeIteratively(tree: TraceTreeNode[], term: string): TraceTreeNode[] {
  const ordered: TraceTreeNode[] = [];
  const stack: TraceTreeNode[] = [...tree];
  while (stack.length) {
    const node = stack.pop()!;
    ordered.push(node);
    for (let i = node.children.length - 1; i >= 0; i--) {
      stack.push(node.children[i]!);
    }
  }
  const filteredByNode = new Map<TraceTreeNode, TraceTreeNode | null>();
  for (let i = ordered.length - 1; i >= 0; i--) {
    const node = ordered[i]!;
    const event = node.event;
    const keptChildren: TraceTreeNode[] = [];
    for (const child of node.children) {
      const kept = filteredByNode.get(child);
      if (kept) keptChildren.push(kept);
    }
    const text = [
      event.preview,
      event.searchText,
      event.eventKind,
      event.toolName,
      event.toolType,
      event.toolArgsText,
      event.toolResultText,
      event.modelUsage?.model,
      event.modelUsage ? `model call loop ${node.loopNumber ?? ""}` : "",
      `#${event.index}`,
    ]
      .join(" ")
      .toLowerCase();
    filteredByNode.set(node, text.includes(term) || keptChildren.length ? { ...node, children: keptChildren } : null);
  }
  const result: TraceTreeNode[] = [];
  for (const root of tree) {
    const kept = filteredByNode.get(root);
    if (kept) result.push(kept);
  }
  return result;
}

export function TraceTree({
  headerActions,
  sessionSummary,
  keyboardNavigation = "off",
  events,
  measurementEvents,
  measurements: providedMeasurements,
  selectedEventId,
  onSelectEvent,
}: TraceTreeProps): JSX.Element {
  const [query, setQuery] = useState("");
  const tree = useMemo(() => buildAgentLoopTree(events), [events]);
  const roots = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return tree;
    return filterTreeIteratively(tree, term);
  }, [tree, query]);
  const computedMeasurements = useMemo(
    () => (providedMeasurements ? null : traceTreeMeasurements(buildAgentLoopTree(measurementEvents ?? events))),
    [providedMeasurements, measurementEvents, events],
  );
  const measurements = providedMeasurements ?? computedMeasurements!;
  const loopHotspotScale = useMemo(() => {
    let maxCost = 0;
    let maxDuration = 0;
    for (const event of events) {
      if (!event.modelUsage) continue;
      const cost = event.modelUsage.costUsd ?? 0;
      if (cost > maxCost) maxCost = cost;
      const duration = measurements.get(event.eventId)?.durationSeconds ?? 0;
      if (duration > maxDuration) maxDuration = duration;
    }
    return { maxCost, maxDuration };
  }, [events, measurements]);
  const preferredGroup = useMemo(() => {
    for (const root of roots) {
      const pending = [root];
      while (pending.length) {
        const node = pending.pop()!;
        if (node.event.eventId === selectedEventId && root.children.length) return root.event.eventId;
        pending.push(...node.children);
      }
    }
    return [...roots].reverse().find(root => root.children.length)?.event.eventId ?? null;
  }, [roots, selectedEventId]);
  const [openGroupId, setOpenGroupId] = useState<string | null | undefined>(undefined);
  const openGroup = openGroupId === undefined ? preferredGroup : openGroupId;
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const isCollapsed = (node: TraceTreeNode, depth: number): boolean =>
    collapsed.has(node.event.eventId) || (depth === 0 && node.children.length > 0 && node.event.eventId !== openGroup);
  const branchIds = useMemo(() => {
    const ids: string[] = [];
    const pending = roots.filter(root => root.event.eventId === (openGroup || preferredGroup));
    while (pending.length) {
      const node = pending.pop()!;
      if (node.children.length) ids.push(node.event.eventId);
      pending.push(...node.children);
    }
    return ids;
  }, [roots, openGroup, preferredGroup]);
  const expandAll = !openGroup || branchIds.some(id => collapsed.has(id));
  const branchAction = expandAll ? "Expand group" : "Collapse group";
  const [limit, setLimit] = useState(ROW_STEP);
  const [sortDirection, setSortDirection] = useState<TimelineSortDirection>("latest-first");
  const scrollRef = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => {
    const result: { node: TraceTreeNode; depth: number }[] = [];
    const pending = roots.map((node) => ({ node, depth: 0 }));
    if (sortDirection === "first-latest") pending.reverse();
    while (pending.length && result.length <= limit) {
      const row = pending.pop()!;
      result.push(row);
      if (!isCollapsed(row.node, row.depth)) {
        for (let i = 0; i < row.node.children.length; i++) {
          const index = sortDirection === "latest-first" ? i : row.node.children.length - 1 - i;
          pending.push({ node: row.node.children[index]!, depth: row.depth + 1 });
        }
      }
    }
    return result;
  }, [roots, collapsed, limit, sortDirection, openGroup]);
  const visibleRows = useMemo(() => rows.slice(0, limit), [rows, limit]);
  useEffect(() => {
    if (keyboardNavigation !== "active") return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        return;
      }
      const delta = event.key === "ArrowDown" || event.key === "j" ? 1 : event.key === "ArrowUp" || event.key === "k" ? -1 : 0;
      if (delta === 0 || visibleRows.length === 0) return;
      event.preventDefault();
      const currentIndex = visibleRows.findIndex((row) => row.node.event.eventId === selectedEventId);
      const nextIndex = currentIndex === -1
        ? (delta > 0 ? 0 : visibleRows.length - 1)
        : Math.max(0, Math.min(visibleRows.length - 1, currentIndex + delta));
      const nextEventId = visibleRows[nextIndex]?.node.event.eventId;
      if (!nextEventId || nextEventId === selectedEventId) return;
      onSelectEvent(nextEventId);
      const container = scrollRef.current;
      if (container) {
        const nextRow = container.querySelector<HTMLElement>(`[data-tree-event-id="${CSS.escape ? CSS.escape(nextEventId) : nextEventId.replace(/"/g, '\\"')}"]`);
        nextRow?.scrollIntoView?.({ block: "nearest" });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [keyboardNavigation, onSelectEvent, selectedEventId, visibleRows]);
  return (
    <section className="panel trace-tree-panel" aria-label="Session trace tree">
      <div className="panel-head trace-tree-head">
        <div className="trace-tree-head-top">
          <h2>Trace tree</h2>
          <div className="trace-tree-head-actions">
            {headerActions}
            <button type="button" className="sort-toggle sort-icon" title={branchAction} aria-label={branchAction} disabled={!branchIds.length} onClick={() => {
              setOpenGroupId(expandAll ? openGroup || preferredGroup : null);
              setCollapsed(expandAll ? new Set() : new Set(branchIds));
              setLimit(expandAll ? Math.min(Math.max(ROW_STEP, events.length), EXPAND_ALL_MAX_ROWS) : ROW_STEP);
              if (!expandAll && scrollRef.current) scrollRef.current.scrollTop = 0;
            }}><svg viewBox="0 0 14 14" aria-hidden="true">{expandAll ? <path strokeWidth="1.25" d="M5.5 5.5 1 1m0 3V1h3m4.5 4.5L13 1m-3 0h3v3M5.5 8.5 1 13m0-3v3h3m4.5-4.5L13 13m-3 0h3v-3" /> : <path fill="currentColor" stroke="none" fillRule="evenodd" clipRule="evenodd" d="M13.4419 0.558058c0.2441 0.244078 0.2441 0.639802 0 0.883882L10.0089 4.875H12.5c0.3452 0 0.625 0.27982 0.625 0.625s-0.2798 0.625 -0.625 0.625h-4c-0.08474 0 -0.16555 -0.01687 -0.23924 -0.04742 -0.07372 -0.0305 -0.14278 -0.07572 -0.2027 -0.13564C7.93602 5.8199 7.875 5.65995 7.875 5.5v-4c0 -0.34518 0.27982 -0.625 0.625 -0.625s0.625 0.27982 0.625 0.625v2.49112L12.5581 0.558058c0.244 -0.244077 0.6398 -0.244077 0.8838 0ZM6.07758 8.26076c-0.03026 -0.07313 -0.075 -0.14168 -0.13421 -0.20127l-0.00143 -0.00143 -0.00143 -0.00143C5.82752 7.94437 5.67186 7.875 5.5 7.875h-4c-0.34518 0 -0.625 0.27982 -0.625 0.625s0.27982 0.625 0.625 0.625h2.49112L0.558058 12.5581c-0.244077 0.244 -0.244077 0.6398 0 0.8838 0.244078 0.2441 0.639802 0.2441 0.883882 0l3.43306 -3.433V12.5c0 0.3452 0.27982 0.625 0.625 0.625s0.625 -0.2798 0.625 -0.625v-4c0 -0.08474 -0.01687 -0.16555 -0.04742 -0.23924Zm3.93132 0.86424H12.5c0.3452 0 0.625 -0.27982 0.625 -0.625s-0.2798 -0.625 -0.625 -0.625h-4c-0.34518 0 -0.625 0.27982 -0.625 0.625v4c0 0.3452 0.27982 0.625 0.625 0.625s0.625 -0.2798 0.625 -0.625v-2.4911l3.4331 3.433c0.244 0.2441 0.6398 0.2441 0.8838 0 0.2441 -0.244 0.2441 -0.6398 0 -0.8838l-3.433 -3.4331ZM0.558058 0.558058c0.244078 -0.244077 0.639802 -0.244077 0.883882 0L4.875 3.99112V1.5c0 -0.34518 0.27982 -0.625 0.625 -0.625s0.625 0.27982 0.625 0.625v4c0 0.08474 -0.01687 0.16555 -0.04742 0.23924 -0.0305 0.07372 -0.07572 0.14278 -0.13564 0.2027 -0.12204 0.12204 -0.28199 0.18306 -0.44194 0.18306h-4c-0.34518 0 -0.625 -0.27982 -0.625 -0.625s0.27982 -0.625 0.625 -0.625h2.49112L0.558058 1.44194c-0.244077 -0.24408 -0.244077 -0.639804 0 -0.883882Z" />}</svg></button>
            <button type="button" className="sort-toggle sort-icon" title={`Order: ${sortDirection === "latest-first" ? "latest to first" : "first to latest"}. Click to reverse.`} aria-label={`Trace tree order: ${sortDirection === "latest-first" ? "latest to first" : "first to latest"}`} onClick={() => {
              setSortDirection(previous => previous === "latest-first" ? "first-latest" : "latest-first");
              setLimit(ROW_STEP);
              if (scrollRef.current) scrollRef.current.scrollTop = 0;
            }}><svg viewBox="0 0 24 24" aria-hidden="true"><path d={sortDirection === "latest-first" ? "M7 4v16m-4-4 4 4 4-4M14 5h7M14 10h5M14 15h3" : "M7 20V4m-4 4 4-4 4 4M14 5h3M14 10h5M14 15h7"} /></svg></button>
          </div>
        </div>
        <input type="search" className="search trace-tree-search" aria-label="Search trace tree" placeholder="Search traces, tools, or models" value={query} onChange={event => {
          setQuery(event.target.value);
          setCollapsed(new Set());
          setOpenGroupId(undefined);
          setLimit(ROW_STEP);
          if (scrollRef.current) scrollRef.current.scrollTop = 0;
        }} />
        {(() => {
          const totals = sessionSummary?.tokenTotals;
          const costLabel = sessionSummary ? formatUsdCompact(sessionSummary.costEstimateUsd) : "";
          const totalInput = totals ? totals.inputTokens + totals.cachedReadTokens + totals.cachedCreateTokens : 0;
          const cachedPct = totals && totalInput > 0 && totals.cachedReadTokens > 0
            ? Math.min(100, Math.round((totals.cachedReadTokens / totalInput) * 100))
            : null;
          const ctxPct = typeof sessionSummary?.contextWindowPct === "number" && Number.isFinite(sessionSummary.contextWindowPct)
            ? Math.max(0, Math.min(100, sessionSummary.contextWindowPct))
            : null;
          const ctxTone = ctxPct != null ? (ctxPct >= 90 ? "ctx-high" : ctxPct >= 75 ? "ctx-warn" : "") : "";
          const hasAny = Boolean(sessionSummary && (costLabel || (totals && totals.totalTokens > 0) || ctxPct != null || sessionSummary.compactionCount > 0));
          if (!hasAny) {
            return (
              <div
                className="trace-tree-vitals trace-tree-vitals-empty mono"
                title="Recorded usage per model call. Event grouping follows usage checkpoints and is inferred. Loaded events only."
              >
                <span>Recorded model usage · loaded events</span>
              </div>
            );
          }
          return (
            <div
              className="trace-tree-vitals mono"
              aria-label="Selected session vitals"
              title="Recorded usage per model call. Event grouping follows usage checkpoints and is inferred. Loaded events only."
            >
              {costLabel && <span className="trace-tree-vital-cost" title={`Estimated session cost: ${formatUsd(sessionSummary!.costEstimateUsd)}`}>{costLabel}</span>}
              {totals && totals.totalTokens > 0 && <span title={`${totals.totalTokens.toLocaleString()} total session tokens`}>{`${formatCompactNumber(totals.totalTokens)} tok`}</span>}
              {cachedPct != null && <span title={`${totals!.cachedReadTokens.toLocaleString()} cached input tokens`}>{`${cachedPct}% cache`}</span>}
              {sessionSummary!.compactionCount > 0 && <span title="Context compactions">{`${sessionSummary!.compactionCount} compact`}</span>}
              {ctxPct != null && (
                <span className={`trace-tree-vital-ctx ${ctxTone}`} title={`Context window occupancy: ${ctxPct.toFixed(1)}%`}>
                  <span>{`${Math.round(ctxPct)}% ctx`}</span>
                  <span className="trace-tree-ctx-track" aria-hidden="true"><span style={{ width: `${Math.round(ctxPct)}%` }} /></span>
                </span>
              )}
            </div>
          );
        })()}
      </div>
      <div className="trace-tree-scroll" ref={scrollRef}>
        <ul className="trace-tree-list">
          {visibleRows.map(({ node: { event, children, loopNumber }, depth }) => {
            const measurement = measurements.get(event.eventId);
            const usage = event.modelUsage;
            const cacheHitPct = usage && usage.inputTokens > 0 && usage.cachedInputTokens > 0
              ? Math.min(100, (usage.cachedInputTokens / usage.inputTokens) * 100)
              : null;
            const toolArgSnippet = !usage && event.eventKind === "tool_use" ? extractToolArgSnippet(event) : "";
            const errorSnippet = event.hasError && event.eventKind === "tool_result" ? extractErrorSnippet(event) : "";
            const hotspotRatio = usage
              ? loopHotspotScale.maxCost > 0 && usage.costUsd != null
                ? Math.min(1, Math.max(0.04, usage.costUsd / loopHotspotScale.maxCost))
                : loopHotspotScale.maxDuration > 0 && measurement?.durationSeconds != null
                  ? Math.min(1, Math.max(0.04, measurement.durationSeconds / loopHotspotScale.maxDuration))
                  : null
              : null;
            return (
            <li key={event.eventId} data-tree-event-id={event.eventId} className={`trace-tree-row ${depth > 0 ? "nested" : ""} ${event.eventId === selectedEventId ? "active" : ""} ${event.hasError ? "has-error" : ""}`} style={{ paddingLeft: `${Math.min(depth, 8) * 16 + 2}px`, "--tree-indent": `${Math.min(depth, 8) * 16}px` } as CSSProperties}>
              {children.length ? (
                <button type="button" className="trace-tree-toggle" aria-label={`${(depth === 0 && event.eventId !== openGroup) || collapsed.has(event.eventId) ? "Expand" : "Collapse"} branch #${event.index}`} aria-expanded={!(depth === 0 && event.eventId !== openGroup) && !collapsed.has(event.eventId)} onClick={() => {
                  if (depth === 0) setOpenGroupId(event.eventId === openGroup && !collapsed.has(event.eventId) ? null : event.eventId);
                  setCollapsed((previous) => {
                  const next = new Set(previous);
                  if (depth === 0) {
                    next.delete(event.eventId);
                  } else if (next.has(event.eventId)) next.delete(event.eventId); else next.add(event.eventId);
                  return next;
                  });
                }}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3 5 5-5 5" /></svg></button>
              ) : <span className="trace-tree-leaf" aria-hidden="true">·</span>}
              <button type="button" className="trace-tree-event" aria-label={`Inspect event #${event.index} ${event.eventKind}: ${usage && event.eventKind === "meta" ? "Model call usage" : event.preview}`} aria-current={event.eventId === selectedEventId ? "true" : undefined} onClick={() => onSelectEvent(event.eventId)} title={`#${event.index} · ${event.eventKind} · level ${depth + 1}\n${usage && event.eventKind === "meta" ? "Model call usage" : event.preview}`}>
                <svg className={`trace-tree-type-icon type-${usage ? "model" : event.eventKind}`} data-event-type={usage ? "model" : event.eventKind} data-event-kind={event.eventKind} viewBox="0 0 24 24" aria-hidden="true"><path d={EVENT_ICONS[usage ? "model" : event.eventKind]} /></svg>
                <span className="trace-tree-copy">
                  <span className="trace-tree-preview">
                    {usage ? `${loopNumber ? `Loop ${loopNumber} · ` : ""}Model call` : event.eventKind === "tool_use" ? event.toolName || event.toolType || "Tool call" : event.eventKind === "tool_result" ? "Tool output" : event.eventKind === "reasoning" ? "Reasoning" : event.preview && event.preview !== "[]" ? event.preview : event.eventKind}
                    {toolArgSnippet && <span className="trace-tree-arg-snippet mono"> · {toolArgSnippet}</span>}
                  </span>
                  <span className="trace-tree-meta">#{event.index} · {usage ? `${usage.model === "<unknown>" ? "Model response" : usage.model}` : event.eventKind}{event.toolType ? ` · ${event.toolType}` : ""}{event.hasError ? " · Error" : ""}</span>
                  <span className="trace-tree-metrics" title="Elapsed span and recorded tokens for this loaded branch. Missing measurements are shown as —; tokens may cover only part of the branch.">
                    <span title={measurement?.durationEstimated ? "Estimated gap to the next recorded event; includes waiting time." : "Elapsed span of linked events, when available."}>{measurement?.durationEstimated ? "~" : ""}{measurement?.durationSeconds?.toLocaleString(undefined, { maximumFractionDigits: 2 }) ?? "—"} s</span>
                    {measurement?.tokens != null && <span title={`Recorded usage: ${(usage?.totalTokens ?? measurement.tokens).toLocaleString()} tokens`}>{formatCompactNumber(usage?.totalTokens ?? measurement.tokens)} {event.eventKind === "user" ? "turn tokens" : "tokens"}</span>}
                    {event.eventKind === "user" && measurement?.costUsd != null && <span className="trace-tree-turn-cost" title="Summed estimated cost of loaded model calls in this turn">{formatUsd(measurement.costUsd)}</span>}
                  </span>
                  {errorSnippet && <span className="trace-tree-error-snippet mono">{errorSnippet}</span>}
                  {usage && <span className="trace-tree-usage">
                    <span title={`${usage.inputTokens.toLocaleString()} input tokens`}><span className="trace-tree-usage-label">Input </span><strong>{formatCompactNumber(usage.inputTokens)}</strong></span>
                    <span title={`Cached input (${usage.cachedInputTokens.toLocaleString()}) is included in input tokens.`}><span className="trace-tree-usage-label">Cached </span><strong>{formatCompactNumber(usage.cachedInputTokens)}</strong>{cacheHitPct != null && <span className="trace-tree-cache-pct">{`${Math.round(cacheHitPct)}%`}</span>}</span>
                    <span title={`${usage.outputTokens.toLocaleString()} output tokens`}><span className="trace-tree-usage-label">Output </span><strong>{formatCompactNumber(usage.outputTokens)}</strong></span>
                    <span title={usage.costUsd == null ? "Cost unavailable for this model" : `Estimated call cost: ${formatUsd(usage.costUsd)}`}><span className="trace-tree-usage-label">Cost </span><strong className={usage.costUsd != null ? "trace-tree-cost-value" : ""}>{usage.costUsd == null ? "—" : formatUsd(usage.costUsd)}</strong></span>
                  </span>}
                  {hotspotRatio != null && <span className={`trace-tree-hotspot ${hotspotRatio >= 0.65 ? "is-hot" : ""}`} aria-hidden="true"><span style={{ width: `${Math.round(hotspotRatio * 100)}%` }} /></span>}
                </span>
                {children.length > 0 && <span className="trace-tree-count" aria-label={`${children.length} child events`}>{children.length}</span>}
              </button>
            </li>
            );
          })}
        </ul>
        {rows.length > limit && <button type="button" className="load-more" onClick={() => setLimit((previous) => previous + ROW_STEP)}>Load more tree events</button>}
        {!roots.length && <div className="empty">{query.trim() ? "No matching traces in loaded events." : "Select a session with events to explore its trace tree."}</div>}
      </div>
    </section>
  );
}
