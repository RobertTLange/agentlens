import { mkdtemp, mkdir, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { TraceSummary } from "@agentlens/contracts";
import { describe, expect, it } from "vitest";
import { mergeConfig } from "../config.js";
import { TraceIndex } from "../traceIndex.js";

async function createTempRoot(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "agentlens-core-activity-"));
}

interface StatusFixtureOptions {
  mtimeMs?: number;
  statusRunningTtlMs?: number;
  statusWaitingTtlMs?: number;
}

const FIXTURE_BASE_MS = Date.parse("2026-02-12T10:00:00.000Z");

function rebaseFixtureLinesToAnchor(lines: string[], anchorMs: number): string[] {
  return lines.map((line) => {
    try {
      const parsed = JSON.parse(line) as { timestamp?: unknown };
      if (typeof parsed.timestamp === "string" && parsed.timestamp.startsWith("2026-02-12T10:00:")) {
        const parsedMs = Date.parse(parsed.timestamp);
        if (Number.isFinite(parsedMs)) {
          return JSON.stringify({
            ...parsed,
            timestamp: new Date(anchorMs + (parsedMs - FIXTURE_BASE_MS)).toISOString(),
          });
        }
      }
    } catch {
      // keep raw line
    }
    return line;
  });
}

async function loadSummaryForCodexLines(
  lines: string[],
  options: StatusFixtureOptions = {},
): Promise<TraceSummary> {
  const root = await createTempRoot();
  const codexDir = path.join(root, ".codex", "sessions", "2026", "02", "12");
  await mkdir(codexDir, { recursive: true });
  const tracePath = path.join(codexDir, "status-test.jsonl");
  const anchorMs = options.mtimeMs ?? Date.now();
  await writeFile(tracePath, rebaseFixtureLinesToAnchor(lines, anchorMs - 2_000).join("\n"), "utf8");
  if (options.mtimeMs !== undefined) {
    const mtime = new Date(options.mtimeMs);
    await utimes(tracePath, mtime, mtime);
  }

  const config = mergeConfig({
    scan: {
      mode: "adaptive",
      intervalSeconds: 2,
      intervalMinMs: 200,
      intervalMaxMs: 3000,
      fullRescanIntervalMs: 900_000,
      batchDebounceMs: 120,
      recentEventWindow: 400,
      includeMetaDefault: true,
      statusRunningTtlMs: options.statusRunningTtlMs ?? 300_000,
      statusWaitingTtlMs: options.statusWaitingTtlMs ?? 900_000,
    },
    sessionLogDirectories: [],
    sources: {
      codex_home: {
        name: "codex_home",
        enabled: true,
        roots: [path.join(root, ".codex", "sessions")],
        includeGlobs: ["**/*.jsonl"],
        excludeGlobs: [],
        maxDepth: 8,
        agentHint: "codex",
      },
      claude_projects: {
        name: "claude_projects",
        enabled: false,
        roots: [],
        includeGlobs: ["**/*.jsonl"],
        excludeGlobs: [],
        maxDepth: 8,
        agentHint: "claude",
      },
      claude_history: {
        name: "claude_history",
        enabled: false,
        roots: [],
        includeGlobs: ["history.jsonl"],
        excludeGlobs: [],
        maxDepth: 8,
        agentHint: "claude",
      },
    },
  });

  const index = new TraceIndex(config);
  await index.refresh();
  const summary = index.getSummaries()[0];
  if (!summary) {
    throw new Error("missing trace summary");
  }
  return summary;
}

