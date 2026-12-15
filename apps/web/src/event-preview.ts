import type { NormalizedEvent, TraceTocItem } from "@agentlens/contracts";
import type { TraceTreeNode } from "./trace-tree-model.js";

const TOOL_ARG_PATH_KEYS = ["file_path", "filePath", "Path", "path", "TargetFile", "AbsolutePath", "notebook_path"] as const;
const TOOL_ARG_TEXT_KEYS = [
  "toolSummary",
  "description",
  "command",
  "CommandLine",
  "cmd",
  "pattern",
  "query",
  "Query",
  "url",
  "target",
  "Role",
  "prompt",
  "Prompt",
  "recipient",
  "text",
  "name",
] as const;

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

const GENERIC_SNIPPETS = new Set([
  "user",
  "assistant",
  "system",
  "reasoning",
  "thinking",
  "meta",
  "tool_use",
  "tool_result",
  "tool result",
  "[]",
  "{}",
]);

const IGNORED_XML_BLOCK_PATTERN =
  /<(?:CONTEXT_SUMMARY|ADDITIONAL_METADATA|system-reminder|ide_opened_file|ide_selection|local-command-stdout|local-command-stderr)[^>]*>[\s\S]*?<\/(?:CONTEXT_SUMMARY|ADDITIONAL_METADATA|system-reminder|ide_opened_file|ide_selection|local-command-stdout|local-command-stderr)>/gi;
const USER_REQUEST_BLOCK_PATTERN = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;

export interface LoopWorkBadge {
  label: string;
  tone: "tool" | "error";
}

export interface LoopWorkSummary {
  headline: string;
  badges: LoopWorkBadge[];
  hasError: boolean;
}

export function collapseSingleLine(value: string, maxLength: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, maxLength - 1).trimEnd()}…`;
}

export function compactFilePath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!trimmed) return "";
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length === 0) return trimmed;
  const last = parts[parts.length - 1] ?? "";
  if (parts.length >= 2 && GENERIC_FILENAMES.has(last.toLowerCase())) {
    return `${parts[parts.length - 2]}/${last}`;
  }
  return last;
}

export function normalizeShortToolName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  if (lower === "run_command" || lower === "exec_command" || lower === "bash" || lower === "shell") return "Bash";
  if (lower === "read_file" || lower === "read" || lower === "view_file") return "Read";
  if (
    lower === "edit_file" ||
    lower === "edit" ||
    lower === "replace_file_content" ||
    lower === "multi_replace_file_content" ||
    lower === "apply_patch"
  ) {
    return "Edit";
  }
  if (lower === "write_file" || lower === "write" || lower === "write_to_file") return "Write";
  if (lower === "grep_search" || lower === "grep" || lower === "ripgrep") return "Grep";
  if (lower === "find_by_name" || lower === "glob" || lower === "list_dir") return "Find";
  if (lower === "invoke_subagent" || lower === "agent" || lower === "task") return "Agent";
  return trimmed;
}

function extractTruncatedJsonField(rawArgs: string, keys: readonly string[]): string {
  for (const key of keys) {
    const pattern = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`);
    const match = pattern.exec(rawArgs);
    if (!match?.[1]) continue;
    const unescaped = match[1]
      .replace(/\\n/g, " ")
      .replace(/\\r/g, " ")
      .replace(/\\t/g, " ")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\")
      .trim();
    if (unescaped) return unescaped;
  }
  return "";
}

