import { describe, expect, it } from "vitest";
import type { DiscoveredTraceFile } from "../discovery.js";
import { ClaudeParser } from "./claude.js";

function makeDiscoveredFile(): DiscoveredTraceFile {
  return {
    id: "trace-claude",
    path: "/tmp/.claude/projects/proj/session.jsonl",
    sourceProfile: "claude_projects",
    agentHint: "claude",
    parserHint: "claude",
    sizeBytes: 1,
    mtimeMs: 1,
    ino: 1,
    dev: 1,
  };
}

describe("ClaudeParser", () => {
  it("sets normalized toolType for WebSearch tool_use/tool_result entries", () => {
    const parser = new ClaudeParser();
    const text = [
      JSON.stringify({
        type: "assistant",
        sessionId: "sess-1",
        uuid: "a1",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_1",
              name: "WebSearch",
              input: { query: "agentlens parser" },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        sessionId: "sess-1",
        uuid: "u1",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              content: "result text",
            },
          ],
        },
      }),
    ].join("\n");

    const output = parser.parse(makeDiscoveredFile(), text);
    expect(output.events.map((event) => event.eventKind)).toEqual(["tool_use", "tool_result"]);

    const toolUseEvent = output.events[0];
    const toolResultEvent = output.events[1];
    expect(toolUseEvent?.toolType).toBe("websearch");
    expect(toolResultEvent?.toolType).toBe("websearch");
    expect(toolUseEvent?.searchText).toContain("websearch");
    expect(toolResultEvent?.searchText).toContain("websearch");
  });

  it("extracts reasoning preview text from assistant thinking blocks", () => {
    const parser = new ClaudeParser();
    const text = JSON.stringify({
      type: "assistant",
      sessionId: "sess-1",
      uuid: "a1",
      message: {
        role: "assistant",
        content: [
          {
            type: "thinking",
            thinking: "The user asked about weather in Moscow. Let me provide a concise answer.",
            signature: "abc",
          },
        ],
      },
    });

    const output = parser.parse(makeDiscoveredFile(), text);
    expect(output.events).toHaveLength(1);

    const reasoningEvent = output.events[0];
    expect(reasoningEvent?.eventKind).toBe("reasoning");
    expect(reasoningEvent?.preview).toContain("The user asked about weather in Moscow");
    expect(reasoningEvent?.tocLabel).toContain("The user asked about weather in Moscow");
    expect(reasoningEvent?.textBlocks[0]).toContain("The user asked about weather in Moscow");
  });

  it("normalizes compact_boundary system rows to compaction events", () => {
    const parser = new ClaudeParser();
    const text = JSON.stringify({
      type: "system",
      subtype: "compact_boundary",
      sessionId: "sess-1",
      content: "Conversation compacted",
      compactMetadata: { trigger: "manual", preTokens: 32886 },
    });

    const output = parser.parse(makeDiscoveredFile(), text);
    expect(output.events).toHaveLength(1);

    const compactionEvent = output.events[0];
    expect(compactionEvent?.eventKind).toBe("compaction");
    expect(compactionEvent?.tocLabel).toBe("Context compacted");
    expect(compactionEvent?.rawType).toBe("compact_boundary");
    expect(compactionEvent?.preview).toContain("Conversation compacted");
  });

  it("falls back to a stable compact boundary label when content and metadata are empty", () => {
    const parser = new ClaudeParser();
    const text = JSON.stringify({
      type: "system",
      subtype: "compact_boundary",
      sessionId: "sess-1",
      compactMetadata: {},
    });

    const output = parser.parse(makeDiscoveredFile(), text);
    expect(output.events).toHaveLength(1);

    const compactionEvent = output.events[0];
    expect(compactionEvent?.eventKind).toBe("compaction");
    expect(compactionEvent?.preview).toBe("Context compacted");
    expect(compactionEvent?.tocLabel).toBe("Context compacted");
  });

  it("extracts readable previews for Claude system subtype rows like turn_duration and stop_hook_summary", () => {
    const parser = new ClaudeParser();
    const text = [
      JSON.stringify({
        type: "system",
        subtype: "turn_duration",
        durationMs: 2940,
        sessionId: "sess-1",
      }),
      JSON.stringify({
        type: "system",
        subtype: "stop_hook_summary",
        hookCount: 2,
        sessionId: "sess-1",
      }),
    ].join("\n");

    const output = parser.parse(makeDiscoveredFile(), text);
    expect(output.events).toHaveLength(2);
    expect(output.events[0]?.eventKind).toBe("system");
    expect(output.events[0]?.preview).toBe("Turn duration (2.9 s)");
    expect(output.events[0]?.tocLabel).toBe("Turn duration (2.9 s)");
    expect(output.events[1]?.preview).toBe("Stop hook summary (2 hooks)");
  });

  it("does not treat cost-state startTime as the event timestamp", () => {
    const parser = new ClaudeParser();
    const text = [
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-15T18:00:00.000Z",
        sessionId: "sess-1",
        message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
      }),
      JSON.stringify({
        type: "cost-state",
        sessionId: "sess-1",
        startTime: Date.parse("2026-12-10T10:00:00.000Z"),
        totalCostUSD: 1.25,
      }),
    ].join("\n");

    const output = parser.parse(makeDiscoveredFile(), text);
    expect(output.events).toHaveLength(2);
    expect(output.events[0]?.timestampMs).toBe(Date.parse("2026-12-15T18:00:00.000Z"));
    expect(output.events[1]?.timestampMs).toBeNull();
  });

  it("keeps parentUuid in parentEventId without polluting parentToolUseId", () => {
    const parser = new ClaudeParser();
    const text = [
      JSON.stringify({
        type: "user",
        uuid: "u-1",
        parentUuid: "prev-0",
        sessionId: "sess-1",
        message: { role: "user", content: "Fix sidebar" },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a-1",
        parentUuid: "u-1",
        sessionId: "sess-1",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "On it." }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a-2",
        parentUuid: "a-1",
        parent_tool_use_id: "toolu_parent_1",
        sessionId: "sess-1",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Subagent reply." }],
        },
      }),
    ].join("\n");

    const output = parser.parse(makeDiscoveredFile(), text);
    expect(output.events).toHaveLength(3);
    expect(output.events[0]?.parentEventId).toBe("prev-0");
    expect(output.events[0]?.parentToolUseId).toBe("");
    expect(output.events[1]?.parentToolUseId).toBe("");
    expect(output.events[2]?.parentToolUseId).toBe("toolu_parent_1");
  });
});
