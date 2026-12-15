import { useEffect, useRef, useState } from "react";
import type { TraceSummary } from "@agentlens/contracts";
import { formatUsdCompact } from "./view-model.js";

function shortTraceTitle(trace: TraceSummary): string {
  const title = trace.title?.trim();
  if (title) return title;
  const sid = trace.sessionId || trace.id;
  return sid.length > 16 ? `${sid.slice(0, 12)}…` : sid;
}

function formatSubagentDuration(trace: TraceSummary): string {
  if (trace.firstEventTs == null || trace.lastEventTs == null || trace.lastEventTs <= trace.firstEventTs) return "";
  const sec = (trace.lastEventTs - trace.firstEventTs) / 1000;
  if (sec < 60) return `${Math.round(sec)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

export function TraceTreeParentBreadcrumb({
  parentTrace,
  rootMasterTrace,
  onSelectTrace,
}: {
  parentTrace: TraceSummary;
  rootMasterTrace?: TraceSummary | null | undefined;
  onSelectTrace: (traceId: string) => void;
}): JSX.Element {
  const showRootSeparately = Boolean(rootMasterTrace && rootMasterTrace.id !== parentTrace.id);
  const target = showRootSeparately && rootMasterTrace ? rootMasterTrace : parentTrace;
  return (
    <span className="trace-tree-parent-nav" role="navigation" aria-label="Parent session navigation">
      <button
        type="button"
        className="trace-tree-header-pill trace-tree-parent-link mono"
        onClick={() => onSelectTrace(target.id)}
        title={`Back to master session: ${shortTraceTitle(target)}`}
        aria-label={`Back to master: ${shortTraceTitle(target)}`}
      >
        <span aria-hidden="true">←</span>
        <span>Master</span>
      </button>
      {showRootSeparately && (
        <button
          type="button"
          className="trace-tree-header-pill trace-tree-parent-link mono"
          onClick={() => onSelectTrace(parentTrace.id)}
          title={`Back to parent subagent: ${shortTraceTitle(parentTrace)}`}
          aria-label={`Back to parent: ${shortTraceTitle(parentTrace)}`}
        >
          <span aria-hidden="true">↑</span>
          <span>Parent</span>
        </button>
      )}
    </span>
  );
}

export function TraceTreeSubagentsMenu({
  subagents,
  onSelectTrace,
}: {
  subagents: TraceSummary[];
  onSelectTrace: (traceId: string) => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const runningCount = subagents.reduce((count, sub) => count + (sub.activityStatus === "running" ? 1 : 0), 0);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (target && containerRef.current && !containerRef.current.contains(target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div className="trace-tree-subagents-menu-wrap" ref={containerRef}>
      <button
        type="button"
        className={`trace-tree-header-pill trace-tree-subagents-trigger mono${runningCount > 0 ? " has-running" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Subagents (${subagents.length})`}
        title={
          runningCount > 0
            ? `${runningCount} running · ${subagents.length} linked subagent${subagents.length === 1 ? "" : "s"}`
            : `${subagents.length} linked subagent${subagents.length === 1 ? "" : "s"}`
        }
        onClick={() => setOpen((current) => !current)}
      >
        {runningCount > 0 && <span className="trace-subagent-running-dot" aria-hidden="true" />}
        <span>{`Subagents ${subagents.length}`}</span>
        <span className="trace-subagent-chevron" aria-hidden="true">{open ? "▴" : "▾"}</span>
      </button>
      {open && (
        <div className="trace-tree-subagents-popover" role="menu" aria-label="Linked subagents">
          <div className="trace-tree-subagents-popover-head mono">
            <span>{`Subagents (${subagents.length})`}</span>
            {runningCount > 0 && <span className="trace-tree-subagents-popover-running">{`${runningCount} running`}</span>}
          </div>
          <div className="trace-tree-subagents-popover-list">
            {subagents.map((sub) => {
              const role = sub.subagentRole?.trim() || "subagent";
              const cost =
                typeof sub.costEstimateUsd === "number" && Number.isFinite(sub.costEstimateUsd) && sub.costEstimateUsd > 0
                  ? formatUsdCompact(sub.costEstimateUsd)
                  : "";
              const dur = formatSubagentDuration(sub);
              const isRunning = sub.activityStatus === "running";
              return (
                <button
                  key={sub.id}
                  type="button"
                  role="menuitem"
                  className={`trace-tree-subagent-chip mono${isRunning ? " is-running" : ""}`}
                  onClick={() => {
                    setOpen(false);
                    onSelectTrace(sub.id);
                  }}
                  title={`Open subagent ${role}: ${shortTraceTitle(sub)}`}
                >
                  {isRunning && <span className="trace-subagent-running-dot" aria-hidden="true" />}
                  <span className="trace-tree-subagent-chip-role">{role}</span>
                  <span className="trace-tree-subagent-chip-title">{shortTraceTitle(sub)}</span>
                  {dur && <span className="trace-tree-subagent-chip-meta">{dur}</span>}
                  {cost && <span className="trace-tree-subagent-chip-cost">{cost}</span>}
                  <span aria-hidden="true">↗</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export function TraceTreeInlineSubagentLinks({
  subagents,
  onSelectTrace,
}: {
  subagents: TraceSummary[];
  onSelectTrace: (traceId: string) => void;
}): JSX.Element {
  return (
    <div className="trace-tree-linked-subagents">
      {subagents.map((sub) => {
        const role = sub.subagentRole?.trim() || "subagent";
        const cost =
          typeof sub.costEstimateUsd === "number" && Number.isFinite(sub.costEstimateUsd) && sub.costEstimateUsd > 0
            ? formatUsdCompact(sub.costEstimateUsd)
            : "";
        const dur = formatSubagentDuration(sub);
        const isRunning = sub.activityStatus === "running";
        return (
          <button
            key={sub.id}
            type="button"
            className={`trace-tree-subagent-link mono${isRunning ? " is-running" : ""}`}
            onClick={(event) => {
              event.stopPropagation();
              onSelectTrace(sub.id);
            }}
            aria-label={`Open subagent ${role}: ${shortTraceTitle(sub)}`}
            title={`Open linked subagent trace (${sub.eventCount} events)`}
          >
            <span className="trace-tree-subagent-link-role">
              {isRunning && <span className="trace-subagent-running-dot" aria-hidden="true" />}
              {`↳ ${role}`}
            </span>
            <span className="trace-tree-subagent-link-title">{shortTraceTitle(sub)}</span>
            <span className="trace-tree-subagent-link-meta">
              {`${sub.eventCount} ev${dur ? ` · ${dur}` : ""}${cost ? ` · ${cost}` : ""}`}
            </span>
            <span className="trace-tree-subagent-link-open" aria-hidden="true">Open ↗</span>
          </button>
        );
      })}
    </div>
  );
}