export function extractToolArgSnippet(event: NormalizedEvent, maxLength = 72): string {
  const rawArgs = event.toolArgsText?.trim();
  if (rawArgs) {
    if (rawArgs.startsWith("{")) {
      try {
        const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const key of TOOL_ARG_PATH_KEYS) {
            const candidate = parsed[key];
            if (typeof candidate === "string" && candidate.trim()) {
              return collapseSingleLine(compactFilePath(candidate), maxLength);
            }
          }
          for (const key of TOOL_ARG_TEXT_KEYS) {
            const candidate = parsed[key];
            if (typeof candidate === "string" && candidate.trim()) {
              const firstLine = candidate.split(/\r?\n/).find((line) => line.trim()) ?? candidate;
              return collapseSingleLine(firstLine, maxLength);
            }
          }
          for (const candidate of Object.values(parsed)) {
            if (typeof candidate === "string" && candidate.trim()) {
              const firstLine = candidate.split(/\r?\n/).find((line) => line.trim()) ?? candidate;
              return collapseSingleLine(firstLine, maxLength);
            }
          }
        }
      } catch {
        const truncatedPath = extractTruncatedJsonField(rawArgs, TOOL_ARG_PATH_KEYS);
        if (truncatedPath) return collapseSingleLine(compactFilePath(truncatedPath), maxLength);
        const truncatedText = extractTruncatedJsonField(rawArgs, TOOL_ARG_TEXT_KEYS);
        if (truncatedText) return collapseSingleLine(truncatedText, maxLength);
      }
    }
    return collapseSingleLine(rawArgs, maxLength);
  }
  const preview = event.preview?.trim() ?? "";
  if (!preview || preview === "[]" || preview === "{}") return "";
  const prefix = `${event.toolName || event.toolType}:`;
  const stripped =
    event.toolName && preview.toLowerCase().startsWith(prefix.toLowerCase())
      ? preview.slice(prefix.length).trim()
      : preview;
  if (
    !stripped ||
    stripped.toLowerCase() === `tool ${event.toolName}`.toLowerCase() ||
    stripped.toLowerCase() === (event.toolName || "").toLowerCase()
  ) {
    return "";
  }
  return collapseSingleLine(stripped, maxLength);
}

export function extractErrorSnippet(event: NormalizedEvent, maxLength = 84): string {
  if (!event.hasError) return "";
  const source = event.toolResultText || event.preview || "";
  const firstLine = source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && line !== "{}" && line !== "[]");
  return firstLine ? collapseSingleLine(firstLine, maxLength) : "";
}

