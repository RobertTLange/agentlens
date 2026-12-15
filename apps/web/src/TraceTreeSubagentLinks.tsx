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
  return (
    <nav className="trace-tree-parent-breadcrumb mono" aria-label="Parent session navigation">
      {showRootSeparately && rootMasterTrace && (
        <>
          <button
            type="button"
            className="trace-tree-parent-link"
            onClick={() => onSelectTrace(rootMasterTrace.id)}
            title={`Jump to master session: ${shortTraceTitle(rootMasterTrace)}`}
          >
            <span aria-hidden="true">←</span>
            <span>Master: {shortTraceTitle(rootMasterTrace)}</span>
          </button>
          <span className="trace-tree-breadcrumb-sep" aria-hidden="true">/</span>
        </>
      )}
      <button
        type="button"
        className="trace-tree-parent-link"
        onClick={() => onSelectTrace(parentTrace.id)}
        title={`Jump to parent session: ${shortTraceTitle(parentTrace)}`}
      >
        {!showRootSeparately && <span aria-hidden="true">←</span>}
        <span>{showRootSeparately ? shortTraceTitle(parentTrace) : `Master: ${shortTraceTitle(parentTrace)}`}</span>
      </button>
    </nav>
  );
}

export function TraceTreeSubagentsBar({
  subagents,
  onSelectTrace,
}: {
  subagents: TraceSummary[];
  onSelectTrace: (traceId: string) => void;
}): JSX.Element {
  return (
    <div className="trace-tree-subagents-bar" aria-label="Linked subagents">
      <span className="trace-tree-subagents-label mono">{`Subagents (${subagents.length})`}</span>
      <div className="trace-tree-subagents-chips">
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
              className={`trace-tree-subagent-chip mono${isRunning ? " is-running" : ""}`}
              onClick={() => onSelectTrace(sub.id)}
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
