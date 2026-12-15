import { existsSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import type { AgentKind, NormalizedEvent } from "@agentlens/contracts";
import { lookupSakanaSessionMeta } from "./sakanaStore.js";
import { asRecord, asString } from "./utils.js";

export interface SessionNaming {
  cwd?: string;
  projectName?: string;
  title?: string;
  latestUserPrompt?: string;
  lastAction?: string;
}

interface AntigravitySummaryMeta {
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

const antigravitySummaryCache = new Map<string, CachedAntigravitySummaryDb>();
const TITLE_MAX_CHARS = 84;
const ACTION_MAX_CHARS = 72;
const TRIVIAL_CONFIRMATION_PATTERN =
  /^(?:yes|yeah|yep|yup|no|nope|ok|okay|sure|thanks|thank you|thx|go ahead|proceed|continue|do it|looks good|sounds good|lgtm|please|yes,?\s*please|please do|approved|confirm|done|great|nice)[\s.!?,]*$/i;
const SYNTHETIC_USER_MARKER_PATTERN = /^\[Request interrupted by user[^\]]*\]$/i;
const GENERIC_FILENAMES = new Set(["index.ts", "index.tsx", "index.js", "index.jsx", "main.ts", "main.py", "mod.rs", "transcript.jsonl", "styles.css"]);
const SAKANA_TITLE_PRAGMA_PATTERN = /<!--\s*pragma\[@std\/session-title\]\s*(\{[\s\S]*?\})\s*-->/g;
const USER_REQUEST_BLOCK_PATTERN = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;
const IGNORED_XML_BLOCK_PATTERN = /<(?:CONTEXT_SUMMARY|ADDITIONAL_METADATA|system-reminder|ide_opened_file|ide_selection|local-command-stdout|local-command-stderr|command-name|command-args)[^>]*>[\s\S]*?<\/(?:CONTEXT_SUMMARY|ADDITIONAL_METADATA|system-reminder|ide_opened_file|ide_selection|local-command-stdout|local-command-stderr|command-name|command-args)>/gi;
const COMMAND_MESSAGE_PATTERN = /<command-message>\s*([\s\S]*?)\s*<\/command-message>/i;
const GENERIC_PLACEHOLDER_TITLES = new Set([
  "user",
  "user message",
  "assistant",
  "meta",
  "system",
  "conversation history",
  "[]",
  "{}",
]);

export function clearAntigravitySummaryCache(): void {
  antigravitySummaryCache.clear();
}

function normalizeFsPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let cleaned = trimmed;
  if (cleaned.startsWith("file://")) {
    try {
      cleaned = decodeURIComponent(new URL(cleaned).pathname);
    } catch {
      cleaned = cleaned.slice("file://".length);
    }
  }
  cleaned = cleaned.replace(/[\\/]+$/, "");
  return cleaned;
}

function looksLikeAbsPath(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.startsWith("/") || trimmed.startsWith("~/") || /^[A-Za-z]:[\\/]/.test(trimmed);
}

export function projectNameFromCwd(cwd: string): string {
  const normalized = normalizeFsPath(cwd);
  if (!normalized) return "";
  const home = normalizeFsPath(os.homedir());
  if (home && normalized === home) return "~";
  const base = path.posix.basename(normalized.replace(/\\/g, "/")).trim();
  return base || normalized;
}

function cleanSingleLineTitle(raw: string): string {
  const withoutBlocks = raw.replace(IGNORED_XML_BLOCK_PATTERN, " ");
  const userRequestMatch = USER_REQUEST_BLOCK_PATTERN.exec(withoutBlocks);
  const commandMatch = COMMAND_MESSAGE_PATTERN.exec(withoutBlocks);
  const candidate = userRequestMatch?.[1] ?? commandMatch?.[1] ?? withoutBlocks;
  const firstLine = candidate
    .replace(/<[^>]+>/g, " ")
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>*\-\s]+/, "").trim())
    .find((line) => line.length > 0 && !GENERIC_PLACEHOLDER_TITLES.has(line.toLowerCase()));
  if (!firstLine) return "";
  const collapsed = firstLine.replace(/\s+/g, " ").trim();
  if (!collapsed || GENERIC_PLACEHOLDER_TITLES.has(collapsed.toLowerCase()) || !/[A-Za-z0-9\p{L}]/u.test(collapsed)) return "";
  if (collapsed.length <= TITLE_MAX_CHARS) return collapsed;
  return `${collapsed.slice(0, TITLE_MAX_CHARS - 1).trimEnd()}…`;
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

