import { describe, expect, it } from "vitest";
import { mergeConfig } from "../config.js";
import type { DiscoveredTraceFile } from "../discovery.js";
import { deriveSessionMetrics } from "../metrics.js";
import { AntigravityParser } from "./antigravity.js";

function makeDiscoveredFile(
  pathValue = "/tmp/.gemini/antigravity-cli/brain/agy-session-1/.system_generated/logs/transcript.jsonl",
): DiscoveredTraceFile {
  return {
    id: "trace-antigravity",
    path: pathValue,
    sourceProfile: "antigravity_brain",
    agentHint: "antigravity",
    parserHint: "antigravity",
    sizeBytes: 1,
    mtimeMs: 1,
    ino: 1,
    dev: 1,
  };
}

describe("AntigravityParser", () => {
  it("recognizes antigravity transcript jsonl files", () => {
    const parser = new AntigravityParser();
    const confidence = parser.canParse(
      makeDiscoveredFile(),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-06-17T18:49:16.000Z",
        content: "Plan ready.",
      }),
    );

    expect(confidence).toBeGreaterThan(0.8);
  });

  it("does not override explicit gemini hints", () => {
    const parser = new AntigravityParser();
    const file = {
      ...makeDiscoveredFile(),
      agentHint: "gemini" as const,
      parserHint: "gemini" as const,
    };
    const confidence = parser.canParse(
      file,
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Plan ready.",
      }),
    );

    expect(confidence).toBe(0);
  });

  it("parses user, assistant, system, meta, and tool call events", () => {
    const parser = new AntigravityParser();
    const text = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-06-17T18:49:10.000Z",
        content: "inspect the repo",
      }),
      JSON.stringify({
        step_index: 1,
        source: "SYSTEM",
        type: "CONVERSATION_HISTORY",
        status: "DONE",
        created_at: "2026-06-17T18:49:11.000Z",
        content: "duplicated prior conversation that should not be indexed",
      }),
      JSON.stringify({
        step_index: 2,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-06-17T18:49:12.000Z",
        content: "workspace ready",
      }),
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-06-17T18:49:13.000Z",
        content: "I will inspect the files.",
      }),
      JSON.stringify({
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-06-17T18:49:14.000Z",
        tool_calls: [
          {
            name: "list_dir",
            arguments: { path: ".", explanation: "x".repeat(260) },
          },
        ],
      }),
      JSON.stringify({
        step_index: 5,
        source: "MODEL",
        type: "LIST_DIRECTORY",
        status: "DONE",
        created_at: "2026-06-17T18:49:15.000Z",
        content: "package.json\npackages",
      }),
    ].join("\n");

    const output = parser.parse(makeDiscoveredFile(), text);

    expect(output.agent).toBe("antigravity");
    expect(output.parser).toBe("antigravity");
    expect(output.sessionId).toBe("agy-session-1");
    expect(output.parseError).toBe("");
    expect(output.events.map((event) => event.eventKind)).toEqual([
      "user",
      "meta",
      "system",
      "assistant",
      "tool_use",
      "tool_result",
    ]);
    expect(output.events[0]?.preview).toBe("inspect the repo");
    expect(output.events[3]?.preview).toBe("I will inspect the files.");
    expect(output.events[1]?.searchText).not.toContain("duplicated prior conversation");
    expect(output.events[1]?.raw).not.toHaveProperty("content");
    expect(output.events[4]?.toolName).toBe("list_dir");
    expect(output.events[4]?.toolType).toBe("list_directory");
    expect(output.events[4]?.toolArgsText).toContain("x".repeat(260));
    expect(output.events[5]?.toolCallId).toBe(output.events[4]?.toolCallId);
    expect(output.events[5]?.toolResultText).toContain("package.json");
  });

  it("preserves full long content for search and detail text", () => {
    const parser = new AntigravityParser();
    const longContent = `first line\n${"long output ".repeat(80)}tail marker`;
    const text = [
      JSON.stringify({
        step_index: 0,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-06-17T18:49:10.000Z",
        content: longContent,
      }),
    ].join("\n");

    const output = parser.parse(makeDiscoveredFile(), text);

    expect(output.events[0]?.preview).toBe("first line");
    expect(output.events[0]?.textBlocks).toEqual([longContent]);
    expect(output.events[0]?.searchText).toContain("tail marker");
  });

  it("shows what the user typed, without Antigravity's request wrapper and metadata", () => {
    const parser = new AntigravityParser();
    const content = [
      "<USER_REQUEST>\nhi there\nsecond line\n</USER_REQUEST>",
      "<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-04T12:34:19+01:00.\n</ADDITIONAL_METADATA>",
      "<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection`.\n</USER_SETTINGS_CHANGE>",
    ].join("\n");
    const text = JSON.stringify({
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-04T11:34:19Z",
      content,
    });

    const [event] = parser.parse(makeDiscoveredFile(), text).events;

    expect(event?.eventKind).toBe("user");
    expect(event?.preview).toBe("hi there");
    expect(event?.textBlocks).toEqual(["hi there\nsecond line"]);
    expect(event?.raw).toMatchObject({ content });
  });

  it("reports the tokens, model and cost that model response rows carry", () => {
    const parser = new AntigravityParser();
    const text = [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-04T11:34:19Z",
        content: "<USER_REQUEST>\nlist the repo\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-04T11:34:19Z",
        model: "gemini-4-hydrogen-high",
        input_tokens: 12_000,
        cache_read_tokens: 0,
        output_tokens: 70,
        content: "Listing it.",
        // The tool call shares this row: its tokens count once.
        tool_calls: [{ name: "list_dir", args: { DirectoryPath: "." } }],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-04T11:34:48Z",
        model: "gemini-4-hydrogen-high",
        input_tokens: 2_000,
        cache_read_tokens: 10_000,
        output_tokens: 30,
        content: "Done.",
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n");
    const config = mergeConfig({
      models: { defaultContextWindowTokens: 200_000, contextWindows: [{ model: "gemini-4-hydrogen", contextWindowTokens: 1_000_000 }] },
      cost: {
        enabled: true,
        currency: "USD",
        unknownModelPolicy: "n_a",
        modelRates: [
          {
            model: "gemini-4-hydrogen",
            inputPer1MUsd: 1.5,
            outputPer1MUsd: 7.5,
            cachedReadPer1MUsd: 0.075,
            cachedCreatePer1MUsd: 0,
            reasoningOutputPer1MUsd: 0,
            contextWindowTokens: 1_000_000,
          },
        ],
      },
    });

    const metrics = deriveSessionMetrics(parser.parse(makeDiscoveredFile(), text).events, "antigravity", config);

    expect(metrics.tokenTotals).toMatchObject({
      inputTokens: 14_000,
      cachedReadTokens: 10_000,
      outputTokens: 100,
      totalTokens: 24_100,
    });
    expect(metrics.modelTokenSharesTop).toEqual([{ model: "gemini-4-hydrogen-high", tokens: 24_100, percent: 100 }]);
    // The larger prompt (2,000 + 10,000 cached) of a 1M window.
    expect(metrics.contextWindowPct).toBeCloseTo(1.2);
    // 14,000 input at $1.5/M + 10,000 cached at $0.075/M + 100 output at $7.5/M
    expect(metrics.costEstimateUsd).toBeCloseTo(0.0225, 6);
  });

  it("reports no usage for transcripts written before rows carried token counts", () => {
    const parser = new AntigravityParser();
    const text = JSON.stringify({
      step_index: 0,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-06-17T18:49:13.000Z",
      content: "Plan ready.",
    });

    const metrics = deriveSessionMetrics(parser.parse(makeDiscoveredFile(), text).events, "antigravity", mergeConfig());

    expect(metrics.tokenTotals.totalTokens).toBe(0);
    expect(metrics.modelTokenSharesTop).toEqual([]);
  });

  it("pairs Antigravity GENERIC tool results with preceding tool calls and inherits toolName/toolType", () => {
    const parser = new AntigravityParser();
    const text = [
      JSON.stringify({
        step_index: 10,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-15T20:19:00Z",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "npm test" } },
          { name: "read_file", args: { Path: "/repo/App.tsx" } },
        ],
      }),
      JSON.stringify({
        step_index: 11,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-15T20:19:02Z",
        content: "Command exited with code 0.",
      }),
      JSON.stringify({
        step_index: 12,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-15T20:19:03Z",
        content: "Showing lines 1-20",
      }),
    ].join("\n");

    const output = parser.parse(makeDiscoveredFile(), text);
    expect(output.events.map((e) => e.eventKind)).toEqual(["tool_use", "tool_use", "tool_result", "tool_result"]);
    expect(output.events[2]?.toolUseId).toBe(output.events[0]?.toolUseId);
    expect(output.events[2]?.toolName).toBe("run_command");
    expect(output.events[2]?.toolType).toBe("bash");
    expect(output.events[3]?.toolUseId).toBe(output.events[1]?.toolUseId);
    expect(output.events[3]?.toolName).toBe("read_file");
    expect(output.events[3]?.toolType).toBe("read");
  });
});
