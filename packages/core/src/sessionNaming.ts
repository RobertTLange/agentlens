import { existsSync, statSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { AgentKind, NormalizedEvent } from "@agentlens/contracts";
import { lookupSakanaSessionMeta } from "./sakanaStore.js";
import {
  cleanSingleLineTitle,
  firstUserPromptTitle,
  lastActionFromEvents,
  latestUserPromptFromEvents,
  looksLikeAbsPath,
  nativeTitleFromEvents,
  normalizeFsPath,
  projectNameFromCwd,
} from "./sessionNamingText.js";
import { asRecord, asString } from "./utils.js";

export { projectNameFromCwd } from "./sessionNamingText.js";

export interface SessionNaming {
  cwd?: string;
  projectName?: string;
  title?: string;
  latestUserPrompt?: string;
  lastAction?: string;
}

export interface AntigravitySummaryMeta {
  title: string;
  cwd: string;
  agentName: string;
  parentId: string;
  parentTitle: string;
}

interface CachedAntigravitySummaryDb {
  stamp: string;
  byId: Map<string, AntigravitySummaryMeta>;
}

const MAX_ANTIGRAVITY_SUMMARY_CACHE_ENTRIES = 16;
const antigravitySummaryCache = new Map<string, CachedAntigravitySummaryDb>();
const SYSTEM_MESSAGE_CONTENT_PATTERN = /\[Message\][^\n]*?\bcontent=([\s\S]+)/;

export function clearAntigravitySummaryCache(): void {
  antigravitySummaryCache.clear();
}

export function getAntigravitySummaryCacheSize(): number {
  return antigravitySummaryCache.size;
}

function setAntigravitySummaryCache(dbPath: string, entry: CachedAntigravitySummaryDb): void {
  if (antigravitySummaryCache.has(dbPath)) {
    antigravitySummaryCache.delete(dbPath);
  } else if (antigravitySummaryCache.size >= MAX_ANTIGRAVITY_SUMMARY_CACHE_ENTRIES) {
    const oldestKey = antigravitySummaryCache.keys().next().value;
    if (oldestKey !== undefined) antigravitySummaryCache.delete(oldestKey);
  }
  antigravitySummaryCache.set(dbPath, entry);
}

function getFileStamp(filePath: string): string {
  const statPart = (target: string): string => {
    try {
      const s = statSync(target);
      return `${s.size}:${Math.trunc(s.mtimeMs)}`;
    } catch {
      return "0:0";
    }
  };
  return `${statPart(filePath)}|${statPart(`${filePath}-wal`)}`;
}

function antigravityRootFromTranscriptPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const idx = normalized.indexOf("/brain/");
  if (idx <= 0) return "";
  return filePath.slice(0, idx);
}

function firstWorkspaceFromUris(rawWorkspaceUris: unknown): string {
  const raw = asString(rawWorkspaceUris).trim();
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        const uri = normalizeFsPath(asString(item));
        if (uri) return uri;
      }
    }
  } catch {
    if (raw.startsWith("file://") || looksLikeAbsPath(raw)) {
      return normalizeFsPath(raw);
    }
  }
  return "";
}

export function lookupAntigravitySummaryMeta(filePath: string, sessionId: string): AntigravitySummaryMeta | null {
  if (!sessionId) return null;
  const agRoot = antigravityRootFromTranscriptPath(filePath);
  if (!agRoot) return null;
  const dbPath = path.join(agRoot, "conversation_summaries.db");
  if (!existsSync(dbPath)) return null;

  const stamp = getFileStamp(dbPath);
  const cached = antigravitySummaryCache.get(dbPath);
  if (cached && cached.stamp === stamp) {
    setAntigravitySummaryCache(dbPath, cached);
    return cached.byId.get(sessionId) ?? null;
  }

  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 150 });
    let rows: Array<{
      conversation_id?: unknown;
      title?: unknown;
      workspace_uris?: unknown;
      agent_name?: unknown;
      parent_conversation_id?: unknown;
    }>;
    try {
      rows = db
        .prepare("SELECT conversation_id, title, workspace_uris, agent_name, parent_conversation_id FROM conversation_summaries")
        .all() as typeof rows;
    } catch {
      rows = db
        .prepare("SELECT conversation_id, title, workspace_uris FROM conversation_summaries")
        .all() as typeof rows;
    }
    const rawById = new Map<string, { title: string; cwd: string; agentName: string; parentId: string }>();
    for (const row of rows) {
      const id = asString(row.conversation_id).trim();
      if (!id) continue;
      rawById.set(id, {
        title: asString(row.title).trim(),
        cwd: firstWorkspaceFromUris(row.workspace_uris),
        agentName: asString(row.agent_name).trim(),
        parentId: asString(row.parent_conversation_id).trim(),
      });
    }
    const byId = new Map<string, AntigravitySummaryMeta>();
    for (const [id, entry] of rawById.entries()) {
      const parentTitle = entry.parentId ? (rawById.get(entry.parentId)?.title ?? "") : "";
      byId.set(id, { ...entry, parentTitle });
    }
    setAntigravitySummaryCache(dbPath, { stamp, byId });
    return byId.get(sessionId) ?? null;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