function lookupAntigravitySummaryMeta(filePath: string, sessionId: string): AntigravitySummaryMeta | null {
  if (!sessionId) return null;
  const agRoot = antigravityRootFromTranscriptPath(filePath);
  if (!agRoot) return null;
  const dbPath = path.join(agRoot, "conversation_summaries.db");
  if (!existsSync(dbPath)) return null;

  const stamp = getFileStamp(dbPath);
  const cached = antigravitySummaryCache.get(dbPath);
  if (cached && cached.stamp === stamp) {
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
    antigravitySummaryCache.set(dbPath, { stamp, byId });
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

function nativeTitleFromEvents(agent: AgentKind, events: NormalizedEvent[]): string {
  let latestTitle = "";
  for (const event of events) {
    const raw = asRecord(event.raw);
    const rawType = event.rawType.trim().toLowerCase().replace(/[_-]+/g, " ");
    if (rawType === "custom title" || rawType === "ai title") {
      const candidate = asString(raw.customTitle || raw.aiTitle || raw.title).trim();
      if (candidate) latestTitle = candidate;
      continue;
    }
    if (rawType === "session" || rawType === "session meta" || rawType === "session info") {
      const candidate = asString(raw.title || raw.name).trim();
      if (candidate) latestTitle = candidate;
    }
    if (agent === "sakana" && event.eventKind === "assistant" && Array.isArray(event.textBlocks)) {
      for (const block of event.textBlocks) {
        if (!block.includes("pragma[@std/session-title]")) continue;
        SAKANA_TITLE_PRAGMA_PATTERN.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = SAKANA_TITLE_PRAGMA_PATTERN.exec(block)) !== null) {
          try {
            const parsed = JSON.parse(match[1] ?? "{}") as { title?: unknown };
            const candidate = asString(parsed.title).trim();
            if (candidate) latestTitle = candidate;
          } catch {
            // ignore malformed pragma
          }
        }
      }
    }
  }
  return latestTitle ? cleanSingleLineTitle(latestTitle) : "";
}

function firstUserPromptTitle(events: NormalizedEvent[]): string {
  for (const event of events) {
    if (event.eventKind !== "user") continue;
    const rawText = Array.isArray(event.textBlocks) && event.textBlocks.length > 0
      ? event.textBlocks.join("\n")
      : event.preview;
    const cleaned = cleanSingleLineTitle(rawText);
    if (cleaned) return cleaned;
  }
  return "";
}

function normalizeForComparison(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

function latestUserPromptFromEvents(
  events: NormalizedEvent[],
  initialPrompt: string,
  title: string,
): string {
  const normalizedInitial = normalizeForComparison(initialPrompt);
  const normalizedTitle = normalizeForComparison(title);
  let fallbackCandidate = "";
  let distinctUserCount = 0;
  let lastSeenNormalized = "";

  for (const event of events) {
    if (event.eventKind !== "user") continue;
    const rawText = Array.isArray(event.textBlocks) && event.textBlocks.length > 0
      ? event.textBlocks.join("\n")
      : event.preview;
    const cleaned = cleanSingleLineTitle(rawText);
    if (!cleaned || SYNTHETIC_USER_MARKER_PATTERN.test(cleaned)) continue;
    const norm = normalizeForComparison(cleaned);
    if (norm !== lastSeenNormalized) {
      distinctUserCount += 1;
      lastSeenNormalized = norm;
    }
  }

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (!event) continue;
    const rawType = event.rawType.trim().toLowerCase().replace(/[_-]+/g, " ");
    let rawText = "";
    if (rawType === "last prompt") {
      const raw = asRecord(event.raw);
      rawText = asString(raw.lastPrompt || raw.prompt || raw.text);
    } else if (event.eventKind === "user") {
      rawText = Array.isArray(event.textBlocks) && event.textBlocks.length > 0
        ? event.textBlocks.join("\n")
        : event.preview;
    } else {
      continue;
    }

    const cleaned = cleanSingleLineTitle(rawText);
    if (!cleaned || SYNTHETIC_USER_MARKER_PATTERN.test(cleaned)) continue;
    const norm = normalizeForComparison(cleaned);
    if (norm === normalizedTitle || (normalizedInitial && norm === normalizedInitial)) {
      if (rawType !== "last prompt" && distinctUserCount <= 1) return "";
      continue;
    }
    if (cleaned.length <= 24 && TRIVIAL_CONFIRMATION_PATTERN.test(cleaned)) {
      if (!fallbackCandidate) fallbackCandidate = cleaned;
      continue;
    }
    if (rawType === "last prompt" || distinctUserCount > 1) {
      return cleaned;
    }
  }
  return distinctUserCount > 1 ? fallbackCandidate : "";
}