export function extractReadableSnippet(event: NormalizedEvent, maxLength = 72): string {
  const joinedBlocks = Array.isArray(event.textBlocks) && event.textBlocks.length > 0 ? event.textBlocks.join("\n") : "";
  const previewHasXml = /<[A-Za-z_/-]+[^>]*>/.test(event.preview || "");
  const candidates = previewHasXml
    ? [joinedBlocks, event.preview || "", event.eventKind === "tool_result" ? event.toolResultText || "" : ""]
    : [event.preview || "", joinedBlocks, event.eventKind === "tool_result" ? event.toolResultText || "" : ""];
  for (const raw of candidates) {
    if (!raw.trim()) continue;
    const withoutBlocks = raw.replace(IGNORED_XML_BLOCK_PATTERN, " ");
    const userMatch = USER_REQUEST_BLOCK_PATTERN.exec(withoutBlocks);
    const body = (userMatch?.[1] ?? withoutBlocks).replace(/<[^>]+>/g, " ");
    const firstLine = body
      .split(/\r?\n/)
      .map((line) => line.replace(/^[#>*\-\s]+/, "").trim())
      .find((line) => line.length > 0 && !GENERIC_SNIPPETS.has(line.toLowerCase()));
    if (!firstLine) continue;
    const cleaned = collapseSingleLine(firstLine, maxLength);
    if (cleaned && !GENERIC_SNIPPETS.has(cleaned.toLowerCase())) {
      return cleaned;
    }
  }
  return "";
}

function collectSubtreeEvents(root: TraceTreeNode): NormalizedEvent[] {
  const collected: NormalizedEvent[] = [];
  const stack: TraceTreeNode[] = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    collected.push(current.event);
    for (let i = current.children.length - 1; i >= 0; i -= 1) {
      stack.push(current.children[i]!);
    }
  }
  collected.sort((left, right) => left.index - right.index);
  return collected;
}

export function summarizeLoopWork(node: TraceTreeNode): LoopWorkSummary {
  const events = collectSubtreeEvents(node);
  const toolGroups = new Map<string, { displayName: string; count: number; targets: string[] }>();
  let totalToolCalls = 0;
  let errorCount = 0;
  let assistantSnippet = "";
  let reasoningSnippet = "";

  for (const event of events) {
    if (event.hasError) errorCount += 1;
    if (event.eventKind === "tool_use") {
      const displayName = normalizeShortToolName(event.toolName || event.functionName || event.toolType || "Tool");
      const key = displayName.toLowerCase();
      const target = extractToolArgSnippet(event, 38);
      const group = toolGroups.get(key) ?? { displayName, count: 0, targets: [] };
      group.count += 1;
      if (target && !group.targets.includes(target)) {
        group.targets.push(target);
      }
      toolGroups.set(key, group);
      totalToolCalls += 1;
    } else if (event.eventKind === "assistant" && !assistantSnippet) {
      assistantSnippet = extractReadableSnippet(event, 68);
    } else if (event.eventKind === "reasoning" && !reasoningSnippet) {
      reasoningSnippet = extractReadableSnippet(event, 60);
    }
  }

  const badges: LoopWorkBadge[] = [];
  const orderedGroups = Array.from(toolGroups.values()).sort((a, b) => b.count - a.count);
  for (const group of orderedGroups.slice(0, 3)) {
    badges.push({
      label: `${group.count} ${group.displayName.toLowerCase()}`,
      tone: "tool",
    });
  }
  if (errorCount > 0) {
    badges.push({ label: `${errorCount} err`, tone: "error" });
  }

  let headline = "Model call";
  if (totalToolCalls > 0) {
    const groups = Array.from(toolGroups.values());
    if (groups.length === 1) {
      const only = groups[0]!;
      if (only.targets.length === 0) {
        headline = only.count > 1 ? `${only.displayName} ×${only.count}` : only.displayName;
      } else if (only.targets.length === 1) {
        const suffix = only.count > 1 ? ` (×${only.count})` : "";
        headline = collapseSingleLine(`${only.displayName}: ${only.targets[0]}${suffix}`, 68);
      } else if (only.targets.length === 2 && only.count === 2) {
        headline = collapseSingleLine(`${only.displayName}: ${only.targets[0]}, ${only.targets[1]}`, 68);
      } else {
        headline = collapseSingleLine(`${only.displayName}: ${only.targets[0]} (+${only.count - 1})`, 68);
      }
    } else {
      const formatGroup = (group: { displayName: string; count: number; targets: string[] }): string => {
        if (group.targets[0]) return `${group.displayName}: ${group.targets[0]}`;
        return group.count > 1 ? `${group.displayName} ×${group.count}` : group.displayName;
      };
      const parts = groups.slice(0, 2).map(formatGroup);
      const extra = groups.length > 2 ? ` (+${groups.length - 2})` : "";
      headline = collapseSingleLine(`${parts.join(" · ")}${extra}`, 68);
    }
  } else if (assistantSnippet) {
    headline = assistantSnippet;
  } else if (reasoningSnippet) {
    headline = collapseSingleLine(`Thinking: ${reasoningSnippet}`, 68);
  }

  return {
    headline,
    badges,
    hasError: errorCount > 0,
  };
}

export function summarizeTurnOutcome(node: TraceTreeNode): string {
  if (node.event.eventKind !== "user" || node.children.length === 0) return "";
  const events = collectSubtreeEvents(node);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (!event || event.eventKind !== "assistant") continue;
    const snippet = extractReadableSnippet(event, 96);
    if (snippet) return snippet;
  }
  return "";
}

const GENERIC_TOC_RESULT_PATTERN = /^result:\s*(?:tool|toolu_|call_|fc_)/i;

export function extractTocSnippet(row: TraceTocItem, event?: NormalizedEvent): string {
  if (event) {
    if (event.eventKind === "tool_use") {
      const arg = extractToolArgSnippet(event, 56);
      if (arg) return arg;
      const toolLabel = normalizeShortToolName(event.toolName || event.functionName || "");
      if (toolLabel && toolLabel.toLowerCase() !== (row.toolType || "").toLowerCase()) {
        return toolLabel;
      }
    } else if (event.eventKind === "tool_result") {
      if (event.hasError) {
        const err = extractErrorSnippet(event, 56);
        if (err) return err;
      }
      const out = extractReadableSnippet(event, 56);
      if (out && !GENERIC_TOC_RESULT_PATTERN.test(out)) return out;
      return "";
    } else {
      const text = extractReadableSnippet(event, 60);
      if (text) return text;
    }
  }
  const rawLabel = (row.label || "").trim();
  if (!rawLabel) return "";
  const cleaned = collapseSingleLine(rawLabel.replace(/^Tool:\s*/i, ""), 56);
  const lower = cleaned.toLowerCase();
  if (
    !cleaned ||
    GENERIC_SNIPPETS.has(lower) ||
    GENERIC_TOC_RESULT_PATTERN.test(cleaned) ||
    lower === row.eventKind.toLowerCase() ||
    (row.toolType && lower === row.toolType.toLowerCase())
  ) {
    return "";
  }
  return cleaned;
}
