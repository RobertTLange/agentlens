import { describe, expect, it } from "vitest";
import type { NormalizedEvent } from "@agentlens/contracts";
import {
  compactFilePath,
  extractReadableSnippet,
  extractTocSnippet,
  extractToolArgSnippet,
  summarizeLoopWork,
  summarizeTurnOutcome,
} from "./event-preview.js";
import type { TraceTreeNode } from "./trace-tree-model.js";

function makeEvent(overrides: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return {
    eventId: "e-1",
    traceId: "trace-1",
    index: 1,
    offset: 0,
    timestampMs: 1_700_000_000_000,
    sessionId: "sess-1",
    eventKind: "assistant",
    rawType: "message",
    role: "assistant",
    preview: "",
    textBlocks: [],
    toolUseId: "",
    parentToolUseId: "",
    toolName: "",
    toolType: "",
    toolCallId: "",
    functionName: "",
    toolArgsText: "",
    toolResultText: "",
    parentEventId: "",
    tocLabel: "",
    hasError: false,
    searchText: "",
    raw: {},
    ...overrides,
  };
}

describe("event-preview", () => {
  it("compacts absolute file paths while keeping parent folder for generic filenames", () => {
    expect(compactFilePath("/Users/rob/Dropbox/projects/agentlens/apps/web/src/TraceTree.tsx")).toBe("TraceTree.tsx");
    expect(compactFilePath("/Users/rob/Dropbox/projects/agentlens/packages/contracts/src/index.ts")).toBe("src/index.ts");
  });

  it("extracts tool argument snippets from JSON paths and commands", () => {
    const editEv = makeEvent({
      eventKind: "tool_use",
      toolName: "edit_file",
      toolArgsText: JSON.stringify({ Path: "/Users/rob/app/src/App.tsx" }),
    });
    expect(extractToolArgSnippet(editEv)).toBe("App.tsx");

    const bashEv = makeEvent({
      eventKind: "tool_use",
      toolName: "run_command",
      toolArgsText: JSON.stringify({ CommandLine: "npm test -- --run\necho done" }),
    });
    expect(extractToolArgSnippet(bashEv)).toBe("npm test -- --run");

    const truncatedEv = makeEvent({
      eventKind: "tool_use",
      toolName: "Bash",
      toolArgsText: '{"command":"git status --short && npm test -- --run',
    });
    expect(extractToolArgSnippet(truncatedEv)).toBe("git status --short && npm test -- --run");
  });

  it("summarizes a tool-heavy loop with tool targets and error badges", () => {
    const loopNode: TraceTreeNode = {
      loopNumber: 3,
      event: makeEvent({
        eventId: "e-10",
        index: 10,
        eventKind: "reasoning",
        preview: "Checking failing test",
        modelUsage: {
          agent: "claude",
          model: "claude-opus-4-6",
          inputTokens: 1000,
          cachedInputTokens: 900,
          outputTokens: 100,
          totalTokens: 1100,
          costUsd: 0.012,
        },
      }),
      children: [
        {
          event: makeEvent({
            eventId: "e-11",
            index: 11,
            eventKind: "tool_use",
            toolName: "Edit",
            toolArgsText: JSON.stringify({ file_path: "/repo/apps/web/src/TraceTree.tsx" }),
          }),
          children: [],
        },
        {
          event: makeEvent({
            eventId: "e-12",
            index: 12,
            eventKind: "tool_use",
            toolName: "Bash",
            toolArgsText: JSON.stringify({ command: "npm test" }),
          }),
          children: [
            {
              event: makeEvent({
                eventId: "e-13",
                index: 13,
                eventKind: "tool_result",
                hasError: true,
                toolResultText: "FAIL src/App.test.tsx",
              }),
              children: [],
            },
          ],
        },
      ],
    };

    const summary = summarizeLoopWork(loopNode);
    expect(summary.headline).toBe("Edit: TraceTree.tsx · Bash: npm test");
    expect(summary.hasError).toBe(true);
    expect(summary.badges).toEqual([
      { label: "1 edit", tone: "tool" },
      { label: "1 bash", tone: "tool" },
      { label: "1 err", tone: "error" },
    ]);
  });

  it("summarizes reply-only, reasoning-only, and empty loops cleanly", () => {
    const replySummary = summarizeLoopWork({
      loopNumber: 1,
      event: makeEvent({ eventKind: "assistant", preview: "Updated all three columns." }),
      children: [],
    });
    expect(replySummary.headline).toBe("Updated all three columns.");
    expect(replySummary.badges).toEqual([]);

    const thinkingSummary = summarizeLoopWork({
      loopNumber: 2,
      event: makeEvent({ eventKind: "reasoning", preview: "Inspecting layout styles" }),
      children: [],
    });
    expect(thinkingSummary.headline).toBe("Thinking: Inspecting layout styles");

    const emptySummary = summarizeLoopWork({
      loopNumber: 3,
      event: makeEvent({ eventKind: "system", preview: "system" }),
      children: [],
    });
    expect(emptySummary.headline).toBe("Model call");
  });

  it("strips XML wrappers and skips generic placeholders in extractReadableSnippet", () => {
    expect(
      extractReadableSnippet(
        makeEvent({
          eventKind: "user",
          textBlocks: ["<system-reminder>ignore</system-reminder><USER_REQUEST>\nFix layout\n</USER_REQUEST>"],
        }),
      ),
    ).toBe("Fix layout");
    expect(extractReadableSnippet(makeEvent({ eventKind: "system", preview: "system" }))).toBe("");
  });

  it("extracts concise TOC snippets and hides noisy raw tool-result IDs", () => {
    const toolEv = makeEvent({
      eventKind: "tool_use",
      toolName: "Bash",
      toolType: "bash",
      toolArgsText: JSON.stringify({ command: "git status -s" }),
    });
    expect(
      extractTocSnippet(
        {
          eventId: "e-1",
          index: 1,
          timestampMs: 1_700_000_000_000,
          eventKind: "tool_use",
          colorKey: "tool_use",
          toolType: "bash",
          label: "Tool: Bash",
        },
        toolEv,
      ),
    ).toBe("git status -s");

    const noisyResult = makeEvent({
      eventKind: "tool_result",
      toolType: "bash",
      preview: "Result: toolu_01ABCDEF",
      toolResultText: "",
    });
    expect(
      extractTocSnippet(
        {
          eventId: "e-2",
          index: 2,
          timestampMs: 1_700_000_000_000,
          eventKind: "tool_result",
          colorKey: "tool_result",
          toolType: "bash",
          label: "Result: toolu_01ABCDEF",
        },
        noisyResult,
      ),
    ).toBe("");
  });

  it("extracts the final assistant reply snippet for a user turn", () => {
    const turnNode: TraceTreeNode = {
      event: makeEvent({ eventId: "u-1", index: 1, eventKind: "user", preview: "Fix the sidebar" }),
      children: [
        {
          loopNumber: 1,
          event: makeEvent({ eventId: "a-1", index: 2, eventKind: "assistant", preview: "Checking sidebar now." }),
          children: [],
        },
        {
          loopNumber: 2,
          event: makeEvent({ eventId: "a-2", index: 3, eventKind: "assistant", preview: "Both changes are in and verified." }),
          children: [],
        },
      ],
    };
    expect(summarizeTurnOutcome(turnNode)).toBe("Both changes are in and verified.");
  });
});