describe("trace activity status", () => {
  it("marks running when there is an unmatched tool call", async () => {
    const summary = await loadSummaryForCodexLines([
      JSON.stringify({
        timestamp: "2026-02-12T10:00:00.000Z",
        type: "session_meta",
        payload: { id: "running-status" },
      }),
      JSON.stringify({
        timestamp: "2026-02-12T10:00:01.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          id: "fc_1",
          name: "run_command",
          call_id: "call_1",
          arguments: "{\"command\":\"echo hi\"}",
        },
      }),
    ]);

    expect(summary.activityStatus).toBe("running");
    expect(summary.activityReason).toBe("pending_tool_use_fresh");
  });

  it("keeps unmatched tool call running when waiting ttl is still fresh", async () => {
    const summary = await loadSummaryForCodexLines(
      [
        JSON.stringify({
          timestamp: "2026-02-12T10:00:00.000Z",
          type: "session_meta",
          payload: { id: "running-stale-status" },
        }),
        JSON.stringify({
          timestamp: "2026-02-12T10:00:01.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            id: "fc_1",
            name: "run_command",
            call_id: "call_1",
            arguments: "{\"command\":\"echo hi\"}",
          },
        }),
      ],
      {
        mtimeMs: Date.now() - 120_000,
        statusRunningTtlMs: 10_000,
        statusWaitingTtlMs: 300_000,
      },
    );

    expect(summary.activityStatus).toBe("running");
    expect(summary.activityReason).toBe("pending_tool_use_fresh");
  });

  it("downgrades unmatched tool call to idle when waiting ttl expires", async () => {
    const summary = await loadSummaryForCodexLines(
      [
        JSON.stringify({
          timestamp: "2026-02-12T10:00:00.000Z",
          type: "session_meta",
          payload: { id: "running-stale-status" },
        }),
        JSON.stringify({
          timestamp: "2026-02-12T10:00:01.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            id: "fc_1",
            name: "run_command",
            call_id: "call_1",
            arguments: "{\"command\":\"echo hi\"}",
          },
        }),
      ],
      {
        mtimeMs: Date.now() - 120_000,
        statusRunningTtlMs: 10_000,
        statusWaitingTtlMs: 5_000,
      },
    );

    expect(summary.activityStatus).toBe("idle");
    expect(summary.activityReason).toBe("stale_timeout");
  });

  it("marks waiting_input for explicit structured waiting markers", async () => {
    const summary = await loadSummaryForCodexLines([
      JSON.stringify({
        timestamp: "2026-02-12T10:00:00.000Z",
        type: "session_meta",
        payload: { id: "waiting-status" },
      }),
      JSON.stringify({
        timestamp: "2026-02-12T10:00:01.000Z",
        type: "input_required",
        payload: { status: "awaiting_user_input" },
      }),
    ]);

    expect(summary.activityStatus).toBe("waiting_input");
    expect(summary.activityReason).toBe("explicit_wait_marker_fresh");
  });

  it("keeps waiting_input when meta events follow a wait marker", async () => {
    const summary = await loadSummaryForCodexLines([
      JSON.stringify({
        timestamp: "2026-02-12T10:00:00.000Z",
        type: "session_meta",
        payload: { id: "waiting-tail-status" },
      }),
      JSON.stringify({
        timestamp: "2026-02-12T10:00:01.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Would you like me to run the full gate now?" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-02-12T10:00:02.000Z",
        type: "event_msg",
        payload: { type: "meta", status: "posted" },
      }),
    ]);

    expect(summary.activityStatus).toBe("waiting_input");
    expect(summary.activityReason).toBe("explicit_wait_marker_fresh");
  });

  it("clears waiting_input once user responds after wait marker", async () => {
    const summary = await loadSummaryForCodexLines([
      JSON.stringify({
        timestamp: "2026-02-12T10:00:00.000Z",
        type: "session_meta",
        payload: { id: "waiting-resolved-status" },
      }),
      JSON.stringify({
        timestamp: "2026-02-12T10:00:01.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Would you like me to proceed?" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-02-12T10:00:02.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "yes, continue" }],
        },
      }),
    ]);

    expect(summary.activityStatus).toBe("running");
    expect(summary.activityReason).toBe("pending_model_response_fresh");
  });

  it("downgrades waiting_input to idle when waiting ttl expires", async () => {
    const summary = await loadSummaryForCodexLines(
      [
        JSON.stringify({
          timestamp: "2026-02-12T10:00:00.000Z",
          type: "session_meta",
          payload: { id: "waiting-stale-status" },
        }),
        JSON.stringify({
          timestamp: "2026-02-12T10:00:01.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Waiting for user input to continue." }],
          },
        }),
      ],
      {
        mtimeMs: Date.now() - 120_000,
        statusWaitingTtlMs: 5_000,
      },
    );

    expect(summary.activityStatus).toBe("idle");
    expect(summary.activityReason).toBe("stale_timeout");
  });

  it("marks running when there is recent session activity", async () => {
    const summary = await loadSummaryForCodexLines(
      [
        JSON.stringify({
          timestamp: "2026-02-12T10:00:00.000Z",
          type: "session_meta",
          payload: { id: "recent-activity-status" },
        }),
        JSON.stringify({
          timestamp: "2026-02-12T10:00:01.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Working..." }],
          },
        }),
      ],
      {
        mtimeMs: Date.now(),
      },
    );

    expect(summary.activityStatus).toBe("running");
    expect(summary.activityReason).toBe("recent_activity_fresh");
  });

  it("marks idle when there is no pending tool and no waiting marker", async () => {
    const summary = await loadSummaryForCodexLines(
      [
        JSON.stringify({
          timestamp: "2026-02-12T10:00:00.000Z",
          type: "session_meta",
          payload: { id: "idle-status" },
        }),
        JSON.stringify({
          timestamp: "2026-02-12T10:00:01.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "All done." }],
          },
        }),
      ],
      {
        mtimeMs: Date.now() - 1_200_000,
      },
    );

    expect(summary.activityStatus).toBe("idle");
    expect(summary.activityReason).toBe("no_active_signal");
  });

  it("marks non-terminal recent activity idle after the running window expires", async () => {
    const summary = await loadSummaryForCodexLines(
      [
        JSON.stringify({
          timestamp: "2026-02-12T10:00:00.000Z",
          type: "session_meta",
          payload: { id: "cooldown-waiting-status" },
        }),
        JSON.stringify({
          timestamp: "2026-02-12T10:00:01.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Task complete." }],
          },
        }),
      ],
      {
        mtimeMs: Date.now() - 90_000,
        statusRunningTtlMs: 10_000,
        statusWaitingTtlMs: 120_000,
      },
    );

    expect(summary.activityStatus).toBe("idle");
    expect(summary.activityReason).toBe("no_active_signal");
  });

  it("recomputes stale status on refresh even without file changes", async () => {
    const root = await createTempRoot();
    const codexDir = path.join(root, ".codex", "sessions", "2026", "02", "12");
    await mkdir(codexDir, { recursive: true });
    const nowMs = Date.now();
    await writeFile(
      path.join(codexDir, "status-refresh.jsonl"),
      [
        JSON.stringify({
          timestamp: new Date(nowMs - 10).toISOString(),
          type: "session_meta",
          payload: { id: "stale-refresh-status" },
        }),
        JSON.stringify({
          timestamp: new Date(nowMs).toISOString(),
          type: "response_item",
          payload: {
            type: "function_call",
            id: "fc_1",
            name: "run_command",
            call_id: "call_1",
            arguments: "{\"command\":\"echo hi\"}",
          },
        }),
      ].join("\n"),
      "utf8",
    );

    const config = mergeConfig({
      scan: {
        mode: "adaptive",
        intervalSeconds: 2,
        intervalMinMs: 200,
        intervalMaxMs: 3000,
        fullRescanIntervalMs: 900_000,
        batchDebounceMs: 120,
        recentEventWindow: 400,
        includeMetaDefault: true,
        statusRunningTtlMs: 50,
        statusWaitingTtlMs: 50,
      },
      sessionLogDirectories: [],
      sources: {
        codex_home: {
          name: "codex_home",
          enabled: true,
          roots: [path.join(root, ".codex", "sessions")],
          includeGlobs: ["**/*.jsonl"],
          excludeGlobs: [],
          maxDepth: 8,
          agentHint: "codex",
        },
        claude_projects: {
          name: "claude_projects",
          enabled: false,
          roots: [],
          includeGlobs: ["**/*.jsonl"],
          excludeGlobs: [],
          maxDepth: 8,
          agentHint: "claude",
        },
        claude_history: {
          name: "claude_history",
          enabled: false,
          roots: [],
          includeGlobs: ["history.jsonl"],
          excludeGlobs: [],
          maxDepth: 8,
          agentHint: "claude",
        },
      },
    });

    const index = new TraceIndex(config);
    await index.refresh();
    const initial = index.getSummaries()[0];
    expect(initial?.activityStatus).toBe("running");

    await new Promise((resolve) => {
      setTimeout(resolve, 120);
    });
    await index.refresh();

    const stale = index.getSummaries()[0];
    expect(stale?.activityStatus).toBe("idle");
    expect(stale?.activityReason).toBe("stale_timeout");
  });

  it("uses full session lifetime for time-based activity bins", async () => {
    const nowMs = Date.now();
    const staleMs = nowMs - 3 * 60 * 60_000;
    const summary = await loadSummaryForCodexLines(
      [
        JSON.stringify({
          timestamp: new Date(staleMs - 30_000).toISOString(),
          type: "session_meta",
          payload: { id: "activity-bin-stale-window" },
        }),
        JSON.stringify({
          timestamp: new Date(staleMs).toISOString(),
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "old output no longer in active window" }],
          },
        }),
      ],
      { mtimeMs: staleMs },
    );

    expect(summary.activityBinsMode).toBe("time");
    expect(summary.activityBinCount).toBe(12);
    expect(summary.activityWindowMinutes).toBeCloseTo(0.5, 6);
    expect(summary.activityBinMinutes).toBeCloseTo(0.5 / 12, 6);
    expect(summary.activityBins).toHaveLength(12);
    const bins = summary.activityBins ?? [];
    expect(bins[0]).toBeGreaterThan(0);
    expect(bins[bins.length - 1]).toBeGreaterThan(0);
  });

  it("preserves pause and resume periods in lifetime bins", async () => {
    const anchorMs = Date.now() - 2 * 60 * 60_000;
    const summary = await loadSummaryForCodexLines(
      [
        JSON.stringify({
          timestamp: new Date(anchorMs).toISOString(),
          type: "session_meta",
          payload: { id: "activity-bin-test" },
        }),
        JSON.stringify({
          timestamp: new Date(anchorMs + 60_000).toISOString(),
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "start work" }],
          },
        }),
        JSON.stringify({
          timestamp: new Date(anchorMs + 56 * 60_000).toISOString(),
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "resumed work" }],
          },
        }),
        JSON.stringify({
          timestamp: new Date(anchorMs + 57 * 60_000).toISOString(),
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "resumed work done" }],
          },
        }),
      ],
      { mtimeMs: anchorMs + 57 * 60_000 },
    );

    expect(summary.activityBinsMode).toBe("time");
    expect(summary.activityBinCount).toBe(12);
    expect(summary.activityWindowMinutes).toBeCloseTo(57, 6);
    expect(summary.activityBinMinutes).toBeCloseTo(57 / 12, 6);
    expect(summary.activityBins).toHaveLength(12);
    const bins = summary.activityBins ?? [];
    const peak = bins.reduce((max, value) => Math.max(max, value), 0);
    expect(peak).toBeCloseTo(1, 6);
    expect(bins[0]).toBeGreaterThan(0);
    expect(bins.slice(3, 9).every((value) => value === 0)).toBe(true);
    expect(bins.slice(-2).some((value) => value > 0)).toBe(true);
  });

  it("falls back to event-index bins when timestamp span is unavailable", async () => {
    const summary = await loadSummaryForCodexLines([
      JSON.stringify({
        type: "session_meta",
        payload: { id: "activity-bin-empty" },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "no timestamp fields" }],
        },
      }),
    ]);

    expect(summary.activityBinsMode).toBe("event_index");
    expect(summary.activityWindowMinutes).toBeUndefined();
    expect(summary.activityBinMinutes).toBeUndefined();
    expect(summary.activityBinCount).toBe(12);
    expect(summary.activityBins).toHaveLength(12);
    expect(summary.activityBins?.some((value) => value > 0)).toBe(true);
  });

  it("keeps an old session idle and sorted by lastEventTs even when file mtime is bumped to now", async () => {
    const root = await createTempRoot();
    const codexDir = path.join(root, ".codex", "sessions", "2026", "12", "15");
    await mkdir(codexDir, { recursive: true });
    const nowMs = Date.now();
    const oldSessionPath = path.join(codexDir, "old-touched.jsonl");
    const recentSessionPath = path.join(codexDir, "recent-active.jsonl");

    await writeFile(
      oldSessionPath,
      [
        JSON.stringify({
          timestamp: new Date(nowMs - 24 * 60 * 60_000).toISOString(),
          type: "session_meta",
          payload: { id: "old-touched" },
        }),
        JSON.stringify({
          timestamp: new Date(nowMs - 24 * 60 * 60_000 + 5_000).toISOString(),
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Should I proceed?" }],
          },
        }),
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      recentSessionPath,
      [
        JSON.stringify({
          timestamp: new Date(nowMs - 60_000).toISOString(),
          type: "session_meta",
          payload: { id: "recent-active" },
        }),
        JSON.stringify({
          timestamp: new Date(nowMs - 5_000).toISOString(),
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Working on fix." }],
          },
        }),
      ].join("\n"),
      "utf8",
    );

    // Bump old session's mtime newer than the recent session (e.g. idle process metadata flush).
    await utimes(recentSessionPath, new Date(nowMs - 5_000), new Date(nowMs - 5_000));
    await utimes(oldSessionPath, new Date(nowMs), new Date(nowMs));

    const config = mergeConfig({
      sessionLogDirectories: [],
      sources: {
        codex_home: {
          name: "codex_home",
          enabled: true,
          roots: [path.join(root, ".codex", "sessions")],
          includeGlobs: ["**/*.jsonl"],
          excludeGlobs: [],
          maxDepth: 8,
          agentHint: "codex",
        },
        claude_projects: { name: "claude_projects", enabled: false, roots: [], includeGlobs: ["**/*.jsonl"], excludeGlobs: [], maxDepth: 8, agentHint: "claude" },
        claude_history: { name: "claude_history", enabled: false, roots: [], includeGlobs: ["history.jsonl"], excludeGlobs: [], maxDepth: 8, agentHint: "claude" },
      },
    });
    const index = new TraceIndex(config);
    await index.refresh();

    const summaries = index.getSummaries();
    expect(summaries.map((item) => item.sessionId)).toEqual(["recent-active", "old-touched"]);
    expect(summaries[0]?.activityStatus).toBe("running");
    expect(summaries[1]?.activityStatus).toBe("idle");
  });

  it("keeps sessions running past statusRunningTtlMs while awaiting a model response after tool_result or reasoning", async () => {
    const summary = await loadSummaryForCodexLines(
      [
        JSON.stringify({
          timestamp: "2026-02-12T10:00:00.000Z",
          type: "session_meta",
          payload: { id: "pending-model-after-tool" },
        }),
        JSON.stringify({
          timestamp: "2026-02-12T10:00:01.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            id: "fc_1",
            name: "run_command",
            call_id: "call_1",
            arguments: "{\"command\":\"npm test\"}",
          },
        }),
        JSON.stringify({
          timestamp: "2026-02-12T10:00:02.000Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call_1",
            output: "all tests passed",
          },
        }),
      ],
      {
        mtimeMs: Date.now() - 45_000,
        statusRunningTtlMs: 9_000,
        statusWaitingTtlMs: 300_000,
      },
    );

    expect(summary.activityStatus).toBe("running");
    expect(summary.activityReason).toBe("pending_model_response_fresh");
  });

  it("does not keep interrupted user turns running as pending model responses", async () => {
    const summary = await loadSummaryForCodexLines(
      [
        JSON.stringify({
          timestamp: "2026-02-12T10:00:00.000Z",
          type: "session_meta",
          payload: { id: "interrupted-turn" },
        }),
        JSON.stringify({
          timestamp: "2026-02-12T10:00:01.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "[Request interrupted by user for tool use]" }],
          },
        }),
      ],
      {
        mtimeMs: Date.now() - 45_000,
        statusRunningTtlMs: 9_000,
        statusWaitingTtlMs: 300_000,
      },
    );

    expect(summary.activityStatus).toBe("idle");
    expect(summary.activityReason).toBe("no_active_signal");
  });
});
