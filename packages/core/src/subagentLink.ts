import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import type { AgentKind, NormalizedEvent, TraceSummary } from "@agentlens/contracts";
import { asRecord } from "./utils.js";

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

interface CachedSidecarEntry {
  stamp: string;
  value: ClaudeSubagentSidecar | null;
}

const CLAUDE_SUBAGENT_PATH_PATTERN = /\/([^/]+)\/subagents\/agent-[^/]+\.jsonl$/i;
const CURSOR_SUBAGENT_PATH_PATTERN = /\/agent-transcripts\/([^/]+)\/subagents\/[^/]+\.jsonl$/i;
const MAX_SIDECAR_BYTES = 64 * 1024;
const MAX_SIDECAR_CACHE_ENTRIES = 256;
const claudeSidecarCache = new Map<string, CachedSidecarEntry>();

function asPlainString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function clearSubagentSidecarCache(): void {
  claudeSidecarCache.clear();
}

function cacheSidecar(metaPath: string, entry: CachedSidecarEntry): void {
  if (claudeSidecarCache.has(metaPath)) {
    claudeSidecarCache.delete(metaPath);
  } else if (claudeSidecarCache.size >= MAX_SIDECAR_CACHE_ENTRIES) {
    const oldest = claudeSidecarCache.keys().next().value;
    if (oldest !== undefined) claudeSidecarCache.delete(oldest);
  }
  claudeSidecarCache.set(metaPath, entry);
}

function readClaudeSubagentSidecar(jsonlPath: string): ClaudeSubagentSidecar | null {
  if (!jsonlPath.toLowerCase().endsWith(".jsonl")) return null;
  const metaPath = `${jsonlPath.slice(0, -".jsonl".length)}.meta.json`;
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(metaPath);
  } catch {
    claudeSidecarCache.delete(metaPath);
    return null;
  }
  if (stats.isSymbolicLink() || !stats.isFile() || stats.size > MAX_SIDECAR_BYTES) {
    return null;
  }
  const stamp = `${stats.size}:${Math.trunc(stats.mtimeMs)}`;
  const cached = claudeSidecarCache.get(metaPath);
  if (cached && cached.stamp === stamp) {
    cacheSidecar(metaPath, cached);
    return cached.value;
  }
  try {
    const raw = asRecord(JSON.parse(readFileSync(metaPath, "utf8")));
    const value: ClaudeSubagentSidecar = {
      agentType: asPlainString(raw.agentType) || asPlainString(raw.subagent_type) || asPlainString(raw.agent_type),
      description: asPlainString(raw.description),
      toolUseId: asPlainString(raw.toolUseId) || asPlainString(raw.tool_use_id),
    };
    cacheSidecar(metaPath, { stamp, value });
    return value;
  } catch {
    cacheSidecar(metaPath, { stamp, value: null });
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
    if (!rowSessionId) rowSessionId = asPlainString(raw.sessionId);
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
    if (asPlainString(raw.type).toLowerCase() !== "session_meta" && event.rawType !== "session_meta") continue;
    const payload = asRecord(raw.payload);
    const source = asRecord(payload.source);
    const subagent = asRecord(source.subagent);
    const threadSpawn = asRecord(subagent.thread_spawn);

    const parentSessionId =
      asPlainString(payload.parent_thread_id) ||
      asPlainString(payload.parentThreadId) ||
      asPlainString(threadSpawn.parent_thread_id) ||
      asPlainString(threadSpawn.parentThreadId) ||
      asPlainString(subagent.parent_thread_id) ||
      asPlainString(subagent.parentThreadId);

    if (!parentSessionId || parentSessionId === sessionId) continue;

    const rawRole =
      asPlainString(threadSpawn.agent_role) ||
      asPlainString(threadSpawn.agent_nickname) ||
      asPlainString(subagent.role) ||
      asPlainString(subagent.other) ||
      "subagent";

    const parentToolUseId =
      asPlainString(threadSpawn.tool_call_id) ||
      asPlainString(payload.parent_tool_call_id);

    return {
      parentSessionId,
      subagentRole: rawRole,
      ...(parentToolUseId ? { parentToolUseId } : {}),
    };
  }
  return {};
}

function inferOpencodeSubagentLink(sessionId: string, events: NormalizedEvent[]): SubagentLinkMeta {
  for (let i = 0; i < Math.min(events.length, 6); i += 1) {
    const raw = asRecord(events[i]?.raw);
    const payload = asRecord(raw.payload);
    const session = asRecord(raw.session);
    const parentSessionId =
      asPlainString(payload.parent_id) ||
      asPlainString(payload.parentID) ||
      asPlainString(raw.parentID) ||
      asPlainString(raw.parent_id) ||
      asPlainString(raw.parentSessionId) ||
      asPlainString(session.parentID) ||
      asPlainString(session.parent_id);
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
    const parentSessionId =
      asPlainString(raw.parent_session_id) ||
      asPlainString(raw.parentSessionId) ||
      asPlainString(raw._sakanaParentSessionId);
    if (parentSessionId && parentSessionId !== sessionId) {
      const role =
        asPlainString(raw.subagent_role) ||
        asPlainString(raw.agent_name) ||
        asPlainString(raw.role_name) ||
        "subagent";
      const parentToolUseId = asPlainString(raw.parent_tool_call_id) || asPlainString(raw.parentToolUseId);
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

    const directParent = byId.get(parentSessionId);
    if (directParent && directParent.id !== summary.id && directParent.agent === summary.agent) {
      rawParentById.set(summary.id, directParent.id);
      continue;
    }

    const candidates = (byAgentAndSession.get(`${summary.agent}:${parentSessionId}`) ?? []).filter(
      (candidate) => candidate.id !== summary.id,
    );
    if (candidates.length === 0) continue;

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