function compactPathForAction(rawPath: string): string {
  const normalized = normalizeFsPath(rawPath).replace(/\\/g, "/");
  if (!normalized) return "";
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length === 0) return "";
  const last = parts[parts.length - 1] ?? "";
  if (parts.length >= 2 && GENERIC_FILENAMES.has(last.toLowerCase())) {
    return `${parts[parts.length - 2]}/${last}`;
  }
  return last;
}

function normalizeActionToolName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  if (lower === "run_command" || lower === "exec_command" || lower === "bash" || lower === "shell") return "Bash";
  if (lower === "read_file" || lower === "read" || lower === "view_file") return "Read";
  if (lower === "edit_file" || lower === "edit" || lower === "replace_file_content" || lower === "multi_replace_file_content" || lower === "apply_patch") return "Edit";
  if (lower === "write_file" || lower === "write" || lower === "write_to_file") return "Write";
  if (lower === "grep_search" || lower === "grep" || lower === "ripgrep") return "Grep";
  if (lower === "find_by_name" || lower === "glob" || lower === "list_dir") return "Find";
  if (lower === "invoke_subagent" || lower === "agent" || lower === "task") return "Agent";
  return trimmed;
}

function formatToolActionSnippet(event: NormalizedEvent): string {
  const toolLabel = normalizeActionToolName(event.toolName || event.functionName || event.toolType);
  if (!toolLabel) return "";
  const argsText = (event.toolArgsText || "").trim();
  let detail = "";
  if (argsText.startsWith("{")) {
    try {
      const parsed = JSON.parse(argsText) as Record<string, unknown>;
      const pathVal =
        asString(parsed.file_path) ||
        asString(parsed.path) ||
        asString(parsed.Path) ||
        asString(parsed.TargetFile) ||
        asString(parsed.AbsolutePath) ||
        asString(parsed.notebook_path);
      const cmdVal =
        asString(parsed.toolSummary) ||
        asString(parsed.description) ||
        asString(parsed.command) ||
        asString(parsed.CommandLine) ||
        asString(parsed.cmd);
      const queryVal =
        asString(parsed.pattern) ||
        asString(parsed.query) ||
        asString(parsed.Query) ||
        asString(parsed.url) ||
        asString(parsed.Role) ||
        asString(parsed.prompt);
      if (pathVal) {
        detail = compactPathForAction(pathVal);
      } else if (cmdVal) {
        detail = cmdVal.split(/\r?\n/)[0]?.replace(/\s+/g, " ").trim() ?? "";
      } else if (queryVal) {
        detail = queryVal.split(/\r?\n/)[0]?.replace(/\s+/g, " ").trim() ?? "";
      }
    } catch {
      // fall back below
    }
  }
  const combined = detail ? `${toolLabel}: ${detail}` : toolLabel;
  if (combined.length <= ACTION_MAX_CHARS) return combined;
  return `${combined.slice(0, ACTION_MAX_CHARS - 1).trimEnd()}…`;
}

function lastActionFromEvents(events: NormalizedEvent[]): string {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (!event) continue;
    if (event.eventKind === "tool_use") {
      const snippet = formatToolActionSnippet(event);
      if (snippet) return snippet;
    }
  }
  return "";
}

const SYSTEM_MESSAGE_CONTENT_PATTERN = /\[Message\][^\n]*?\bcontent=([\s\S]+)/;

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
}): SessionNaming {
  const { agent, sourceProfile, path: filePath, sessionId, events, sakanaHomes } = input;
  const isGlobalHistoryFile =
    sourceProfile === "claude_history" ||
    (agent === "claude" && path.basename(filePath).toLowerCase() === "history.jsonl");
  if (isGlobalHistoryFile) {
    return { title: "Claude command history" };
  }
  const agMeta = agent === "antigravity" ? lookupAntigravitySummaryMeta(filePath, sessionId) : null;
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
    agMeta?.title || sakanaMeta?.name || sakanaMeta?.title || "",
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
