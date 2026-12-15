import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { AgentKind, NormalizedEvent, TraceSummary } from "@agentlens/contracts";
import { asRecord, asString } from "./utils.js";

export interface SubagentLinkMeta {
  parentSessionId?: string;
  subagentRole?: string;
  parentToolUseId?: string;
  subagentDescription?: string;
}

interface ClaudeSubagentSidecar {
  agentType: string;
  description: string;
  toolUseId: string;
}

const CLAUDE_SUBAGENT_PATH_PATTERN = /\/([^/]+)\/subagents\/agent-[^/]+\.jsonl$/i;
const CURSOR_SUBAGENT_PATH_PATTERN = /\/agent-transcripts\/([^/]+)\/subagents\/[^/]+\.jsonl$/i;

function readClaudeSubagentSidecar(jsonlPath: string): ClaudeSubagentSidecar | null {
  if (!jsonlPath.toLowerCase().endsWith(".jsonl")) return null;
  const metaPath = `${jsonlPath.slice(0, -".jsonl".length)}.meta.json`;
  if (!existsSync(metaPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    return {
      agentType: asString(raw.agentType || raw.subagent_type || raw.agent_type).trim(),
      description: asString(raw.description).trim(),
      toolUseId: asString(raw.toolUseId || raw.tool_use_id).trim(),
    };
  } catch {
    return null;
  }
}

function inferClaudeSubagentLink(filePath: string, sessionId: string, events: NormalizedEvent[]): SubagentLinkMeta {
  const normalized = filePath.replace(/\\/g, "/");
  const pathMatch = CLAUDE_SUBAGENT_PATH_PATTERN.exec(normalized);
  let isSidechain = Boolean(pathMatch);
  let rowSessionId = "";

  for (let i = 0; i < Math.min(events.length, 8); i += 1) {
    const raw = asRecord(events[i]?.raw);
    if (raw.isSidechain === true) isSidechain = true;
    if (!rowSessionId) rowSessionId = asString(raw.sessionId).trim();
  }

  if (!isSidechain) return {};

  const parentSessionId = pathMatch?.[1]?.trim() || rowSessionId || sessionId.trim();
  if (!parentSessionId) return {};

  const sidecar = readClaudeSubagentSidecar(filePath);
  const subagentRole = sidecar?.agentType || "subagent";
  return {
    parentSessionId,
    subagentRole,
    ...(sidecar?.toolUseId ? { parentToolUseId: sidecar.toolUseId } : {}),
    ...(sidecar?.description ? { subagentDescription: sidecar.description } : {}),
  };
}

function inferCodexSubagentLink(sessionId: string, events: NormalizedEvent[]): SubagentLinkMeta {
  for (let i = 0; i < Math.min(events.length, 10); i += 1) {
    const event = events[i];
    if (!event) continue;
    const raw = asRecord(event.raw);
    if (asString(raw.type).toLowerCase() !== "session_meta" && event.rawType !== "session_meta") continue;
    const payload = asRecord(raw.payload);
    const source = asRecord(payload.source);
    const subagent = asRecord(source.subagent);
    const threadSpawn = asRecord(subagent.thread_spawn);

    const parentSessionId = (
      asString(payload.parent_thread_id) ||
      asString(payload.parentThreadId) ||
      asString(threadSpawn.parent_thread_id) ||
      asString(threadSpawn.parentThreadId) ||
      asString(subagent.parent_thread_id) ||
      asString(subagent.parentThreadId)
    ).trim();

    if (!parentSessionId || parentSessionId === sessionId) continue;

    const rawRole = (
      asString(threadSpawn.agent_role) ||
      asString(threadSpawn.agent_nickname) ||
      asString(subagent.role) ||
      asString(subagent.other) ||
      "subagent"
    ).trim();

    const parentToolUseId = (
      asString(threadSpawn.tool_call_id) ||
      asString(payload.parent_tool_call_id)
    ).trim();

    return {
      parentSessionId,
      subagentRole: rawRole || "subagent",
      ...(parentToolUseId ? { parentToolUseId } : {}),
    };
  }
  return {};
}

function inferOpencodeSubagentLink(sessionId: string, events: NormalizedEvent[]): SubagentLinkMeta {
  for (let i = 0; i < Math.min(events.length, 6); i += 1) {
    const raw = asRecord(events[i]?.raw);
    const session = asRecord(raw.session);
    const parentSessionId = (
      asString(raw.parentID) ||
      asString(raw.parent_id) ||
      asString(raw.parentSessionId) ||
      asString(session.parentID) ||
      asString(session.parent_id)
    ).trim();
    if (parentSessionId && parentSessionId !== sessionId) {
      return {
        parentSessionId,
        subagentRole: "subagent",
      };
    }
  }
  return {};
}

function inferCursorSubagentLink(filePath: string, sessionId: string): SubagentLinkMeta {
  const normalized = filePath.replace(/\\/g, "/");
  const match = CURSOR_SUBAGENT_PATH_PATTERN.exec(normalized);
  const parentSessionId = match?.[1]?.trim() ?? "";
  if (!parentSessionId || parentSessionId === sessionId) return {};
  return {
    parentSessionId,
    subagentRole: "subagent",
  };
}

function inferSakanaSubagentLink(sessionId: string, events: NormalizedEvent[]): SubagentLinkMeta {
  for (let i = 0; i < Math.min(events.length, 6); i += 1) {
    const raw = asRecord(events[i]?.raw);
    const parentSessionId = (
      asString(raw.parent_session_id) ||
      asString(raw.parentSessionId) ||
      asString(raw._sakanaParentSessionId)
    ).trim();
    if (parentSessionId && parentSessionId !== sessionId) {
      const role = asString(raw.subagent_role || raw.agent_name || raw.role_name).trim() || "subagent";
      const parentToolUseId = asString(raw.parent_tool_call_id || raw.parentToolUseId).trim();
      return {
        parentSessionId,
        subagentRole: role,
        ...(parentToolUseId ? { parentToolUseId } : {}),
      };
    }
  }
  return {};
}

export function inferSubagentLink(input: {
  agent: AgentKind;
  path: string;
  sessionId: string;
  events: NormalizedEvent[];
  antigravityParentId?: string;
  antigravityAgentName?: string;
}): SubagentLinkMeta {
  const { agent, path: filePath, sessionId, events, antigravityParentId, antigravityAgentName } = input;
  if (agent === "claude") {
    return inferClaudeSubagentLink(filePath, sessionId, events);
  }
  if (agent === "antigravity") {
    const parentId = (antigravityParentId ?? "").trim();
    if (!parentId || parentId === sessionId) return {};
    return {
      parentSessionId: parentId,
      subagentRole: (antigravityAgentName ?? "").trim() || "subagent",
    };
  }
  if (agent === "codex") {
    return inferCodexSubagentLink(sessionId, events);
  }
  if (agent === "opencode") {
    return inferOpencodeSubagentLink(sessionId, events);
  }
  if (agent === "cursor") {
    return inferCursorSubagentLink(filePath, sessionId);
  }
  if (agent === "sakana") {
    return inferSakanaSubagentLink(sessionId, events);
  }
  return {};
}

function rankParentCandidate(candidate: TraceSummary, parentSessionId: string): number {
  const normalized = candidate.path.replace(/\\/g, "/");
  const isSubagentPath = normalized.includes("/subagents/") ? 4 : 0;
  const hasSameParent = candidate.parentSessionId === parentSessionId ? 2 : 0;
  const matchesFilename = path.basename(normalized).includes(parentSessionId) ? 0 : 1;
  return isSubagentPath + hasSameParent + matchesFilename;
}

/**
 * Resolves `parentSessionId` -> `parentTraceId` across all indexed summaries,
 * preferring master session files over `/subagents/` files and preventing cycles.
 */
export function resolveParentTraceLinks(summaries: TraceSummary[]): Map<string, string> {
  const byAgentAndSession = new Map<string, TraceSummary[]>();
  const byId = new Map<string, TraceSummary>();
  for (const summary of summaries) {
    byId.set(summary.id, summary);
    if (!summary.sessionId) continue;
    const key = `${summary.agent}:${summary.sessionId}`;
    const list = byAgentAndSession.get(key);
    if (list) list.push(summary);
    else byAgentAndSession.set(key, [summary]);
  }

  const rawParentById = new Map<string, string>();
  for (const summary of summaries) {
    const parentSessionId = summary.parentSessionId?.trim();
    if (!parentSessionId) continue;

    // Direct trace ID match if parentSessionId already holds a trace id
    const directParent = byId.get(parentSessionId);
    if (directParent && directParent.id !== summary.id && directParent.agent === summary.agent) {
      rawParentById.set(summary.id, directParent.id);
      continue;
    }

    const candidates = (byAgentAndSession.get(`${summary.agent}:${parentSessionId}`) ?? []).filter(
      (candidate) => candidate.id !== summary.id,
    );
    if (candidates.length === 0) continue;

    // For Claude/Cursor where subagents share sessionId with master, never pick another subagent of the same parent.
    const eligible = candidates.filter((candidate) => {
      const normalized = candidate.path.replace(/\\/g, "/");
      if (normalized.includes("/subagents/") && candidate.parentSessionId === parentSessionId) {
        return false;
      }
      return true;
    });
    if (eligible.length === 0) continue;

    const best = eligible.reduce((winner, candidate) =>
      rankParentCandidate(candidate, parentSessionId) < rankParentCandidate(winner, parentSessionId) ? candidate : winner,
    );
    rawParentById.set(summary.id, best.id);
  }

  // Break any accidental cycles so tree consumers are guaranteed a DAG/forest.
  const resolved = new Map<string, string>();
  for (const [childId, parentId] of rawParentById.entries()) {
    const visited = new Set<string>([childId]);
    let cursor: string | undefined = parentId;
    let cyclic = false;
    while (cursor) {
      if (visited.has(cursor)) {
        cyclic = true;
        break;
      }
      visited.add(cursor);
      cursor = rawParentById.get(cursor);
    }
    if (!cyclic) {
      resolved.set(childId, parentId);
    }
  }
  return resolved;
}
