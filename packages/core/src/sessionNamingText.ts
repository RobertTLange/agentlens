import os from "node:os";
import path from "node:path";
import type { AgentKind, NormalizedEvent } from "@agentlens/contracts";
import { asRecord, asString } from "./utils.js";

const TITLE_MAX_CHARS = 84;
const ACTION_MAX_CHARS = 72;
const TRIVIAL_CONFIRMATION_PATTERN =
  /^(?:yes|yeah|yep|yup|no|nope|ok|okay|sure|thanks|thank you|thx|go ahead|proceed|continue|do it|looks good|sounds good|lgtm|please|yes,?\s*please|please do|approved|confirm|done|great|nice)[\s.!?,]*$/i;
const SYNTHETIC_USER_MARKER_PATTERN = /^\[Request interrupted by user[^\]]*\]$/i;
const GENERIC_FILENAMES = new Set([
  "index.ts",
  "index.tsx",
  "index.js",
  "index.jsx",
  "main.ts",
  "main.py",
  "mod.rs",
  "transcript.jsonl",
  "styles.css",
]);
const SAKANA_TITLE_PRAGMA_PATTERN = /<!--\s*pragma\[@std\/session-title\]\s*(\{[\s\S]*?\})\s*-->/g;
const USER_REQUEST_BLOCK_PATTERN = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;
const IGNORED_XML_BLOCK_PATTERN =
  /<(?:CONTEXT_SUMMARY|ADDITIONAL_METADATA|system-reminder|ide_opened_file|ide_selection|local-command-stdout|local-command-stderr|command-name|command-args)[^>]*>[\s\S]*?<\/(?:CONTEXT_SUMMARY|ADDITIONAL_METADATA|system-reminder|ide_opened_file|ide_selection|local-command-stdout|local-command-stderr|command-name|command-args)>/gi;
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

export function normalizeFsPath(raw: string): string {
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

export function looksLikeAbsPath(value: string): boolean {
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

export function cleanSingleLineTitle(raw: string): string {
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

export function nativeTitleFromEvents(agent: AgentKind, events: NormalizedEvent[]): string {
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

export function firstUserPromptTitle(events: NormalizedEvent[]): string {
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

export function latestUserPromptFromEvents(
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

export function lastActionFromEvents(events: NormalizedEvent[]): string {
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
