import path from "node:path";
import type { DiscoveredTraceFile } from "../discovery.js";
import { lookupSakanaSessionMeta, type SakanaSessionRow } from "../sakanaStore.js";
import { asArray, asRecord, asString, compactText, normalizePreview, parseEpochMs } from "../utils.js";
import { guessTimestamp, makeEvent, parseJsonLines } from "./common.js";
import type { ParseOutput, TraceParser } from "./types.js";

function normalizeToolType(rawName: string): string {
  const normalized = rawName.trim().toLowerCase();
  if (!normalized) return "";
  const compact = normalized.replace(/[\s_-]+/g, "");
  if (compact === "bash" || compact === "shell" || compact === "powershell") return "bash";
  if (compact === "readfile" || compact === "read") return "read";
  if (compact === "writefile" || compact === "editfile" || compact === "write" || compact === "edit") return "edit";
  if (compact === "applypatch" || compact === "patch") return "patch";
  if (compact === "readskill") return "skill";
  if (compact === "spawnsubagent" || compact === "runsubagent" || compact === "waitsubtasks") return "subagent";
  if (compact === "websearch") return "web:search";
  return normalized.replace(/\s+/g, "_");
}

function normalizeWebToolType(rawActionType: string): string {
  const normalized = rawActionType.trim().toLowerCase();
  if (normalized === "open_page") return "web:open";
  if (normalized === "find_in_page") return "web:find";
  return "web:search";
}

function extractReasoningText(item: Record<string, unknown>): string {
  const summaryParts: string[] = [];
  for (const entry of asArray(item.summary)) {
    const record = asRecord(entry);
    const text = asString(record.text).trim();
    if (text) summaryParts.push(text);
  }
  if (summaryParts.length > 0) {
    return `Summary: ${summaryParts.join(" ")}`;
  }
  const direct = asString(item.text || item.content).trim();
  return direct || compactText(item.summary);
}

function formatAttachmentSummary(attachments: unknown[]): string {
  const names = attachments
    .map((item) => asString(asRecord(item).name).trim())
    .filter((name) => name.length > 0);
  if (names.length === 0) return `[${attachments.length} attachment${attachments.length === 1 ? "" : "s"}]`;
  return `[attachments: ${names.join(", ")}]`;
}

const SESSION_TITLE_PRAGMA_PREFIX = "<!--pragma[@std/session-title]";
const SESSION_TITLE_PRAGMA_SUFFIX = "-->";

function cleanAssistantContent(content: string): string {
  if (!content.includes(SESSION_TITLE_PRAGMA_PREFIX)) {
    return content.trim();
  }
  let out = "";
  let cursor = 0;
  while (cursor < content.length) {
    const start = content.indexOf(SESSION_TITLE_PRAGMA_PREFIX, cursor);
    if (start === -1) {
      out += content.slice(cursor);
      break;
    }
    const end = content.indexOf(SESSION_TITLE_PRAGMA_SUFFIX, start + SESSION_TITLE_PRAGMA_PREFIX.length);
    if (end === -1) {
      out += content.slice(cursor);
      break;
    }
    let beforeEnd = start;
    while (beforeEnd > cursor && content[beforeEnd - 1] === "\n") {
      beforeEnd -= 1;
    }
    out += content.slice(cursor, beforeEnd);
    let afterEnd = end + SESSION_TITLE_PRAGMA_SUFFIX.length;
    while (afterEnd < content.length && /\s/.test(content[afterEnd] ?? "")) {
      afterEnd += 1;
    }
    cursor = afterEnd;
  }
  return out.trim();
}