function cwdFromEvents(events: NormalizedEvent[]): string {
  for (const event of events) {
    const raw = asRecord(event.raw);
    const payload = asRecord(raw.payload);
    const directCandidates = [
      asString(raw.cwd),
      asString(payload.cwd),
      asString(raw.directory),
      asString(raw.project),
      asString(raw._sakanaProject),
    ];
    for (const candidate of directCandidates) {
      if (candidate && looksLikeAbsPath(candidate)) {
        return normalizeFsPath(candidate);
      }
    }
    if (
      (event.rawType === "session_meta" || event.rawType === "session") &&
      Array.isArray(event.textBlocks) &&
      event.textBlocks.length > 0
    ) {
      const firstBlock = event.textBlocks[0] ?? "";
      if (looksLikeAbsPath(firstBlock)) {
        return normalizeFsPath(firstBlock);
      }
    }
  }
  return "";
}

function projectFallbackFromPath(agent: AgentKind, filePath: string): { cwd: string; projectName: string } {
  const normalized = filePath.replace(/\\/g, "/");
  if (agent === "sakana") {
    const marker = "/.sakana/sessions/";
    const idx = normalized.indexOf(marker);
    if (idx > 0) {
      const cwd = filePath.slice(0, idx);
      return { cwd, projectName: projectNameFromCwd(cwd) };
    }
  }
  if (agent === "cursor") {
    const match = /\/projects\/([^/]+)\/agent-transcripts\//.exec(normalized);
    if (match?.[1]) {
      return { cwd: "", projectName: match[1] };
    }
  }
  if (agent === "gemini") {
    const match = /\/tmp\/([^/]+)\/chats\//.exec(normalized);
    const slug = match?.[1] ?? "";
    if (slug && !/^[a-f0-9]{16,}$/i.test(slug)) {
      return { cwd: "", projectName: slug };
    }
  }
  if (agent === "claude") {
    const match = /\/projects\/([^/]+)\/[^/]+$/.exec(normalized);
    const slug = match?.[1] ?? "";
    if (slug) {
      const tail = slug.split("-").filter(Boolean).slice(-2).join("-");
      return { cwd: "", projectName: tail || slug };
    }
  }
  return { cwd: "", projectName: "" };
}

function antigravitySubagentTitle(events: NormalizedEvent[], agMeta: AntigravitySummaryMeta | null): string {
  let taskSnippet = "";
  for (const event of events) {
    if (event.eventKind !== "system" || event.rawType.toUpperCase() !== "SYSTEM_MESSAGE") continue;
    const rawText = Array.isArray(event.textBlocks) && event.textBlocks.length > 0
      ? event.textBlocks.join("\n")
      : event.preview;
    const match = SYSTEM_MESSAGE_CONTENT_PATTERN.exec(rawText);
    if (!match?.[1]) continue;
    const cleaned = cleanSingleLineTitle(match[1]);
    if (cleaned) {
      taskSnippet = cleaned;
      break;
    }
  }
  const rolePrefix = agMeta?.agentName ? cleanSingleLineTitle(agMeta.agentName) : "";
  const body = taskSnippet || (agMeta?.parentTitle ? cleanSingleLineTitle(agMeta.parentTitle) : "");
  if (rolePrefix && body) return cleanSingleLineTitle(`${rolePrefix} · ${body}`);
  return body || rolePrefix;
}

export function inferSessionNaming(input: {
  agent: AgentKind;
  sourceProfile?: string;
  path: string;
  sessionId: string;
  events: NormalizedEvent[];
  sakanaHomes?: string[];
  subagentDescription?: string;
  antigravityMeta?: AntigravitySummaryMeta | null;
}): SessionNaming {
  const { agent, sourceProfile, path: filePath, sessionId, events, sakanaHomes, subagentDescription, antigravityMeta } = input;
  const isGlobalHistoryFile =
    sourceProfile === "claude_history" ||
    (agent === "claude" && path.basename(filePath).toLowerCase() === "history.jsonl");
  if (isGlobalHistoryFile) {
    return { title: "Claude command history" };
  }
  const agMeta =
    antigravityMeta !== undefined
      ? antigravityMeta
      : agent === "antigravity"
        ? lookupAntigravitySummaryMeta(filePath, sessionId)
        : null;
  const sakanaMeta = agent === "sakana" ? lookupSakanaSessionMeta(filePath, sakanaHomes) : null;

  let cwd = cwdFromEvents(events);
  if (!cwd && agMeta?.cwd) cwd = normalizeFsPath(agMeta.cwd);
  if (!cwd && sakanaMeta?.project) cwd = normalizeFsPath(sakanaMeta.project);

  let projectName = cwd ? projectNameFromCwd(cwd) : "";
  if (!projectName) {
    const pathFallback = projectFallbackFromPath(agent, filePath);
    if (!cwd && pathFallback.cwd) cwd = pathFallback.cwd;
    projectName = pathFallback.projectName;
  }

  const nativeEventTitle = nativeTitleFromEvents(agent, events);
  const nativeStoreTitle = cleanSingleLineTitle(
    agMeta?.title || sakanaMeta?.name || sakanaMeta?.title || subagentDescription || "",
  );
  const initialUserPrompt = firstUserPromptTitle(events);
  const title =
    nativeEventTitle ||
    nativeStoreTitle ||
    initialUserPrompt ||
    (agent === "antigravity" ? antigravitySubagentTitle(events, agMeta) : "");
  const latestUserPrompt = latestUserPromptFromEvents(events, initialUserPrompt, title);
  const lastAction = lastActionFromEvents(events);

  return {
    ...(cwd ? { cwd } : {}),
    ...(projectName ? { projectName } : {}),
    ...(title ? { title } : {}),
    ...(latestUserPrompt ? { latestUserPrompt } : {}),
    ...(lastAction ? { lastAction } : {}),
  };
}