function sanitizeRawRow(row: Record<string, unknown>): Record<string, unknown> {
  let hasReservedKey = false;
  for (const key of Object.keys(row)) {
    if (key.startsWith("_sakana")) {
      hasReservedKey = true;
      break;
    }
  }
  if (!hasReservedKey) return row;
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (!key.startsWith("_sakana")) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

function enrichRawWithMeta(row: Record<string, unknown>, meta: SakanaSessionRow | null): Record<string, unknown> {
  if (!meta) return row;
  return {
    ...row,
    ...(meta.model ? { _sakanaModel: meta.model } : {}),
    ...(meta.reasoningEffort ? { _sakanaReasoningEffort: meta.reasoningEffort } : {}),
    ...(meta.project ? { _sakanaProject: meta.project } : {}),
    ...(meta.uiKind ? { _sakanaUiKind: meta.uiKind } : {}),
    ...(meta.name ? { _sakanaName: meta.name } : {}),
  };
}

export class SakanaParser implements TraceParser {
  name = "sakana";
  agent = "sakana" as const;

  canParse(file: DiscoveredTraceFile, headText: string): number {
    let confidence = 0;
    const filePath = file.path.toLowerCase().replace(/\\/g, "/");
    const head = headText.toLowerCase();

    if (filePath.endsWith(".events.jsonl")) return 0;
    if (filePath.includes("/.sakana/sessions/")) confidence += 0.55;
    else if (filePath.includes("/.sakana/")) confidence += 0.35;
    if (filePath.endsWith(".jsonl")) confidence += 0.1;

    const hasTs = head.includes('"ts":') || head.includes('"ts" :');
    if (hasTs && (head.includes('"type":"message"') || head.includes('"type": "message"')) && head.includes('"role"')) {
      confidence += 0.3;
    }
    if (
      head.includes('"type":"token_usage"') ||
      head.includes('"type":"turn_failed"') ||
      head.includes('"type":"middleware"') ||
      head.includes('"compaction_version"')
    ) {
      confidence += 0.35;
    }

    return Math.min(confidence, 1);
  }

  parse(file: DiscoveredTraceFile, text: string): ParseOutput {
    const rows = parseJsonLines(text);
    const sessionId = path.basename(file.path, path.extname(file.path)).trim();
    const meta = lookupSakanaSessionMeta(file.path, file.sakanaHome ? [file.sakanaHome] : undefined);
    const events: ParseOutput["events"] = [];
    const toolNameByCallId = new Map<string, string>();
    const toolTypeByCallId = new Map<string, string>();
    let eventIndex = 1;

    const pushEvent = (seed: Omit<Parameters<typeof makeEvent>[0], "traceId" | "index" | "sessionId">): void => {
      events.push(
        makeEvent({
          traceId: file.id,
          index: eventIndex,
          sessionId,
          ...seed,
        }),
      );
      eventIndex += 1;
    };

    for (const row of rows) {
      const value = sanitizeRawRow(row.value);
      const rawType = asString(value.type).trim().toLowerCase();
      const timestampMs = parseEpochMs(value.ts) ?? guessTimestamp(value);
      const rowOffset = row.offset;

      if (rawType === "message") {
        const role = asString(value.role).trim().toLowerCase() || "assistant";
        const content = asString(value.content);
        const author = asString(value.author).trim();
        const attachments = asArray(value.attachments);
        const isCmd = value.is_cmd === true;

        if (role === "system") {
          const textBlocks = content ? [content] : [];
          pushEvent({
            offset: rowOffset,
            timestampMs,
            eventKind: "system",
            rawType: "message",
            role: "system",
            preview: normalizePreview(content || "system prompt"),
            textBlocks,
            tocLabel: "System",
            searchChunks: ["system", content],
            raw: value,
          });
          continue;
        }

        if (role === "user") {
          if (author) {
            const preview = normalizePreview(content ? `[${author}] ${content}` : `Sub-agent report (${author})`);
            pushEvent({
              offset: rowOffset,
              timestampMs,
              eventKind: "meta",
              rawType: "sub_agent_report",
              role: "user",
              preview,
              textBlocks: content ? [content] : [],
              tocLabel: `Sub-agent: ${author}`,
              searchChunks: ["sub_agent_report", author, content],
              raw: value,
            });
            continue;
          }

          const displayText = content.trim()
            ? content
            : attachments.length > 0
              ? formatAttachmentSummary(attachments)
              : "";
          if (displayText || attachments.length > 0) {
            pushEvent({
              offset: rowOffset,
              timestampMs,
              eventKind: "user",
              rawType: isCmd ? "user_command" : "message",
              role: "user",
              preview: normalizePreview(displayText || "user input"),
              textBlocks: displayText ? [displayText] : [],
              tocLabel: normalizePreview(displayText || "User"),
              searchChunks: ["user", displayText],
              raw: value,
            });
          }
          continue;
        }

        if (role === "assistant") {
          const responseItems = asArray(value.response_items);
          for (const [itemIdx, itemValue] of responseItems.entries()) {
            const item = asRecord(itemValue);
            const itemType = asString(item.type).trim().toLowerCase();
            if (itemType === "reasoning") {
              const reasoningText = extractReasoningText(item);
              if (!reasoningText) continue;
              pushEvent({
                offset: rowOffset + 10 + itemIdx,
                timestampMs,
                eventKind: "reasoning",
                rawType: "reasoning",
                role: "assistant",
                preview: normalizePreview(reasoningText),
                textBlocks: [reasoningText],
                tocLabel: "Reasoning",
                searchChunks: ["reasoning", reasoningText],
                raw: value,
              });
            } else if (itemType === "web_search_call") {
              const itemId = asString(item.id) || `${rowOffset}:ws:${itemIdx}`;
              const action = asRecord(item.action);
              const actionType = asString(action.type);
              const toolType = normalizeWebToolType(actionType);
              const argsText = compactText(action);
              const status = asString(item.status).trim().toLowerCase();
              pushEvent({
                offset: rowOffset + 50 + itemIdx * 2,
                timestampMs,
                eventKind: "tool_use",
                rawType: "web_search_call",
                role: "assistant",
                preview: normalizePreview(argsText ? `web_search: ${argsText}` : "web_search"),
                textBlocks: argsText ? [argsText] : [],
                toolUseId: itemId,
                toolCallId: itemId,
                toolName: "web_search",
                toolType,
                functionName: "web_search",
                toolArgsText: argsText,
                tocLabel: "Tool: web_search",
                searchChunks: ["web_search", toolType, argsText, status],
                raw: value,
              });
              if (status === "completed" || status === "failed") {
                pushEvent({
                  offset: rowOffset + 51 + itemIdx * 2,
                  timestampMs,
                  eventKind: "tool_result",
                  rawType: "web_search_result",
                  role: "tool",
                  preview: normalizePreview(`web_search ${status}`),
                  textBlocks: [status],
                  toolUseId: itemId,
                  toolCallId: itemId,
                  toolName: "web_search",
                  toolType,
                  toolResultText: status,
                  tocLabel: "Result: web_search",
                  hasError: status === "failed",
                  searchChunks: ["web_search", status, argsText],
                  raw: value,
                });
              }
            }
          }

          const toolCalls = asArray(value.tool_calls);
          const cleanedContent = cleanAssistantContent(content);
          if (cleanedContent) {
            pushEvent({
              offset: rowOffset + 200,
              timestampMs,
              eventKind: "assistant",
              rawType: toolCalls.length === 0 ? "sakana_assistant" : "message",
              role: "assistant",
              preview: normalizePreview(cleanedContent),
              textBlocks: [cleanedContent],
              tocLabel: normalizePreview(cleanedContent),
              searchChunks: ["assistant", cleanedContent],
              raw: value,
            });
          }

          for (const [toolIdx, callValue] of toolCalls.entries()) {
            const call = asRecord(callValue);
            const fn = asRecord(call.function);
            const toolName = asString(fn.name || call.name) || "tool";
            const callId = asString(call.id || call.call_id) || `${rowOffset}:tool:${toolIdx}`;
            const rawArgs = fn.arguments !== undefined ? fn.arguments : call.arguments;
            const toolArgsText = typeof rawArgs === "string" ? rawArgs : compactText(rawArgs);
            const toolType = normalizeToolType(toolName);

            toolNameByCallId.set(callId, toolName);
            toolTypeByCallId.set(callId, toolType);

            pushEvent({
              offset: rowOffset + 300 + toolIdx,
              timestampMs,
              eventKind: "tool_use",
              rawType: "tool_call",
              role: "assistant",
              preview: normalizePreview(toolArgsText ? `${toolName}: ${toolArgsText}` : `tool ${toolName}`),
              textBlocks: toolArgsText ? [toolArgsText] : [],
              toolUseId: callId,
              toolCallId: callId,
              toolName,
              toolType,
              functionName: toolName,
              toolArgsText,
              tocLabel: `Tool: ${toolName}`,
              searchChunks: ["tool_call", toolName, toolType, callId, toolArgsText],
              raw: value,
            });
          }
          continue;
        }

        if (role === "tool") {
          const callId = asString(value.tool_call_id || value.call_id);
          const toolName = toolNameByCallId.get(callId) ?? "";
          const toolType = toolTypeByCallId.get(callId) ?? "";
          const exitCode = typeof value.exit_code === "number" && Number.isFinite(value.exit_code) ? value.exit_code : null;
          const hasError = exitCode !== null && exitCode !== 0;
          const resultText = content || (exitCode !== null ? `exit code ${exitCode}` : "");
          pushEvent({
            offset: rowOffset + 500,
            timestampMs,
            eventKind: "tool_result",
            rawType: "tool_result",
            role: "tool",
            preview: normalizePreview(resultText || "tool result"),
            textBlocks: resultText ? [resultText] : [],
            toolUseId: callId,
            toolCallId: callId,
            toolName,
            toolType,
            toolResultText: resultText,
            tocLabel: `Result: ${toolName || "tool"}`,
            hasError,
            searchChunks: ["tool_result", toolName, toolType, callId, resultText],
            raw: value,
          });
          continue;
        }
      }

      if (rawType === "compaction") {
        const reason = asString(value.reason) || "tokens";
        const tokensBefore = typeof value.tokens_before === "number" ? value.tokens_before : null;
        const tokensAfter = typeof value.tokens_after === "number" ? value.tokens_after : null;
        const summary = asString(value.summary);
        const range = tokensBefore !== null && tokensAfter !== null ? `: ${tokensBefore} -> ${tokensAfter}` : "";
        pushEvent({
          offset: rowOffset,
          timestampMs,
          eventKind: "compaction",
          rawType: "compaction",
          role: "system",
          preview: normalizePreview(`Compacted (${reason})${range}`),
          textBlocks: summary ? [summary] : [],
          tocLabel: "Context compacted",
          searchChunks: ["compaction", reason, summary],
          raw: value,
        });
        continue;
      }

      if (rawType === "turn_failed") {
        const errorCode = asString(value.error_code);
        const message = asString(value.message);
        const label = errorCode && message ? `[${errorCode}] ${message}` : message || errorCode || "Turn failed";
        pushEvent({
          offset: rowOffset,
          timestampMs,
          eventKind: "meta",
          rawType: "turn_failed",
          role: "system",
          preview: normalizePreview(label),
          textBlocks: message ? [message] : [],
          tocLabel: "Turn failed",
          hasError: true,
          searchChunks: ["turn_failed", errorCode, message],
          raw: value,
        });
        continue;
      }

      if (rawType === "token_usage") {
        const contextTokens = typeof value.context_tokens === "number" ? value.context_tokens : 0;
        const totalIn = typeof value.total_input_tokens === "number" ? value.total_input_tokens : 0;
        const totalOut = typeof value.total_output_tokens === "number" ? value.total_output_tokens : 0;
        const enriched = enrichRawWithMeta(value, meta);
        pushEvent({
          offset: rowOffset,
          timestampMs,
          eventKind: "meta",
          rawType: "token_usage",
          role: "system",
          preview: normalizePreview(`Token usage: ctx ${contextTokens}, in ${totalIn}, out ${totalOut}`),
          textBlocks: [],
          tocLabel: "Token usage",
          searchChunks: ["token_usage", meta?.model ?? ""],
          raw: enriched,
        });
        continue;
      }

      if (rawType === "middleware") {
        const point = asString(value.point);
        const appliedCount = asArray(value.applied).length;
        const rejectedCount = asArray(value.rejected).length;
        pushEvent({
          offset: rowOffset,
          timestampMs,
          eventKind: "meta",
          rawType: "middleware",
          role: "system",
          preview: normalizePreview(`Middleware ${point || "hook"} (applied: ${appliedCount}, rejected: ${rejectedCount})`),
          textBlocks: [],
          tocLabel: `Middleware: ${point || "hook"}`,
          searchChunks: ["middleware", point],
          raw: value,
        });
        continue;
      }

      if (rawType === "queue" || rawType === "accepted") {
        pushEvent({
          offset: rowOffset,
          timestampMs,
          eventKind: "meta",
          rawType,
          role: "system",
          preview: rawType === "queue" ? `Queue (${asArray(value.pending).length} pending)` : "Input accepted",
          textBlocks: [],
          tocLabel: rawType === "queue" ? "Queue" : "Accepted",
          searchChunks: [rawType],
          raw: value,
        });
      }
    }

    return {
      agent: "sakana",
      parser: this.name,
      sessionId,
      events,
      parseError: rows.length > 0 ? "" : "No parseable Sakana Code events",
    };
  }
}
