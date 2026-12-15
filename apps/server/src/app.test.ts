import { mkdtemp, mkdir, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildRagCorpus, mergeConfig, RagStore, saveConfig, TraceIndex } from "@agentlens/core";
import type {
  ActivityHydrationProgress,
  AgentActivityWeek,
  AgentActivityYear,
  DailyWorkSummaryContent,
  IndexStartupStatus,
  RagTraceSummaryContent,
  SessionDetail,
} from "@agentlens/contracts";
import {
  buildLiveBatchEnvelope,
  createServer,
  extractCursorSessionIdsFromOpenPaths,
  extractOpenCodeSessionIdsFromLogContent,
  geminiLogsContainSessionId,
  geminiProjectHashFromTracePath,
  geminiProjectHashesFromCwd,
  geminiProjectKeyFromTracePath,
  geminiProjectSlugsFromCwd,
  inferSessionCwd,
  matchesCurrentUser,
  parseTmuxClients,
  resolveDefaultWebDistPath,
  extractClaudeDebugProcessPid,
  selectAgentProcessPidsBySessionId,
  selectPreferredTmuxClient,
  selectOpenFileProcessPids,
  selectAgentProjectProcessPids,
  selectClaudeProjectProcessPids,
  selectCursorProjectProcessPids,
  selectGeminiProjectProcessPids,
  selectPidGroupByNearestTimestamp,
  runServer,
} from "./app.js";

function buildTraceLog(sessionId: string, sequence: number, withToolEvents: boolean): string {
  const baseMs = Date.UTC(2026, 1, 11, 10, 0, 0) + sequence * 10_000;
  const firstTs = new Date(baseMs).toISOString();
  const secondTs = new Date(baseMs + 1_000).toISOString();
  const thirdTs = new Date(baseMs + 2_000).toISOString();

  const rows: string[] = [
    JSON.stringify({
      timestamp: firstTs,
      type: "session_meta",
      payload: { id: sessionId, cwd: "/tmp/proj", cli_version: "0.1.0" },
    }),
  ];

  if (withToolEvents) {
    rows.push(
      JSON.stringify({
        timestamp: secondTs,
        type: "response_item",
        payload: {
          type: "function_call",
          id: `fc_${sequence}`,
          name: "run_command",
          call_id: `call_${sequence}`,
          arguments: "{\"command\":\"echo hi\"}",
        },
      }),
    );
    rows.push(
      JSON.stringify({
        timestamp: thirdTs,
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: `call_${sequence}`,
          output: "hi",
        },
      }),
    );
  }

  return rows.join("\n");
}

async function buildFixtureWithTraceCount(
  traceCount: number,
): Promise<{ configPath: string; index: TraceIndex; sessionIds: string[] }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-server-"));
  const codexRoot = path.join(root, ".codex", "sessions", "2026", "02", "11");
  await mkdir(codexRoot, { recursive: true });

  const sessionIds: string[] = [];
  for (let traceIndex = 1; traceIndex <= traceCount; traceIndex += 1) {
    const sessionId = `server-session-${traceIndex}`;
    const tracePath = path.join(codexRoot, `rollout-${String(traceIndex).padStart(3, "0")}.jsonl`);
    sessionIds.push(sessionId);
    await writeFile(tracePath, buildTraceLog(sessionId, traceIndex, traceIndex === 1), "utf8");
  }

  const config = mergeConfig({
    scan: {
      mode: "adaptive",
      intervalSeconds: 5,
      intervalMinMs: 200,
      intervalMaxMs: 3000,
      fullRescanIntervalMs: 900_000,
      batchDebounceMs: 120,
      recentEventWindow: 200,
      includeMetaDefault: false,
      statusRunningTtlMs: 30_000,
      statusWaitingTtlMs: 300_000,
    },
    sessionLogDirectories: [],
    rag: {
      dbPath: path.join(root, "rag.db"),
      daemonPidPath: path.join(root, "rag.pid"),
      daemonLogPath: path.join(root, "rag.log"),
      embeddingBackend: "disabled",
    },
    cost: {
      enabled: true,
      currency: "USD",
      unknownModelPolicy: "n_a",
      modelRates: [
        {
          model: "gpt-5.3-codex",
          inputPer1MUsd: 1,
          outputPer1MUsd: 1,
          cachedReadPer1MUsd: 1,
          cachedCreatePer1MUsd: 1,
          reasoningOutputPer1MUsd: 1,
        },
      ],
    },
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

  const configPath = path.join(root, "config.toml");
  await saveConfig(config, configPath);

  const index = new TraceIndex(config);
  await index.refresh();

  return { configPath, index, sessionIds };
}

async function buildFixture(): Promise<{ configPath: string; index: TraceIndex; sessionId: string }> {
  const fixture = await buildFixtureWithTraceCount(1);
  const sessionId = fixture.sessionIds[0];
  if (!sessionId) {
    throw new Error("failed to build fixture session");
  }
  return {
    configPath: fixture.configPath,
    index: fixture.index,
    sessionId,
  };
}

function ragSummaryContent(): RagTraceSummaryContent {
  return {
    title: "Parser regression",
    userGoal: "Find failed test history",
    outcome: "Fixed parser behavior",
    keySteps: ["Indexed trace", "Searched summary"],
    filesOrProjects: ["packages/core"],
    toolsUsed: ["vitest"],
    errorsOrBlockers: ["failed test"],
    decisions: [],
    workflowObservations: [],
    followups: [],
    searchKeywords: ["parser", "failed test"],
  };
}

function dailySummaryContent(): DailyWorkSummaryContent {
  return {
    title: "Daily work",
    windowLabel: "Feb 11 06:00 - Feb 12 06:00",
    overview: "Parser work completed.",
    completedWork: ["Fixed parser behavior"],
    notableSessions: ["server-session-1"],
    filesOrProjects: ["packages/core"],
    toolsOrWorkflows: ["vitest"],
    blockers: [],
    followups: ["Watch CI"],
    searchKeywords: ["parser"],
  };
}

function seedRagSummaryForTrace(
  index: TraceIndex,
  traceId: string,
  options: {
    title?: string;
    status?: "complete" | "stale" | "failed";
    vector?: number[];
    embeddingModel?: string;
    nowMs?: number;
  } = {},
): string {
  const detail = index.getSessionDetail(traceId);
  const content = { ...ragSummaryContent(), title: options.title ?? ragSummaryContent().title };
  const corpus = buildRagCorpus(detail, content);
  const store = new RagStore(index.getConfig());
  if (options.embeddingModel) store.setMeta("embedding_model", options.embeddingModel);
  store.upsertSession({
    summary: detail.summary,
    fingerprint: corpus.fingerprint,
    status: options.status ?? "complete",
    content,
    summaryText: corpus.summaryText,
    summaryModel: "fake",
    summaryGeneratedAtMs: 1,
    nowMs: options.nowMs ?? 2,
  });
  store.replaceDocuments(detail.summary.id, corpus.documents, 3);
  if (options.vector) {
    store.upsertEmbedding(`${detail.summary.id}:summary:0`, options.embeddingModel ?? "test-model", new Float32Array(options.vector), 4);
  }
  store.close();
  return detail.summary.id;
}

function seedRagSummary(index: TraceIndex): string {
  return seedRagSummaryForTrace(index, index.getSummaries()[0]?.id ?? "");
}

function seedDailySummary(index: TraceIndex, scheduledAtMs = 100): string {
  const store = new RagStore(index.getConfig());
  const id = `daily-${scheduledAtMs}`;
  store.upsertDailyReport({
    id,
    windowStartMs: scheduledAtMs - 86_400_000,
    windowEndMs: scheduledAtMs,
    scheduledAtMs,
    status: "complete",
    content: dailySummaryContent(),
    summaryText: "daily summary",
    model: "fake",
    internalSummarySessionIds: ["daily-internal"],
    nowMs: scheduledAtMs + 1,
  });
  store.close();
  return id;
}

async function buildFixtureWithCustomTrace(
  traceLog: string,
  sessionId: string,
): Promise<{ configPath: string; index: TraceIndex; sessionId: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-server-custom-"));
  const codexRoot = path.join(root, ".codex", "sessions", "2026", "02", "11");
  await mkdir(codexRoot, { recursive: true });
  await writeFile(path.join(codexRoot, "custom-trace.jsonl"), traceLog, "utf8");

  const config = mergeConfig({
    scan: {
      mode: "adaptive",
      intervalSeconds: 5,
      intervalMinMs: 200,
      intervalMaxMs: 3000,
      fullRescanIntervalMs: 900_000,
      batchDebounceMs: 120,
      recentEventWindow: 200,
      includeMetaDefault: false,
      statusRunningTtlMs: 30_000,
      statusWaitingTtlMs: 300_000,
    },
    sessionLogDirectories: [],
    cost: {
      enabled: true,
      currency: "USD",
      unknownModelPolicy: "n_a",
      modelRates: [
        {
          model: "gpt-5.3-codex",
          inputPer1MUsd: 1,
          outputPer1MUsd: 1,
          cachedReadPer1MUsd: 1,
          cachedCreatePer1MUsd: 1,
          reasoningOutputPer1MUsd: 1,
        },
      ],
    },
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
  const configPath = path.join(root, "config.toml");
  await saveConfig(config, configPath);

  const index = new TraceIndex(config);
  await index.refresh();
  return { configPath, index, sessionId };
}

async function buildAnalysisApiFixture(): Promise<{ configPath: string; index: TraceIndex }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-server-analysis-"));
  const skillRoot = path.join(root, "skills");
  await mkdir(path.join(skillRoot, "clean-code"), { recursive: true });
  await writeFile(path.join(skillRoot, "clean-code", "SKILL.md"), "---\nname: clean-code\n---\n", "utf8");

  const codexRoot = path.join(root, ".codex", "sessions", "2026", "05", "20");
  const claudeRoot = path.join(root, ".claude", "projects", "proj");
  await mkdir(codexRoot, { recursive: true });
  await mkdir(claudeRoot, { recursive: true });
  const recentTs = new Date(Date.now() - 60_000).toISOString();
  const oldTs = new Date(Date.now() - 10 * 86_400_000).toISOString();

  await writeFile(
    path.join(codexRoot, "recent.jsonl"),
    [
      JSON.stringify({
        timestamp: recentTs,
        type: "session_meta",
        payload: { id: "analysis-codex", cwd: "/tmp/proj", cli_version: "0.1.0" },
      }),
      JSON.stringify({
        timestamp: recentTs,
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: `Use $clean-code and ${path.join(skillRoot, "clean-code", "SKILL.md")}` }],
        },
      }),
      JSON.stringify({
        timestamp: recentTs,
        type: "response_item",
        payload: {
          type: "function_call",
          id: "spawn-1",
          name: "spawn_agent",
          call_id: "call-spawn-1",
          arguments: JSON.stringify({ agent_type: "worker" }),
        },
      }),
    ].join("\n"),
    "utf8",
  );

  await writeFile(
    path.join(claudeRoot, "old.jsonl"),
    [
      JSON.stringify({
        timestamp: oldTs,
        type: "assistant",
        sessionId: "analysis-claude-old",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "task-1", name: "Task", input: { subagent_type: "explorer" } }],
        },
      }),
    ].join("\n"),
    "utf8",
  );

  const config = mergeConfig({
    sessionLogDirectories: [],
    analysis: {
      skillRoots: [skillRoot],
      topSessionLimit: 10,
    },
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
        enabled: true,
        roots: [path.join(root, ".claude", "projects")],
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

  const configPath = path.join(root, "config.toml");
  await saveConfig(config, configPath);
  const index = new TraceIndex(config);
  await index.refresh();
  return { configPath, index };
}

describe("server api", () => {
  it("coalesces bursty live deltas into one ordered batch envelope", async () => {
    const original = buildTraceLog("server-session-burst", 1, true);
    const updated = buildTraceLog("server-session-burst", 4, true);
    const fixture = await buildFixtureWithCustomTrace(original, "server-session-burst");
    const [initialSummary] = fixture.index.getSummaries();
    if (!initialSummary) throw new Error("missing initial summary");

    await writeFile(path.join(path.dirname(initialSummary.path), path.basename(initialSummary.path)), `${original}\n${updated}`, "utf8");
    await fixture.index.refresh();
    const [updatedSummary] = fixture.index.getSummaries();
    if (!updatedSummary) throw new Error("missing updated summary");

    const batch = buildLiveBatchEnvelope([
      {
        id: "1",
        type: "trace_updated",
        version: 1,
        payload: { summary: { ...initialSummary, eventCount: 3, mtimeMs: initialSummary.mtimeMs + 1 } },
      },
      {
        id: "2",
        type: "trace_updated",
        version: 2,
        payload: { summary: updatedSummary },
      },
      {
        id: "3",
        type: "events_appended",
        version: 3,
        payload: {
          id: updatedSummary.id,
          appended: 1,
          latestEvents: fixture.index.getTracePage(updatedSummary.id, { limit: 1 }).events,
        },
      },
      {
        id: "4",
        type: "events_appended",
        version: 4,
        payload: {
          id: updatedSummary.id,
          appended: 2,
          latestEvents: fixture.index.getTracePage(updatedSummary.id, { limit: 2 }).events,
        },
      },
      {
        id: "5",
        type: "overview_updated",
        version: 5,
        payload: { overview: fixture.index.getOverview(), startup: fixture.index.getStartupStatus() },
      },
      {
        id: "6",
        type: "trace_removed",
        version: 6,
        payload: { id: updatedSummary.id },
      },
      {
        id: "7",
        type: "trace_updated",
        version: 7,
        payload: { summary: { ...updatedSummary, mtimeMs: updatedSummary.mtimeMs + 5 } },
      },
    ]);

    expect(batch.type).toBe("batch");
    expect(batch.payload.events.map((event) => event.type)).toEqual(["trace_updated", "events_appended", "overview_updated"]);

    const finalTraceUpdate = batch.payload.events[0];
    expect(finalTraceUpdate?.type).toBe("trace_updated");
    if (finalTraceUpdate?.type !== "trace_updated") {
      throw new Error("expected trace_updated envelope");
    }
    expect(finalTraceUpdate.payload.summary).toMatchObject({
      id: updatedSummary.id,
      eventCount: updatedSummary.eventCount,
      mtimeMs: updatedSummary.mtimeMs + 5,
    });

    const appended = batch.payload.events[1];
    expect(appended?.type).toBe("events_appended");
    if (appended?.type !== "events_appended") {
      throw new Error("expected events_appended envelope");
    }
    expect(appended.payload).toMatchObject({
      id: updatedSummary.id,
      appended: 3,
    });
    expect(appended.payload.latestEvents).toHaveLength(2);

    expect(batch.payload.events[2]?.type).toBe("overview_updated");

  });

  it("infers session cwd from both session_meta and session events", async () => {
    const codexDetail = {
      events: [{ rawType: "session_meta", raw: { payload: { cwd: " /tmp/codex " } } }],
    } as unknown as Parameters<typeof inferSessionCwd>[0];
    const piDetail = {
      events: [{ rawType: "session", raw: { cwd: " /tmp/pi " } }],
    } as unknown as Parameters<typeof inferSessionCwd>[0];

    expect(inferSessionCwd(codexDetail)).toBe("/tmp/codex");
    expect(inferSessionCwd(piDetail)).toBe("/tmp/pi");
  });

  it("matches process owner by username and numeric uid", async () => {
    expect(matchesCurrentUser("rob", { username: "rob", uid: "501" })).toBe(true);
    expect(matchesCurrentUser("501", { username: "rob", uid: "501" })).toBe(true);
    expect(matchesCurrentUser("other", { username: "rob", uid: "501" })).toBe(false);
  });

  it("selects tty pid group nearest to a target timestamp", async () => {
    const selected = selectPidGroupByNearestTimestamp(
      [
        { pid: 22125, tty: "/dev/ttys062", startedAtMs: Date.UTC(2026, 1, 20, 14, 33, 13) },
        { pid: 22268, tty: "/dev/ttys062", startedAtMs: Date.UTC(2026, 1, 20, 14, 33, 24) },
        { pid: 12511, tty: "/dev/ttys043", startedAtMs: Date.UTC(2026, 1, 20, 15, 29, 19) },
        { pid: 12653, tty: "/dev/ttys043", startedAtMs: Date.UTC(2026, 1, 20, 15, 29, 23) },
      ],
      Date.UTC(2026, 1, 20, 14, 30, 7),
    );
    expect(selected).toEqual([22125, 22268]);
  });

  it("returns empty nearest-timestamp selection on tie distances", async () => {
    const selected = selectPidGroupByNearestTimestamp(
      [
        { pid: 1, tty: "/dev/ttys001", startedAtMs: Date.UTC(2026, 1, 20, 14, 30, 0) },
        { pid: 2, tty: "/dev/ttys002", startedAtMs: Date.UTC(2026, 1, 20, 14, 34, 0) },
      ],
      Date.UTC(2026, 1, 20, 14, 32, 0),
    );
    expect(selected).toEqual([]);
  });

  it("extracts cursor session ids from open cursor chat sqlite paths", async () => {
    const sessionIds = extractCursorSessionIdsFromOpenPaths([
      "/Users/rob/.cursor/chats/6495969ecf39864527998827d28315cf/61ebb431-fb1e-4f54-95ae-37fd618dcd7b/store.db",
      "/Users/rob/.cursor/chats/6495969ecf39864527998827d28315cf/61ebb431-fb1e-4f54-95ae-37fd618dcd7b/store.db-wal",
      "/Users/rob/.cursor/chats/6495969ecf39864527998827d28315cf/00000000-0000-0000-0000-000000000000/store.db-shm",
      "/Users/rob/.cursor/ai-tracking/ai-code-tracking.db",
    ]);

    expect(sessionIds).toEqual([
      "61ebb431-fb1e-4f54-95ae-37fd618dcd7b",
      "00000000-0000-0000-0000-000000000000",
    ]);
  });

  it("extracts opencode session ids from runtime logs", async () => {
    const sessionIds = extractOpenCodeSessionIdsFromLogContent(
      [
        "INFO service=llm sessionID=ses_384b9485fffe16L9n0yOcy6UP2 stream",
        "INFO service=session.prompt sessionID=ses_384b9485fffe16L9n0yOcy6UP2 loop",
        "INFO service=session.prompt sessionID=ses_38dea287bffeJsge8iSz4N9Lal loop",
      ].join("\n"),
    );

    expect(sessionIds).toEqual([
      "ses_384b9485fffe16L9n0yOcy6UP2",
      "ses_38dea287bffeJsge8iSz4N9Lal",
    ]);
  });

  it("checks gemini logs for session ids across json and fallback text modes", async () => {
    expect(
      geminiLogsContainSessionId(
        JSON.stringify([
          { sessionId: "54bc8ff5-57e7-4741-8bbc-18125dc656d0", messageId: 0, type: "user" },
          { sessionId: "another-session", messageId: 1, type: "user" },
        ]),
        "54bc8ff5-57e7-4741-8bbc-18125dc656d0",
      ),
    ).toBe(true);
    expect(
      geminiLogsContainSessionId(
        "line with sessionId 54bc8ff5-57e7-4741-8bbc-18125dc656d0 in malformed payload",
        "54bc8ff5-57e7-4741-8bbc-18125dc656d0",
      ),
    ).toBe(true);
    expect(
      geminiLogsContainSessionId(
        JSON.stringify([{ sessionId: "different-session", messageId: 0, type: "user" }]),
        "54bc8ff5-57e7-4741-8bbc-18125dc656d0",
      ),
    ).toBe(false);
  });

  it("parses tmux clients and prioritizes focused clients", async () => {
    const clients = parseTmuxClients(
      [
        "/dev/ttys010\t1739544000\tmonitor\tattached,focused,UTF-8",
        "/dev/ttys011\t1739545000\tagent\tattached,UTF-8",
        "/dev/ttys012\t1739544900\tagent\tattached,UTF-8",
      ].join("\n"),
    );
    expect(clients).toEqual([
      {
        tty: "/dev/ttys010",
        activityEpoch: 1739544000,
        sessionName: "monitor",
        flags: ["attached", "focused", "UTF-8"],
        isFocused: true,
      },
      {
        tty: "/dev/ttys011",
        activityEpoch: 1739545000,
        sessionName: "agent",
        flags: ["attached", "UTF-8"],
        isFocused: false,
      },
      {
        tty: "/dev/ttys012",
        activityEpoch: 1739544900,
        sessionName: "agent",
        flags: ["attached", "UTF-8"],
        isFocused: false,
      },
    ]);
    expect(selectPreferredTmuxClient(clients, "agent")).toEqual({
      tty: "/dev/ttys010",
      activityEpoch: 1739544000,
      sessionName: "monitor",
      flags: ["attached", "focused", "UTF-8"],
      isFocused: true,
    });
    expect(selectPreferredTmuxClient(clients, "monitor")).toEqual({
      tty: "/dev/ttys010",
      activityEpoch: 1739544000,
      sessionName: "monitor",
      flags: ["attached", "focused", "UTF-8"],
      isFocused: true,
    });
  });

  it("prefers a non-target focused client over a focused target-session client", async () => {
    const clients = parseTmuxClients(
      [
        "/dev/ttys010\t1739544000\tagent\tattached,focused,UTF-8",
        "/dev/ttys011\t1739543000\tmonitor\tattached,focused,UTF-8",
        "/dev/ttys012\t1739545000\tagent\tattached,UTF-8",
      ].join("\n"),
    );
    expect(selectPreferredTmuxClient(clients, "agent")).toEqual({
      tty: "/dev/ttys011",
      activityEpoch: 1739543000,
      sessionName: "monitor",
      flags: ["attached", "focused", "UTF-8"],
      isFocused: true,
    });
  });

  it("returns null when no tmux clients are available", async () => {
    expect(parseTmuxClients("")).toEqual([]);
    expect(selectPreferredTmuxClient([], "main")).toBeNull();
  });

  it("falls back to the most recently active client when no focused client exists", async () => {
    const clients = parseTmuxClients(
      ["/dev/ttys010\t1739544000\tagent\tattached,UTF-8", "/dev/ttys011\t1739545000\tagent\tattached,UTF-8"].join(
        "\n",
      ),
    );
    expect(selectPreferredTmuxClient(clients, "agent")).toEqual({
      tty: "/dev/ttys011",
      activityEpoch: 1739545000,
      sessionName: "agent",
      flags: ["attached", "UTF-8"],
      isFocused: false,
    });
  });

  it("extracts the most recent claude process pid from debug log lines", async () => {
    const pid = extractClaudeDebugProcessPid(
      [
        "2026-02-20T13:18:11.060Z [DEBUG] Writing to temp file: /Users/rob/.claude.json.tmp.2440.1771593491060",
        "2026-02-20T13:18:25.075Z [DEBUG] Writing to temp file: /Users/rob/.claude.json.tmp.2493.1771593505075",
      ].join("\n"),
    );
    expect(pid).toBe(2493);
  });

  it("falls back to acquired pid lock when no temp-write pid lines exist", async () => {
    const pid = extractClaudeDebugProcessPid(
      [
        "2026-02-20T13:18:11.060Z [DEBUG] Acquired PID lock for 2.1.49 (PID 2440)",
        "2026-02-20T13:18:25.075Z [DEBUG] Acquired PID lock for 2.1.49 (PID 2493)",
      ].join("\n"),
    );
    expect(pid).toBe(2493);
  });

  it("matches open-file candidates by full process args when lsof command is generic", async () => {
    const selected = selectOpenFileProcessPids({
      summary: {
        agent: "claude",
        sessionId: "2356bd53-2142-4bad-a14f-a04e50069f51",
      },
      openFileProcesses: [
        {
          pid: 9101,
          command: "node",
          user: "rob",
        },
      ],
      argsByPid: new Map<number, string>([
        [9101, "node /usr/local/bin/claude --dangerously-skip-permissions"],
      ]),
      identity: { username: "rob", uid: "501" },
      requesterPid: 1000,
    });

    expect(selected).toEqual([9101]);
  });

  it("prefers open-file candidate whose args include selected session id", async () => {
    const sessionId = "2356bd53-2142-4bad-a14f-a04e50069f51";
    const selected = selectOpenFileProcessPids({
      summary: {
        agent: "claude",
        sessionId,
      },
      openFileProcesses: [
        {
          pid: 9102,
          command: "node",
          user: "rob",
        },
        {
          pid: 9103,
          command: "node",
          user: "rob",
        },
      ],
      argsByPid: new Map<number, string>([
        [9102, "node /usr/local/bin/claude --dangerously-skip-permissions"],
        [9103, `node /usr/local/bin/claude --resume ${sessionId}`],
      ]),
      identity: { username: "rob", uid: "501" },
      requesterPid: 1000,
    });

    expect(selected).toEqual([9103]);
  });

  it("falls back to a single same-user open-file process when args are unavailable", async () => {
    const selected = selectOpenFileProcessPids({
      summary: {
        agent: "claude",
        sessionId: "2356bd53-2142-4bad-a14f-a04e50069f51",
      },
      openFileProcesses: [
        {
          pid: 9104,
          command: "node",
          user: "rob",
        },
      ],
      argsByPid: new Map<number, string>(),
      identity: { username: "rob", uid: "501" },
      requesterPid: 1000,
    });

    expect(selected).toEqual([9104]);
  });

  it("selects claude fallback process by matching project cwd", async () => {
    const selected = selectClaudeProjectProcessPids(
      {
        path: "/Users/rob/.claude/projects/-Users-rob-Dropbox-2026-sakana-agentlens/2356bd53-2142-4bad-a14f-a04e50069f51.jsonl",
        sessionId: "2356bd53-2142-4bad-a14f-a04e50069f51",
      },
      [
        {
          pid: 81230,
          user: "rob",
          args: "claude --dangerously-skip-permissions",
          cwd: "/Users/rob/Dropbox/2026_sakana/agentlens",
        },
        {
          pid: 27376,
          user: "rob",
          args: "/Applications/Claude.app/Contents/MacOS/Claude",
          cwd: "/Applications/Claude.app",
        },
      ],
      { username: "rob", uid: "501" },
      1000,
    );

    expect(selected).toEqual([81230]);
  });

  it("prefers claude fallback process whose args include the selected session id", async () => {
    const sessionId = "2356bd53-2142-4bad-a14f-a04e50069f51";
    const selected = selectClaudeProjectProcessPids(
      {
        path: `/Users/rob/.claude/projects/-Users-rob-Dropbox-2026-sakana-agentlens/${sessionId}.jsonl`,
        sessionId,
      },
      [
        {
          pid: 7001,
          user: "rob",
          args: "claude --resume 2356bd53-2142-4bad-a14f-a04e50069f51",
          cwd: "/Users/rob/Dropbox/2026_sakana/agentlens",
        },
        {
          pid: 7002,
          user: "rob",
          args: "claude --dangerously-skip-permissions",
          cwd: "/Users/rob/Dropbox/2026_sakana/agentlens",
        },
      ],
      { username: "rob", uid: "501" },
      1000,
    );

    expect(selected).toEqual([7001]);
  });

  it("returns no claude fallback process when project match is ambiguous and args lack session id", async () => {
    const sessionId = "2356bd53-2142-4bad-a14f-a04e50069f51";
    const selected = selectClaudeProjectProcessPids(
      {
        path: `/Users/rob/.claude/projects/-Users-rob-Dropbox-2026-sakana-agentlens/${sessionId}.jsonl`,
        sessionId,
      },
      [
        {
          pid: 7011,
          user: "rob",
          args: "claude --dangerously-skip-permissions",
          cwd: "/Users/rob/Dropbox/2026_sakana/agentlens",
        },
        {
          pid: 7012,
          user: "rob",
          args: "claude --dangerously-skip-permissions",
          cwd: "/Users/rob/Dropbox/2026_sakana/agentlens",
        },
      ],
      { username: "rob", uid: "501" },
      1000,
    );

    expect(selected).toEqual([]);
  });

  it("selects codex fallback process by matching project cwd", async () => {
    const selected = selectAgentProjectProcessPids(
      "/Users/rob/Dropbox/2026_sakana/agentlens",
      "codex-session-123",
      "codex",
      [
        {
          pid: 6101,
          user: "rob",
          args: "node /Users/rob/.local/bin/codex --dangerously-bypass-approvals-and-sandbox",
          cwd: "/Users/rob/Dropbox/2026_sakana/agentlens",
        },
        {
          pid: 6102,
          user: "rob",
          args: "node /Users/rob/.local/bin/codex --dangerously-bypass-approvals-and-sandbox",
          cwd: "/Users/rob/Dropbox/other-project",
        },
      ],
      { username: "rob", uid: "501" },
      1000,
    );

    expect(selected).toEqual([6101]);
  });

  it("prefers agent fallback process whose args include selected session id", async () => {
    const sessionId = "codex-session-123";
    const selected = selectAgentProjectProcessPids(
      "/Users/rob/Dropbox/2026_sakana/agentlens",
      sessionId,
      "codex",
      [
        {
          pid: 6201,
          user: "rob",
          args: "node /Users/rob/.local/bin/codex --resume codex-session-123",
          cwd: "/Users/rob/Dropbox/2026_sakana/agentlens",
        },
        {
          pid: 6202,
          user: "rob",
          args: "node /Users/rob/.local/bin/codex --dangerously-bypass-approvals-and-sandbox",
          cwd: "/Users/rob/Dropbox/2026_sakana/agentlens",
        },
      ],
      { username: "rob", uid: "501" },
      1000,
    );

    expect(selected).toEqual([6201]);
  });

  it("returns no agent fallback process when project match is ambiguous and args lack session id", async () => {
    const sessionId = "codex-session-123";
    const selected = selectAgentProjectProcessPids(
      "/Users/rob/Dropbox/2026_sakana/agentlens",
      sessionId,
      "codex",
      [
        {
          pid: 6221,
          user: "rob",
          args: "node /Users/rob/.local/bin/codex --dangerously-bypass-approvals-and-sandbox",
          cwd: "/Users/rob/Dropbox/2026_sakana/agentlens",
        },
        {
          pid: 6222,
          user: "rob",
          args: "node /Users/rob/.local/bin/codex --dangerously-bypass-approvals-and-sandbox",
          cwd: "/Users/rob/Dropbox/2026_sakana/agentlens",
        },
      ],
      { username: "rob", uid: "501" },
      1000,
    );

    expect(selected).toEqual([]);
  });

  it("selects gemini fallback process by matching project cwd", async () => {
    const selected = selectAgentProjectProcessPids(
      "/Users/rob/Dropbox/2026_sakana/agentlens",
      "50641617-dd96-45e6-9649-0b711b8073ae",
      "gemini",
      [
        {
          pid: 6211,
          user: "rob",
          args: "node /Users/rob/.local/bin/gemini --resume 50641617-dd96-45e6-9649-0b711b8073ae",
          cwd: "/Users/rob/Dropbox/2026_sakana/agentlens",
        },
        {
          pid: 6212,
          user: "rob",
          args: "node /Users/rob/.local/bin/gemini",
          cwd: "/Users/rob/Dropbox/another-project",
        },
      ],
      { username: "rob", uid: "501" },
      1000,
    );

    expect(selected).toEqual([6211]);
  });

  it("ignores opencode serve daemons when selecting fallback agent process", async () => {
    const sessionId = "ses_opencode_123";
    const selected = selectAgentProjectProcessPids(
      "/Users/rob/Dropbox/2026_sakana/agentlens",
      sessionId,
      "opencode",
      [
        {
          pid: 6301,
          user: "rob",
          args: "/usr/local/bin/opencode serve --port 49957",
          cwd: "/Users/rob/Dropbox/2026_sakana/agentlens",
        },
        {
          pid: 6302,
          user: "rob",
          args: "/usr/local/bin/opencode --resume ses_opencode_123",
          cwd: "/Users/rob/Dropbox/2026_sakana/agentlens",
        },
      ],
      { username: "rob", uid: "501" },
      1000,
    );

    expect(selected).toEqual([6302]);
  });

  it("falls back to gemini session-id matching when cwd is unavailable", async () => {
    const sessionId = "50641617-dd96-45e6-9649-0b711b8073ae";
    const selected = selectAgentProcessPidsBySessionId(
      sessionId,
      "gemini",
      [
        {
          pid: 6321,
          user: "rob",
          args: "node /Users/rob/.local/bin/gemini",
        },
        {
          pid: 6322,
          user: "rob",
          args: "node /Users/rob/.local/bin/gemini --resume 50641617-dd96-45e6-9649-0b711b8073ae",
        },
      ],
      { username: "rob", uid: "501" },
      1000,
    );

    expect(selected).toEqual([6322]);
  });

  it("falls back to pi session-id matching with strict pi command detection", async () => {
    const sessionId = "21e08b85-59b6-4acb-9811-a9dead258501";
    const selected = selectAgentProcessPidsBySessionId(
      sessionId,
      "pi",
      [
        {
          pid: 68074,
          user: "rob",
          args: "pi --resume 21e08b85-59b6-4acb-9811-a9dead258501",
        },
        {
          pid: 68075,
          user: "rob",
          args: "bash /tmp/run.sh --agent pi --resume 21e08b85-59b6-4acb-9811-a9dead258501",
        },
      ],
      { username: "rob", uid: "501" },
      1000,
    );

    expect(selected).toEqual([68074]);
  });

  it("matches pi open-file candidates only when process args resolve to pi command", async () => {
    const sessionId = "21e08b85-59b6-4acb-9811-a9dead258501";
    const selected = selectOpenFileProcessPids({
      summary: {
        agent: "pi",
        sessionId,
      },
      openFileProcesses: [
        {
          pid: 7001,
          command: "bash",
          user: "rob",
        },
        {
          pid: 7002,
          command: "npx",
          user: "rob",
        },
      ],
      argsByPid: new Map<number, string>([
        [7001, "bash /tmp/run.sh --agent pi --resume 21e08b85-59b6-4acb-9811-a9dead258501"],
        [7002, "npx --yes @mariozechner/pi-coding-agent --resume 21e08b85-59b6-4acb-9811-a9dead258501"],
      ]),
      identity: { username: "rob", uid: "501" },
      requesterPid: 1000,
    });

    expect(selected).toEqual([7002]);
  });

  it("matches sakana open-file candidates only when process args resolve to sakana command", async () => {
    const sessionId = "1797326612537-ca301fd0";
    const selected = selectOpenFileProcessPids({
      summary: {
        agent: "sakana",
        sessionId,
      },
      openFileProcesses: [
        { pid: 7101, command: "tail", user: "rob" },
        { pid: 7102, command: "sakana", user: "rob" },
        { pid: 7103, command: "cat", user: "rob" },
        { pid: 7104, command: "Sakana Code", user: "rob" },
      ],
      argsByPid: new Map<number, string>([
        [7101, "tail -f /repo/.sakana/sessions/1797326612537-ca301fd0.jsonl"],
        [7102, "/home/rob/.local/bin/sakana --resume 1797326612537-ca301fd0"],
        [7103, "cat /Applications/Sakana Code.app/Contents/Resources/notes.txt"],
        [7104, "/Applications/Sakana Code.app/Contents/MacOS/Sakana Code"],
      ]),
      identity: { username: "rob", uid: "501" },
      requesterPid: 1000,
    });

    expect(selected).toEqual([7102]);

    const appOnly = selectOpenFileProcessPids({
      summary: { agent: "sakana", sessionId },
      openFileProcesses: [
        { pid: 7103, command: "cat", user: "rob" },
        { pid: 7104, command: "Sakana Code", user: "rob" },
      ],
      argsByPid: new Map<number, string>([
        [7103, "cat /Applications/Sakana Code.app/Contents/Resources/notes.txt"],
        [7104, "/Applications/Sakana Code.app/Contents/MacOS/Sakana Code"],
      ]),
      identity: { username: "rob", uid: "501" },
      requesterPid: 1000,
    });
    expect(appOnly).toEqual([7104]);
  });

  it("infers project cwd for sakana sessions from trusted token_usage metadata or transcript path", () => {
    expect(
      inferSessionCwd({
        summary: {
          agent: "sakana",
          path: "/Users/rob/repo/.sakana/sessions/1797326612537-ca301fd0.jsonl",
        } as SessionDetail["summary"],
        events: [],
      }),
    ).toBe(path.resolve("/Users/rob/repo"));

    // Direct ~/.sakana/sessions transcript uses trusted token_usage _sakanaProject, ignoring non-token_usage rows.
    expect(
      inferSessionCwd({
        summary: {
          agent: "sakana",
          path: "/Users/rob/.sakana/sessions/1797326612537-ca301fd0.jsonl",
        } as SessionDetail["summary"],
        events: [
          {
            rawType: "message",
            raw: { _sakanaProject: "/spoofed/other-repo" },
          } as unknown as SessionDetail["events"][number],
          {
            rawType: "token_usage",
            raw: { _sakanaProject: "/Users/rob/real-repo" },
          } as unknown as SessionDetail["events"][number],
        ],
      }),
    ).toBe("/Users/rob/real-repo");
  });

  it("selects cursor fallback process by matching cursor transcript project key", async () => {
    const sessionId = "81907d70-7e5c-45d8-bbbb-22f66e9878f0";
    const selected = selectCursorProjectProcessPids(
      {
        path: `/Users/rob/.cursor/projects/Users-rob-Dropbox-Mac-2-Desktop/agent-transcripts/${sessionId}.txt`,
        sessionId,
      },
      [
        {
          pid: 53121,
          user: "rob",
          args: "/Users/rob/.local/bin/agent --use-system-ca /Users/rob/.local/share/cursor-agent/versions/2026.01.28-fd13201/index.js",
          cwd: "/Users/rob/Dropbox/Mac (2)/Desktop",
        },
        {
          pid: 65932,
          user: "rob",
          args: "/Applications/Cursor.app/Contents/MacOS/Cursor",
          cwd: "/Applications/Cursor.app",
        },
      ],
      { username: "rob", uid: "501" },
      1000,
    );

    expect(selected).toEqual([53121]);
  });

  it("prefers cursor fallback process whose args include selected session id", async () => {
    const sessionId = "81907d70-7e5c-45d8-bbbb-22f66e9878f0";
    const selected = selectCursorProjectProcessPids(
      {
        path: `/Users/rob/.cursor/projects/Users-rob-Dropbox-Mac-2-Desktop/agent-transcripts/${sessionId}.txt`,
        sessionId,
      },
      [
        {
          pid: 53121,
          user: "rob",
          args: "/Users/rob/.local/bin/agent --use-system-ca /Users/rob/.local/share/cursor-agent/versions/2026.01.28-fd13201/index.js",
          cwd: "/Users/rob/Dropbox/Mac (2)/Desktop",
        },
        {
          pid: 53122,
          user: "rob",
          args: "/Users/rob/.local/bin/agent --session-id 81907d70-7e5c-45d8-bbbb-22f66e9878f0 --use-system-ca /Users/rob/.local/share/cursor-agent/versions/2026.01.28-fd13201/index.js",
          cwd: "/Users/rob/Dropbox/Mac (2)/Desktop",
        },
      ],
      { username: "rob", uid: "501" },
      1000,
    );

    expect(selected).toEqual([53122]);
  });

  it("returns no cursor fallback process when project match is ambiguous and args lack session id", async () => {
    const sessionId = "81907d70-7e5c-45d8-bbbb-22f66e9878f0";
    const selected = selectCursorProjectProcessPids(
      {
        path: `/Users/rob/.cursor/projects/Users-rob-Dropbox-Mac-2-Desktop/agent-transcripts/${sessionId}.txt`,
        sessionId,
      },
      [
        {
          pid: 53131,
          user: "rob",
          args: "/Users/rob/.local/bin/agent --use-system-ca /Users/rob/.local/share/cursor-agent/versions/2026.01.28-fd13201/index.js",
          cwd: "/Users/rob/Dropbox/Mac (2)/Desktop",
        },
        {
          pid: 53132,
          user: "rob",
          args: "/Users/rob/.local/bin/agent --use-system-ca /Users/rob/.local/share/cursor-agent/versions/2026.01.28-fd13201/index.js",
          cwd: "/Users/rob/Dropbox/Mac (2)/Desktop",
        },
      ],
      { username: "rob", uid: "501" },
      1000,
    );

    expect(selected).toEqual([]);
  });

  it("derives gemini project hash from trace path and cwd", async () => {
    const projectCwd = "/Users/rob/Dropbox/Mac (2)/Desktop";
    const projectHash = "31961e5d2f9bdd62bbd56b581966e1a817d9d362afc8a1be751cf476cfdb454d";
    expect(
      geminiProjectHashFromTracePath(
        `/Users/rob/.gemini/tmp/${projectHash}/chats/session-2026-02-17T01-07-50641617.json`,
      ),
    ).toBe(projectHash);
    expect(geminiProjectHashesFromCwd(projectCwd)).toContain(projectHash);
  });

  it("derives gemini project key and cwd slug for non-hash tmp directories", async () => {
    const projectCwd = "/Users/rob/Dropbox/2026_sakana/robs_homepage";
    expect(
      geminiProjectKeyFromTracePath(
        "/Users/rob/.gemini/tmp/robs-homepage/chats/session-2026-02-20T14-29-cb0f65b5.json",
      ),
    ).toBe("robs-homepage");
    expect(geminiProjectSlugsFromCwd(projectCwd)).toContain("robs-homepage");
  });

  it("selects gemini fallback process by matching gemini project slug cwd", async () => {
    const sessionId = "cb0f65b5-35fe-4588-9b44-47b7316204fa";
    const selected = selectGeminiProjectProcessPids(
      {
        path: "/Users/rob/.gemini/tmp/robs-homepage/chats/session-2026-02-20T14-29-cb0f65b5.json",
        sessionId,
      },
      [
        {
          pid: 22125,
          user: "rob",
          args: "node /Users/rob/.local/bin/gemini",
          cwd: "/Users/rob/Dropbox/2026_sakana/robs_homepage",
        },
        {
          pid: 22126,
          user: "rob",
          args: "node /Users/rob/.local/bin/gemini",
          cwd: "/Users/rob/Dropbox/2026_sakana/agentlens",
        },
      ],
      { username: "rob", uid: "501" },
      1000,
    );

    expect(selected).toEqual([22125]);
  });

  it("selects gemini fallback process by matching gemini project hash", async () => {
    const sessionId = "50641617-dd96-45e6-9649-0b711b8073ae";
    const selected = selectGeminiProjectProcessPids(
      {
        path: `/Users/rob/.gemini/tmp/31961e5d2f9bdd62bbd56b581966e1a817d9d362afc8a1be751cf476cfdb454d/chats/session-2026-02-17T01-07-50641617.json`,
        sessionId,
      },
      [
        {
          pid: 64100,
          user: "rob",
          args: "node /Users/rob/.local/bin/gemini",
          cwd: "/Users/rob/Dropbox/Mac (2)/Desktop",
        },
        {
          pid: 64101,
          user: "rob",
          args: "node /Users/rob/.local/bin/gemini",
          cwd: "/Users/rob/Dropbox/2026_sakana/agentlens",
        },
      ],
      { username: "rob", uid: "501" },
      1000,
    );

    expect(selected).toEqual([64100]);
  });

  it("prefers gemini hash-matched process whose args include selected session id", async () => {
    const sessionId = "50641617-dd96-45e6-9649-0b711b8073ae";
    const selected = selectGeminiProjectProcessPids(
      {
        path: `/Users/rob/.gemini/tmp/31961e5d2f9bdd62bbd56b581966e1a817d9d362afc8a1be751cf476cfdb454d/chats/session-2026-02-17T01-07-50641617.json`,
        sessionId,
      },
      [
        {
          pid: 64110,
          user: "rob",
          args: "node /Users/rob/.local/bin/gemini",
          cwd: "/Users/rob/Dropbox/Mac (2)/Desktop",
        },
        {
          pid: 64111,
          user: "rob",
          args: "node /Users/rob/.local/bin/gemini --resume 50641617-dd96-45e6-9649-0b711b8073ae",
          cwd: "/Users/rob/Dropbox/Mac (2)/Desktop",
        },
      ],
      { username: "rob", uid: "501" },
      1000,
    );

    expect(selected).toEqual([64111]);
  });

  it("returns no gemini fallback process when hash match is ambiguous and args lack session id", async () => {
    const sessionId = "50641617-dd96-45e6-9649-0b711b8073ae";
    const selected = selectGeminiProjectProcessPids(
      {
        path: `/Users/rob/.gemini/tmp/31961e5d2f9bdd62bbd56b581966e1a817d9d362afc8a1be751cf476cfdb454d/chats/session-2026-02-17T01-07-50641617.json`,
        sessionId,
      },
      [
        {
          pid: 64121,
          user: "rob",
          args: "node /Users/rob/.local/bin/gemini",
          cwd: "/Users/rob/Dropbox/Mac (2)/Desktop",
        },
        {
          pid: 64122,
          user: "rob",
          args: "node /Users/rob/.local/bin/gemini",
          cwd: "/Users/rob/Dropbox/Mac (2)/Desktop",
        },
      ],
      { username: "rob", uid: "501" },
      1000,
    );

    expect(selected).toEqual([]);
  });

  it("prefers monorepo web dist when both monorepo and packaged builds exist", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-web-dist-"));
    const packagedWebDistPath = path.join(root, "packaged-web-dist");
    const monorepoWebDistPath = path.join(root, "monorepo-web-dist");
    await mkdir(packagedWebDistPath, { recursive: true });
    await mkdir(monorepoWebDistPath, { recursive: true });

    expect(resolveDefaultWebDistPath(packagedWebDistPath, monorepoWebDistPath)).toBe(monorepoWebDistPath);
  });

  it("limits trace listing to 50 by default and respects explicit limits", async () => {
    const fixture = await buildFixtureWithTraceCount(75);
    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      enableStatic: false,
    });

    const defaultRes = await server.inject({ method: "GET", url: "/api/traces" });
    expect(defaultRes.statusCode).toBe(200);
    const defaultPayload = defaultRes.json() as { traces: Array<{ id: string; sessionId: string }> };
    expect(defaultPayload.traces).toHaveLength(50);

    const explicitRes = await server.inject({ method: "GET", url: "/api/traces?limit=12" });
    expect(explicitRes.statusCode).toBe(200);
    const explicitPayload = explicitRes.json() as { traces: Array<{ id: string; sessionId: string }> };
    expect(explicitPayload.traces).toHaveLength(12);

    const invalidRes = await server.inject({ method: "GET", url: "/api/traces?limit=0" });
    expect(invalidRes.statusCode).toBe(200);
    const invalidPayload = invalidRes.json() as { traces: Array<{ id: string; sessionId: string }> };
    expect(invalidPayload.traces).toHaveLength(50);

    const largeRes = await server.inject({ method: "GET", url: "/api/traces?limit=200" });
    expect(largeRes.statusCode).toBe(200);
    const largePayload = largeRes.json() as { traces: Array<{ id: string; sessionId: string }> };
    expect(largePayload.traces).toHaveLength(75);

    await server.close();
  }, 20_000);

  it("serves analysis and applies agent and since filters", async () => {
    const fixture = await buildAnalysisApiFixture();
    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      enableStatic: false,
    });

    const response = await server.inject({ method: "GET", url: "/api/analysis" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      summary: {
        traceCount: 2,
        supportedTraceCount: 2,
        explicitSkillCount: 1,
        inferredSkillCount: 1,
        subagentSpawnCount: 2,
      },
      inventory: {
        configuredSkills: ["clean-code"],
      },
      runtime: {
        cache: "miss",
        cacheAgeMs: null,
        agent: null,
        sinceMs: null,
        traceCount: 2,
      },
    });
    expect(response.json().runtime.buildDurationMs).toEqual(expect.any(Number));

    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
    const stale = await server.inject({ method: "GET", url: "/api/analysis" });
    expect(stale.statusCode).toBe(200);
    expect(stale.json()).toMatchObject({
      summary: { traceCount: 2, subagentSpawnCount: 2 },
      runtime: { cache: "stale", sinceMs: null, traceCount: 2 },
    });
    expect(stale.json().runtime.cacheAgeMs).toBeGreaterThanOrEqual(31_000);
    nowSpy.mockRestore();

    const codexOnly = await server.inject({ method: "GET", url: "/api/analysis?agent=codex" });
    expect(codexOnly.statusCode).toBe(200);
    expect(codexOnly.json()).toMatchObject({
      summary: { traceCount: 1, subagentSpawnCount: 1 },
      subagents: [{ name: "worker", spawnCount: 1 }],
    });

    const recentOnly = await server.inject({ method: "GET", url: "/api/analysis?since=7d" });
    expect(recentOnly.statusCode).toBe(200);
    expect(recentOnly.json()).toMatchObject({
      summary: { traceCount: 1, subagentSpawnCount: 1 },
      runtime: { cache: "miss", sinceMs: 604_800_000, traceCount: 1 },
    });

    const cachedRecent = await server.inject({ method: "GET", url: "/api/analysis?since=7d" });
    expect(cachedRecent.statusCode).toBe(200);
    expect(cachedRecent.json()).toMatchObject({
      summary: { traceCount: 1, subagentSpawnCount: 1 },
      runtime: { cache: "hit", sinceMs: 604_800_000, traceCount: 1 },
    });
    expect(cachedRecent.json().runtime.cacheAgeMs).toEqual(expect.any(Number));

    const invalid = await server.inject({ method: "GET", url: "/api/analysis?agent=bad" });
    expect(invalid.statusCode).toBe(400);

    await server.close();
  });

  it("reuses analysis cache across stream version-only changes", async () => {
    const fixture = await buildAnalysisApiFixture();
    const streamVersionSpy = vi
      .spyOn(fixture.index, "getStreamVersion")
      .mockReturnValueOnce(1)
      .mockReturnValueOnce(2);
    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      enableStatic: false,
    });

    const first = await server.inject({ method: "GET", url: "/api/analysis?since=7d" });
    const second = await server.inject({ method: "GET", url: "/api/analysis?since=7d" });

    expect(first.statusCode).toBe(200);
    expect(first.json().runtime.cache).toBe("miss");
    expect(second.statusCode).toBe(200);
    expect(second.json().runtime.cache).toBe("hit");
    expect(streamVersionSpy).not.toHaveBeenCalled();

    streamVersionSpy.mockRestore();
    await server.close();
  });

  it("returns a warming response for analysis before inspector readiness", async () => {
    const fixture = await buildAnalysisApiFixture();
    const startup: IndexStartupStatus = {
      phase: "bootstrapping",
      inspectorReady: false,
      fullReady: false,
      isPartial: false,
      discoveredTraceCount: 2,
      hydratedTraceCount: 0,
      startupError: "",
    };
    const startupSpy = vi.spyOn(fixture.index, "getStartupStatus").mockReturnValue(startup);
    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      enableStatic: false,
    });

    const response = await server.inject({ method: "GET", url: "/api/analysis" });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ warming: true, startup });

    startupSpy.mockRestore();
    await server.close();
  });

  it("serves local-day agent activity bins with break markers and dominant colors", async () => {
    const fixture = await buildFixtureWithTraceCount(3);
    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      enableStatic: false,
    });

    const response = await server.inject({
      method: "GET",
      url: "/api/activity/day?date=2026-02-11&tz_offset_min=0&bin_min=5&break_min=10",
    });
    expect(response.statusCode).toBe(200);
    const payload = response.json() as {
      activity: {
        dateLocal: string;
        binMinutes: number;
        breakMinutes: number;
        totalSessionsInWindow: number;
        bins: Array<{
          startMs: number;
          activeSessionCount: number;
          dominantAgent: string;
          dominantEventKind: string;
          eventCount: number;
          isBreak: boolean;
        }>;
      };
    };
    expect(payload.activity.dateLocal).toBe("2026-02-11");
    expect(payload.activity.binMinutes).toBe(5);
    expect(payload.activity.breakMinutes).toBe(10);
    expect(payload.activity.bins[0]?.startMs).toBe(Date.UTC(2026, 1, 11, 7, 0, 0));
    expect(payload.activity.bins[1]?.startMs).toBe(Date.UTC(2026, 1, 11, 7, 5, 0));
    expect(payload.activity.totalSessionsInWindow).toBe(3);
    expect(payload.activity.bins.length).toBeGreaterThan(200);
    const activeBins = payload.activity.bins.filter((bin) => bin.activeSessionCount > 0);
    expect(activeBins.length).toBeGreaterThan(0);
    expect(activeBins.every((bin) => bin.dominantAgent === "codex")).toBe(true);
    expect(payload.activity.bins.some((bin) => bin.isBreak)).toBe(true);
    expect(payload.activity.bins.some((bin) => bin.eventCount > 0 && bin.dominantEventKind !== "none")).toBe(true);

    await server.close();
  }, 20_000);

  it("serves weekly heatmap activity windows from 6am to 2am", async () => {
    const fixture = await buildFixtureWithTraceCount(3);
    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      enableStatic: false,
    });

    const response = await server.inject({
      method: "GET",
      url: "/api/activity/week?end_date=2026-02-11&tz_offset_min=0&day_count=7&slot_min=30&hour_start=6&hour_end=2",
    });
    expect(response.statusCode).toBe(200);
    const payload = response.json() as {
      activity: {
        dayCount: number;
        slotMinutes: number;
        hourStartLocal: number;
        hourEndLocal: number;
        days: Array<{ dateLocal: string; bins: Array<{ startMs: number; activeSessionCount: number }> }>;
      };
    };

    expect(payload.activity.dayCount).toBe(7);
    expect(payload.activity.slotMinutes).toBe(30);
    expect(payload.activity.hourStartLocal).toBe(6);
    expect(payload.activity.hourEndLocal).toBe(2);
    expect(payload.activity.days).toHaveLength(7);
    expect(payload.activity.days.every((day) => day.bins.length === 40)).toBe(true);
    expect(payload.activity.days.some((day) => day.bins.some((bin) => bin.activeSessionCount > 0))).toBe(true);
    expect(payload.activity.days[0]?.dateLocal).toBe("2026-02-05");
    expect(payload.activity.days[6]?.dateLocal).toBe("2026-02-11");
    expect(payload.activity.days[0]?.bins[0]?.startMs).toBe(Date.UTC(2026, 1, 5, 6, 0, 0));
    expect(payload.activity.days[0]?.bins[1]?.startMs).toBe(Date.UTC(2026, 1, 5, 6, 30, 0));

    await server.close();
  }, 20_000);

  it("accepts metric and color overrides from activity query params", async () => {
    const fixture = await buildFixtureWithTraceCount(1);
    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      enableStatic: false,
    });

    const weekResponse = await server.inject({
      method: "GET",
      url: "/api/activity/week?end_date=2026-02-11&tz_offset_min=0&day_count=7&slot_min=30&hour_start=6&hour_end=2&metric=output_tokens&color=%2316a34a",
    });
    expect(weekResponse.statusCode).toBe(200);
    const weekPayload = weekResponse.json() as { activity: AgentActivityWeek };
    expect(weekPayload.activity.presentation).toMatchObject({
      metric: "output_tokens",
      color: "#16a34a",
    });

    const yearResponse = await server.inject({
      method: "GET",
      url: "/api/activity/year?end_date=2026-02-11&tz_offset_min=0&day_count=365&metric=bogus&color=red",
    });
    expect(yearResponse.statusCode).toBe(200);
    const yearPayload = yearResponse.json() as { activity: AgentActivityYear };
    expect(yearPayload.activity.presentation).toMatchObject({
      metric: "sessions",
      color: "#16a34a",
    });

    await server.close();
  }, 20_000);

  it("serves output-token heatmap presentation and summed weekly values from config", async () => {
    const traceLog = [
      JSON.stringify({
        timestamp: "2026-02-11T06:00:00.000Z",
        type: "session_meta",
        payload: { id: "metric-trace", cwd: "/tmp/proj", cli_version: "0.1.0" },
      }),
      JSON.stringify({
        timestamp: "2026-02-11T06:00:00.000Z",
        type: "turn_context",
        payload: { model: "gpt-5.3-codex" },
      }),
      JSON.stringify({
        timestamp: "2026-02-11T06:00:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 100,
              cached_input_tokens: 0,
              output_tokens: 60,
              reasoning_output_tokens: 0,
              total_tokens: 160,
            },
            last_token_usage: {
              input_tokens: 100,
              cached_input_tokens: 0,
              output_tokens: 60,
              reasoning_output_tokens: 0,
              total_tokens: 160,
            },
          },
        },
      }),
      JSON.stringify({
        timestamp: "2026-02-11T06:30:00.000Z",
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "halfway" }] },
      }),
      JSON.stringify({
        timestamp: "2026-02-11T07:00:00.000Z",
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] },
      }),
    ].join("\n");
    const fixture = await buildFixtureWithCustomTrace(traceLog, "metric-trace");
    const nextConfig = mergeConfig({
      ...(fixture.index.getConfig() as ReturnType<typeof mergeConfig>),
      activityHeatmap: {
        metric: "output_tokens",
        color: "#16a34a",
      },
    });
    fixture.index.setConfig(nextConfig);
    await saveConfig(nextConfig, fixture.configPath);

    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      enableStatic: false,
    });

    const response = await server.inject({
      method: "GET",
      url: "/api/activity/week?end_date=2026-02-11&tz_offset_min=0&day_count=1&slot_min=30&hour_start=6&hour_end=8",
    });
    expect(response.statusCode).toBe(200);
    const payload = response.json() as { activity: AgentActivityWeek };
    const targetDay = payload.activity.days[0];

    expect(payload.activity.presentation).toMatchObject({
      metric: "output_tokens",
      color: "#16a34a",
    });
    expect(payload.activity.presentation.palette).toHaveLength(5);
    expect(targetDay?.bins[0]?.heatmapValue).toBeCloseTo(60, 6);
    expect(targetDay?.bins[1]?.heatmapValue).toBeCloseTo(0, 6);
    expect(targetDay?.bins[2]?.heatmapValue).toBeCloseTo(0, 6);

    await server.close();
  }, 20_000);

  it("builds weekly usage summaries from usage timestamps within the selected window", async () => {
    const traceLog = [
      JSON.stringify({
        timestamp: "2026-02-11T06:00:00.000Z",
        type: "session_meta",
        payload: { id: "weekly-usage-window", cwd: "/tmp/proj", cli_version: "0.1.0" },
      }),
      JSON.stringify({
        timestamp: "2026-02-11T06:00:00.000Z",
        type: "turn_context",
        payload: { model: "gpt-5.3-codex" },
      }),
      JSON.stringify({
        timestamp: "2026-02-11T06:05:00.000Z",
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "within window" }] },
      }),
      JSON.stringify({
        timestamp: "2026-02-11T09:00:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 120,
              cached_input_tokens: 30,
              output_tokens: 50,
              reasoning_output_tokens: 0,
              total_tokens: 200,
            },
            last_token_usage: {
              input_tokens: 120,
              cached_input_tokens: 30,
              output_tokens: 50,
              reasoning_output_tokens: 0,
              total_tokens: 200,
            },
          },
        },
      }),
      JSON.stringify({
        timestamp: "2026-02-12T06:00:00.000Z",
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "next day" }] },
      }),
    ].join("\n");
    const fixture = await buildFixtureWithCustomTrace(traceLog, "weekly-usage-window");
    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      enableStatic: false,
    });

    const response = await server.inject({
      method: "GET",
      url: "/api/activity/week?end_date=2026-02-12&tz_offset_min=0&day_count=2&slot_min=30&hour_start=6&hour_end=8",
    });
    expect(response.statusCode).toBe(200);
    const payload = response.json() as { activity: AgentActivityWeek & { usageSummary: { rows: Array<{
      agent: string;
      inputTokens: number;
      cacheTokens: number;
      outputTokens: number;
    }> } } };
    const codexRow = payload.activity.usageSummary.rows.find((row) => row.agent === "codex");

    expect(codexRow).toEqual(
      expect.objectContaining({
        inputTokens: 0,
        cacheTokens: 0,
        outputTokens: 0,
      }),
    );

    await server.close();
  }, 20_000);

  it("serves compact yearly activity from the earliest active day in the selected year", async () => {
    const fixture = await buildFixtureWithTraceCount(3);
    const detailSpy = vi.spyOn(fixture.index, "getSessionDetail");
    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      enableStatic: false,
    });

    const response = await server.inject({
      method: "GET",
      url: "/api/activity/year?end_date=2026-02-22&tz_offset_min=0&day_count=53",
    });
    expect(response.statusCode).toBe(200);
    const payload = response.json() as {
      activity: {
        dayCount: number;
        startDateLocal: string;
        endDateLocal: string;
        usageSummary: { totals: { totalUniqueSessions: number } };
        days: Array<{ dateLocal: string; bins?: unknown; totalEventCount: number }>;
      };
    };

    expect(payload.activity.startDateLocal).toBe("2026-02-11");
    expect(payload.activity.endDateLocal).toBe("2026-02-22");
    expect(payload.activity.dayCount).toBe(12);
    expect(payload.activity.days).toHaveLength(12);
    expect(payload.activity.days[0]?.dateLocal).toBe("2026-02-11");
    expect(payload.activity.days[11]?.dateLocal).toBe("2026-02-22");
    expect(payload.activity.days.every((day) => day.bins === undefined)).toBe(true);
    expect(payload.activity.days.some((day) => day.totalEventCount > 0)).toBe(true);
    expect(payload.activity.usageSummary.totals.totalUniqueSessions).toBe(3);
    expect(detailSpy).not.toHaveBeenCalled();

    detailSpy.mockRestore();
    await server.close();
  }, 20_000);

  it("serves cost heatmap presentation and summed yearly values from config", async () => {
    const traceLog = [
      JSON.stringify({
        timestamp: "2026-02-11T07:00:00.000Z",
        type: "session_meta",
        payload: { id: "cost-trace", cwd: "/tmp/proj", cli_version: "0.1.0" },
      }),
      JSON.stringify({
        timestamp: "2026-02-11T07:00:00.000Z",
        type: "turn_context",
        payload: { model: "gpt-5.3-codex" },
      }),
      JSON.stringify({
        timestamp: "2026-02-11T07:00:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 40,
              cached_input_tokens: 0,
              output_tokens: 60,
              reasoning_output_tokens: 0,
              total_tokens: 100,
            },
            last_token_usage: {
              input_tokens: 40,
              cached_input_tokens: 0,
              output_tokens: 60,
              reasoning_output_tokens: 0,
              total_tokens: 100,
            },
          },
        },
      }),
      JSON.stringify({
        timestamp: "2026-02-11T19:00:00.000Z",
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "day one" }] },
      }),
      JSON.stringify({
        timestamp: "2026-02-12T19:00:00.000Z",
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "day two" }] },
      }),
    ].join("\n");
    const fixture = await buildFixtureWithCustomTrace(traceLog, "cost-trace");
    const nextConfig = mergeConfig({
      ...(fixture.index.getConfig() as ReturnType<typeof mergeConfig>),
      activityHeatmap: {
        metric: "total_cost_usd",
        color: "#2563eb",
      },
    });
    fixture.index.setConfig(nextConfig);
    await saveConfig(nextConfig, fixture.configPath);

    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      enableStatic: false,
    });

    const response = await server.inject({
      method: "GET",
      url: "/api/activity/year?end_date=2026-02-12&tz_offset_min=0&day_count=365",
    });

    expect(response.statusCode).toBe(200);
    const payload = response.json() as { activity: AgentActivityYear };
    expect(payload.activity.presentation).toMatchObject({
      metric: "total_cost_usd",
      color: "#2563eb",
    });
    const firstDayCost = payload.activity.days[0]?.heatmapValue ?? 0;
    const secondDayCost = payload.activity.days[1]?.heatmapValue ?? 0;
    expect(firstDayCost).toBeCloseTo(0.0001, 6);
    expect(secondDayCost).toBeCloseTo(0, 6);

    await server.close();
  }, 20_000);

  it("builds yearly activity without reparsing cold traces", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-server-year-cold-"));
    const codexRoot = path.join(root, ".codex", "sessions", "2026", "02", "11");
    await mkdir(codexRoot, { recursive: true });

    for (const [index, filename] of ["rollout-a.jsonl", "rollout-b.jsonl", "rollout-c.jsonl"].entries()) {
      await writeFile(
        path.join(codexRoot, filename),
        [
          JSON.stringify({
            timestamp: `2026-02-11T10:00:0${index}.000Z`,
            type: "session_meta",
            payload: { id: `server-cold-${index}`, cwd: "/tmp/project", cli_version: "0.1.0" },
          }),
          JSON.stringify({
            timestamp: `2026-02-11T10:05:0${index}.000Z`,
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: `trace-${index}` }],
            },
          }),
        ].join("\n") + "\n",
        "utf8",
      );
    }

    const config = mergeConfig({
      retention: {
        strategy: "aggressive_recency",
        hotTraceCount: 1,
        warmTraceCount: 0,
        maxResidentEventsPerHotTrace: 1000,
        maxResidentEventsPerWarmTrace: 50,
        detailLoadMode: "lazy_from_disk",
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

    const configPath = path.join(root, "config.toml");
    await saveConfig(config, configPath);

    const index = new TraceIndex(config);
    await index.start();
    expect(index.getSummaries()[2]?.residentTier).not.toBe("hot");
    const internal = index as unknown as {
      parserRegistry: { parseFileSync: (file: unknown, parserNameHint?: string) => unknown };
    };
    const parseFileSyncSpy = vi.spyOn(internal.parserRegistry, "parseFileSync");
    const server = await createServer({
      traceIndex: index,
      configPath,
      enableStatic: false,
    });

    const response = await server.inject({
      method: "GET",
      url: "/api/activity/year?end_date=2026-02-11&tz_offset_min=0&day_count=365",
    });

    expect(response.statusCode).toBe(200);
    expect(parseFileSyncSpy).not.toHaveBeenCalled();

    await server.close();
    index.stop();
  }, 20_000);

  it("returns validation errors for invalid activity day query params", async () => {
    const fixture = await buildFixtureWithTraceCount(1);
    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      enableStatic: false,
    });

    const invalidDate = await server.inject({
      method: "GET",
      url: "/api/activity/day?date=2026-99-11&tz_offset_min=0",
    });
    expect(invalidDate.statusCode).toBe(400);
    expect(invalidDate.json()).toEqual({ error: "invalid date" });

    const invalidTz = await server.inject({
      method: "GET",
      url: "/api/activity/day?date=2026-02-11&tz_offset_min=abc",
    });
    expect(invalidTz.statusCode).toBe(400);
    expect(invalidTz.json()).toEqual({ error: "invalid tz_offset_min" });

    await server.close();
  }, 20_000);

  it("returns validation errors for invalid activity week params and supports equal hour windows", async () => {
    const fixture = await buildFixtureWithTraceCount(1);
    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      enableStatic: false,
    });

    const invalidSlot = await server.inject({
      method: "GET",
      url: "/api/activity/week?end_date=2026-02-11&tz_offset_min=0&slot_min=abc",
    });
    expect(invalidSlot.statusCode).toBe(400);
    expect(invalidSlot.json()).toEqual({ error: "invalid slot_min" });

    const equalHourWindow = await server.inject({
      method: "GET",
      url: "/api/activity/week?end_date=2026-02-11&tz_offset_min=0&hour_start=6&hour_end=6",
    });
    expect(equalHourWindow.statusCode).toBe(200);
    const equalHourPayload = equalHourWindow.json() as {
      activity: {
        hourStartLocal: number;
        hourEndLocal: number;
        days: Array<{ bins: Array<unknown> }>;
      };
    };
    expect(equalHourPayload.activity.hourStartLocal).toBe(6);
    expect(equalHourPayload.activity.hourEndLocal).toBe(6);
    expect(equalHourPayload.activity.days[0]?.bins.length).toBe(48);

    await server.close();
  }, 20_000);

  it("filters out idle session gaps with no events for over twenty minutes", async () => {
    const sessionId = "server-session-gap";
    const traceLog = [
      JSON.stringify({
        timestamp: "2026-02-11T07:00:00.000Z",
        type: "session_meta",
        payload: { id: sessionId, cwd: "/tmp/proj", cli_version: "0.1.0" },
      }),
      JSON.stringify({
        timestamp: "2026-02-11T07:05:00.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          id: "fc_gap_1",
          name: "run_command",
          call_id: "call_gap_1",
          arguments: "{\"command\":\"echo hi\"}",
        },
      }),
      JSON.stringify({
        timestamp: "2026-02-11T07:06:00.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call_gap_1",
          output: "hi",
        },
      }),
      JSON.stringify({
        timestamp: "2026-02-11T13:00:00.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          id: "fc_gap_2",
          name: "run_command",
          call_id: "call_gap_2",
          arguments: "{\"command\":\"echo later\"}",
        },
      }),
      JSON.stringify({
        timestamp: "2026-02-11T13:01:00.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call_gap_2",
          output: "later",
        },
      }),
    ].join("\n");

    const fixture = await buildFixtureWithCustomTrace(traceLog, sessionId);
    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      enableStatic: false,
    });

    const response = await server.inject({
      method: "GET",
      url: "/api/activity/day?date=2026-02-11&tz_offset_min=0&bin_min=5&break_min=10",
    });
    expect(response.statusCode).toBe(200);
    const payload = response.json() as {
      activity: {
        totalSessionsInWindow: number;
        bins: Array<{ startMs: number; activeSessionCount: number }>;
      };
    };
    expect(payload.activity.totalSessionsInWindow).toBe(1);

    const byStart = new Map(payload.activity.bins.map((bin) => [bin.startMs, bin.activeSessionCount]));
    expect(byStart.get(Date.UTC(2026, 1, 11, 7, 5, 0))).toBe(1);
    expect(byStart.get(Date.UTC(2026, 1, 11, 7, 10, 0))).toBe(0);
    expect(byStart.get(Date.UTC(2026, 1, 11, 10, 0, 0))).toBe(0);
    expect(byStart.get(Date.UTC(2026, 1, 11, 13, 0, 0))).toBe(1);

    await server.close();
  }, 20_000);

  it("listens before trace index startup resolves", async () => {
    const fixture = await buildFixture();
    let releaseStart: () => void = () => {};
    const startDeferred = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    let startupState: IndexStartupStatus = {
      phase: "bootstrapping",
      inspectorReady: false,
      fullReady: false,
      isPartial: false,
      discoveredTraceCount: 0,
      hydratedTraceCount: 0,
      startupError: "",
    };
    const startSpy = vi.spyOn(fixture.index, "start").mockImplementation(async () => {
      await startDeferred;
      startupState = {
        phase: "ready",
        inspectorReady: true,
        fullReady: true,
        isPartial: false,
        discoveredTraceCount: 1,
        hydratedTraceCount: 1,
        startupError: "",
      };
    });
    const startupSpy = vi.spyOn(fixture.index, "getStartupStatus").mockImplementation(() => startupState);

    const server = await runServer({
      host: "127.0.0.1",
      port: 0,
      configPath: fixture.configPath,
      enableStatic: false,
      traceIndex: fixture.index,
    });

    try {
      expect(startSpy).toHaveBeenCalledOnce();
      const health = await server.inject({ method: "GET", url: "/api/healthz" });
      expect(health.statusCode).toBe(200);
      expect(health.json()).toEqual({ ok: true });

      const notReady = await server.inject({ method: "GET", url: "/api/readyz" });
      expect(notReady.statusCode).toBe(503);
      expect(notReady.json()).toEqual({ ok: false, ready: false, startup: startupState });

      releaseStart();
      await startDeferred;

      const ready = await server.inject({ method: "GET", url: "/api/readyz" });
      expect(ready.statusCode).toBe(200);
      expect(ready.json()).toEqual({ ok: true, ready: true, startup: startupState });
    } finally {
      fixture.index.stop();
      await server.close();
      startSpy.mockRestore();
      startupSpy.mockRestore();
    }
  });

  it("surfaces trace index startup failures through readiness endpoint", async () => {
    const fixture = await buildFixture();
    const startSpy = vi.spyOn(fixture.index, "start").mockRejectedValue(new Error("boom on startup"));
    const startupState: IndexStartupStatus = {
      phase: "failed",
      inspectorReady: false,
      fullReady: false,
      isPartial: false,
      discoveredTraceCount: 0,
      hydratedTraceCount: 0,
      startupError: "boom on startup",
    };
    const startupSpy = vi.spyOn(fixture.index, "getStartupStatus").mockReturnValue(startupState);

    const server = await runServer({
      host: "127.0.0.1",
      port: 0,
      configPath: fixture.configPath,
      enableStatic: false,
      traceIndex: fixture.index,
    });

    try {
      expect(startSpy).toHaveBeenCalledOnce();
      await new Promise((resolve) => setTimeout(resolve, 25));

      const ready = await server.inject({ method: "GET", url: "/api/readyz" });
      expect(ready.statusCode).toBe(503);
      expect(ready.json()).toEqual({
        ok: false,
        ready: false,
        startup: startupState,
        startupError: "boom on startup",
      });
    } finally {
      fixture.index.stop();
      await server.close();
      startSpy.mockRestore();
      startupSpy.mockRestore();
    }
  });

  it("serves RAG status, summaries, search, and 404 summary lookups", async () => {
    const fixture = await buildFixture();
    const traceId = seedRagSummary(fixture.index);
    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      enableStatic: false,
    });

    const status = await server.inject({ method: "GET", url: "/api/rag/status" });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({ enabled: true, sessions: { complete: 1 } });

    const summaries = await server.inject({ method: "GET", url: "/api/rag/summaries?status=complete&agent=codex" });
    expect(summaries.statusCode).toBe(200);
    expect(summaries.json().summaries[0]).toMatchObject({ traceId, status: "complete" });

    const compactSummaries = await server.inject({ method: "GET", url: "/api/rag/summaries?status=complete&summary_text=0" });
    expect(compactSummaries.statusCode).toBe(200);
    expect(compactSummaries.json().summaries[0]).toMatchObject({ traceId, summaryText: "" });
    const titleSummaries = await server.inject({ method: "GET", url: "/api/rag/summaries?status=complete&summary_text=0&summary=title" });
    expect(titleSummaries.statusCode).toBe(200);
    expect(titleSummaries.json().summaries[0]).toMatchObject({
      traceId,
      summaryText: "",
      summary: { title: "Parser regression", userGoal: "", keySteps: [] },
    });

    const search = await server.inject({ method: "GET", url: "/api/rag/search?q=parser&mode=lexical&limit=5" });
    expect(search.statusCode).toBe(200);
    expect(search.json().results[0]).toMatchObject({ traceId, title: "Parser regression" });

    const invalid = await server.inject({ method: "GET", url: "/api/rag/search?q=parser&mode=bad" });
    expect(invalid.statusCode).toBe(400);

    const missing = await server.inject({ method: "GET", url: "/api/rag/summaries/missing" });
    expect(missing.statusCode).toBe(404);

    await server.close();
  });

  it("serves daily RAG reports, latest lookup, invalid ids, and empty DB responses", async () => {
    const fixture = await buildFixture();
    const reportId = seedDailySummary(fixture.index, 1_700_000_000_000);
    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      enableStatic: false,
    });

    const dailyStatus = await server.inject({ method: "GET", url: "/api/rag/daily/status" });
    expect(dailyStatus.statusCode).toBe(200);
    expect(dailyStatus.json()).toMatchObject({ lastStatus: "complete", lastScheduledAtMs: 1_700_000_000_000 });

    const reports = await server.inject({ method: "GET", url: "/api/rag/daily/reports?limit=5" });
    expect(reports.statusCode).toBe(200);
    expect(reports.json().reports[0]).toMatchObject({ id: reportId, status: "complete" });

    const latest = await server.inject({ method: "GET", url: "/api/rag/daily/reports/latest" });
    expect(latest.statusCode).toBe(200);
    expect(latest.json().report).toMatchObject({ id: reportId, content: { title: "Daily work" } });

    const numeric = await server.inject({ method: "GET", url: "/api/rag/daily/reports/1700000000000" });
    expect(numeric.statusCode).toBe(200);
    expect(numeric.json().report).toMatchObject({ id: reportId });

    const invalid = await server.inject({ method: "GET", url: "/api/rag/daily/reports/missing" });
    expect(invalid.statusCode).toBe(404);

    await server.close();

    const emptyFixture = await buildFixture();
    const emptyServer = await createServer({
      traceIndex: emptyFixture.index,
      configPath: emptyFixture.configPath,
      enableStatic: false,
    });
    const emptyReports = await emptyServer.inject({ method: "GET", url: "/api/rag/daily/reports" });
    expect(emptyReports.statusCode).toBe(200);
    expect(emptyReports.json()).toEqual({ reports: [] });
    const emptyLatest = await emptyServer.inject({ method: "GET", url: "/api/rag/daily/reports/latest" });
    expect(emptyLatest.statusCode).toBe(404);
    await emptyServer.close();
  });

  it("serves filtered RAG summary projections without raw vectors", async () => {
    const fixture = await buildFixtureWithTraceCount(3);
    const traces = fixture.index.getSummaries();
    const first = traces[0]?.id;
    const second = traces[1]?.id;
    const third = traces[2]?.id;
    if (!first || !second || !third) throw new Error("missing projection fixture traces");
    seedRagSummaryForTrace(fixture.index, first, {
      title: "Newest projected",
      vector: [1, 0, 0],
      embeddingModel: "test-model",
      nowMs: 10,
    });
    seedRagSummaryForTrace(fixture.index, second, {
      title: "Second projected",
      vector: [0, 1, 0],
      embeddingModel: "test-model",
      nowMs: 20,
    });
    seedRagSummaryForTrace(fixture.index, third, {
      title: "Failed projected",
      status: "failed",
      vector: [0, 0, 1],
      embeddingModel: "test-model",
      nowMs: 30,
    });
    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      enableStatic: false,
    });

    const complete = await server.inject({ method: "GET", url: "/api/rag/projection?status=complete&agent=codex&limit=2" });
    expect(complete.statusCode).toBe(200);
    expect(complete.json().items).toHaveLength(2);
    expect(complete.json().items[0]).toMatchObject({ traceId: first, title: "Newest projected" });
    expect(JSON.stringify(complete.json())).not.toContain("vector");

    const failed = await server.inject({ method: "GET", url: "/api/rag/projection?status=failed&agent=codex&limit=5" });
    expect(failed.statusCode).toBe(200);
    expect(failed.json()).toMatchObject({ sourceCount: 1, embeddedCount: 1, items: [] });

    const invalid = await server.inject({ method: "GET", url: "/api/rag/projection?status=complete&limit=bad" });
    expect(invalid.statusCode).toBe(400);

    await server.close();
  });

  it("serves partial overview and warming activity while background hydration continues", async () => {
    const fixture = await buildFixture();
    const startupState: IndexStartupStatus = {
      phase: "hydrating",
      inspectorReady: true,
      fullReady: false,
      isPartial: true,
      discoveredTraceCount: 240,
      hydratedTraceCount: 120,
      startupError: "",
    };
    const startupSpy = vi.spyOn(fixture.index, "getStartupStatus").mockReturnValue(startupState);
    const dayProgress: ActivityHydrationProgress = {
      ready: false,
      relevantDiscoveredCount: 240,
      relevantHydratedCount: 120,
      percent: 50,
    };
    const progressSpy = vi.spyOn(fixture.index, "getHydrationProgress").mockReturnValue(dayProgress);

    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      enableStatic: false,
    });

    try {
      const ready = await server.inject({ method: "GET", url: "/api/readyz" });
      expect(ready.statusCode).toBe(200);
      expect(ready.json()).toEqual({ ok: true, ready: true, startup: startupState });

      const overview = await server.inject({ method: "GET", url: "/api/overview" });
      expect(overview.statusCode).toBe(200);
      expect(overview.json()).toMatchObject({
        overview: expect.any(Object),
        startup: startupState,
      });

      const day = await server.inject({
        method: "GET",
        url: "/api/activity/day?date=2026-02-11&tz_offset_min=0&bin_min=5&break_min=10",
      });
      expect(day.statusCode).toBe(503);
      expect(day.json()).toEqual({
        warming: true,
        progress: dayProgress,
      });

      const year = await server.inject({
        method: "GET",
        url: "/api/activity/year?end_date=2026-02-11&tz_offset_min=0&day_count=365",
      });
      expect(year.statusCode).toBe(503);
      expect(year.json()).toEqual({
        warming: true,
        progress: dayProgress,
      });
    } finally {
      progressSpy.mockRestore();
      startupSpy.mockRestore();
      fixture.index.stop();
      await server.close();
    }
  });

  it("keeps activity warming until inspector bootstrap metadata is ready", async () => {
    const fixture = await buildFixture();
    const startupState: IndexStartupStatus = {
      phase: "bootstrapping",
      inspectorReady: false,
      fullReady: false,
      isPartial: false,
      discoveredTraceCount: 0,
      hydratedTraceCount: 0,
      startupError: "",
    };
    const startupSpy = vi.spyOn(fixture.index, "getStartupStatus").mockReturnValue(startupState);
    const progressSpy = vi.spyOn(fixture.index, "getHydrationProgress").mockReturnValue({
      ready: true,
      relevantDiscoveredCount: 12,
      relevantHydratedCount: 12,
      percent: 100,
    });

    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      enableStatic: false,
    });

    try {
      const day = await server.inject({
        method: "GET",
        url: "/api/activity/day?date=2026-02-11&tz_offset_min=0&bin_min=5&break_min=10",
      });
      expect(day.statusCode).toBe(503);
      expect(day.json()).toEqual({
        warming: true,
        progress: {
          ready: false,
          relevantDiscoveredCount: 0,
          relevantHydratedCount: 0,
          percent: 0,
        },
      });
    } finally {
      progressSpy.mockRestore();
      startupSpy.mockRestore();
      fixture.index.stop();
      await server.close();
    }
  });

  it("allows day activity to load before slower year hydration completes", async () => {
    const fixture = await buildFixture();
    const progressSpy = vi.spyOn(fixture.index, "getHydrationProgress").mockImplementation((windowStartMs) =>
      windowStartMs >= Date.UTC(2026, 1, 11, 7, 0, 0)
        ? { ready: true, relevantDiscoveredCount: 12, relevantHydratedCount: 12, percent: 100 }
        : { ready: false, relevantDiscoveredCount: 240, relevantHydratedCount: 120, percent: 50 }
    );

    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      enableStatic: false,
    });

    try {
      const day = await server.inject({
        method: "GET",
        url: "/api/activity/day?date=2026-02-11&tz_offset_min=0&bin_min=5&break_min=10",
      });
      expect(day.statusCode).toBe(200);

      const year = await server.inject({
        method: "GET",
        url: "/api/activity/year?end_date=2026-02-11&tz_offset_min=0&day_count=365",
      });
      expect(year.statusCode).toBe(503);
      expect(year.json()).toEqual({
        warming: true,
        progress: { ready: false, relevantDiscoveredCount: 240, relevantHydratedCount: 120, percent: 50 },
      });
    } finally {
      progressSpy.mockRestore();
      fixture.index.stop();
      await server.close();
    }
  });

  it("serves overview, trace listing, trace details, stop/open controls, and config updates", async () => {
    const fixture = await buildFixture();
    const stopTraceSession = vi.fn();
    const openTraceSession = vi.fn();
    const sendTraceInput = vi.fn();
    stopTraceSession.mockResolvedValue({
      status: "terminated" as const,
      reason: "session process terminated with SIGINT",
      signal: "SIGINT" as const,
      matchedPids: [4242],
      alivePids: [],
    });
    openTraceSession.mockResolvedValue({
      status: "focused_pane" as const,
      reason: "focused tmux pane for session process",
      pid: 4242,
      tty: "/dev/ttys018",
      target: {
        tmuxSession: "main",
        windowIndex: 2,
        paneIndex: 1,
      },
      matchedPids: [4242],
      alivePids: [4242],
    });
    sendTraceInput.mockResolvedValue({
      status: "sent_tmux" as const,
      reason: "sent input to tmux pane",
      pid: 4242,
      tty: "/dev/ttys018",
      target: {
        tmuxSession: "main",
        windowIndex: 2,
        paneIndex: 1,
      },
      matchedPids: [4242],
      alivePids: [4242],
    });
    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      enableStatic: false,
      stopTraceSession,
      openTraceSession,
      sendTraceInput,
    });

    const health = await server.inject({ method: "GET", url: "/api/healthz" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ ok: true });

    const perfRes = await server.inject({ method: "GET", url: "/api/perf" });
    expect(perfRes.statusCode).toBe(200);
    expect(perfRes.json()).toMatchObject({
      perf: {
        refreshCount: expect.any(Number),
        trackedFiles: 1,
      },
    });

    const tracesRes = await server.inject({ method: "GET", url: "/api/traces" });
    expect(tracesRes.statusCode).toBe(200);
    const tracesPayload = tracesRes.json() as { traces: Array<{ id: string; sessionId: string }> };
    expect(tracesPayload.traces.length).toBe(1);

    const traceId = tracesPayload.traces[0]?.id;
    expect(traceId).toBeTruthy();

    const traceById = await server.inject({ method: "GET", url: `/api/trace/${traceId}` });
    expect(traceById.statusCode).toBe(200);
    const detail = traceById.json() as {
      summary: { sessionId: string; path: string };
      events: Array<{ eventId?: string; toolCallId?: string; toolArgsText?: string; toolResultText?: string }>;
      toc?: Array<{ label: string; eventKind: string }>;
    };
    expect(detail.summary.sessionId).toBe(fixture.sessionId);
    expect(detail.events.length).toBeGreaterThan(0);
    expect(detail.events[0]?.toolCallId).toBe("call_1");
    expect(detail.events[0]?.toolArgsText).toContain("echo hi");
    expect(detail.events[1]?.toolResultText).toContain("hi");
    expect(detail.toc?.length).toBeGreaterThan(0);
    expect(detail.toc?.[0]?.label).toBe("Tool: run_command");
    expect(detail.toc?.[0]?.eventKind).toBe("tool_use");

    const compactTraceById = await server.inject({ method: "GET", url: `/api/trace/${traceId}?payload=compact` });
    expect(compactTraceById.statusCode).toBe(200);
    const compactDetail = compactTraceById.json() as {
      events: Array<{ raw: Record<string, unknown>; searchText: string; textBlocks: unknown[] }>;
      eventPayload: string;
    };
    expect(compactDetail.eventPayload).toBe("compact");
    expect(compactDetail.events[0]?.raw).toEqual({ type: "response_item" });
    expect(compactDetail.events[0]?.searchText).toBe("");
    expect(compactDetail.events[0]?.textBlocks).toEqual([]);

    const eventId = detail.events[0]?.eventId;
    if (!eventId) throw new Error("missing event id");
    const traceEvent = await server.inject({
      method: "GET",
      url: `/api/trace/${traceId}/event/${encodeURIComponent(eventId)}`,
    });
    expect(traceEvent.statusCode).toBe(200);
    expect((traceEvent.json() as { event: { raw: { payload?: { arguments?: string } } } }).event.raw.payload?.arguments).toContain(
      "echo hi",
    );

    const traceBySession = await server.inject({ method: "GET", url: `/api/trace/${fixture.sessionId}` });
    expect(traceBySession.statusCode).toBe(200);
    const liveCursor = (traceBySession.json() as { liveCursor: string }).liveCursor;
    const tail = await server.inject({
      method: "GET",
      url: `/api/trace/${fixture.sessionId}?after=${Number(liveCursor) - 1}&payload=compact`,
    });
    expect(tail.statusCode).toBe(200);
    const tailPage = tail.json() as { events: Array<{ eventId: string }>; afterCursor?: string; liveCursor: string };
    expect(tailPage.afterCursor).toBe(String(Number(liveCursor) - 1));
    expect(tailPage.liveCursor).toBe(liveCursor);
    expect(tailPage.events.map((event) => event.eventId)).toEqual([detail.events.at(-1)?.eventId]);
    const caughtUp = await server.inject({ method: "GET", url: `/api/trace/${fixture.sessionId}?after=${liveCursor}` });
    expect((caughtUp.json() as { events: unknown[] }).events).toEqual([]);
    const traceFilePath = detail.summary.path;
    const traceFileToken = Buffer.from(traceFilePath, "utf8").toString("base64url");
    const traceByFile = await server.inject({ method: "GET", url: `/api/tracefile?path=${encodeURIComponent(traceFileToken)}` });
    expect(traceByFile.statusCode).toBe(200);
    expect(traceByFile.json()).toMatchObject({
      summary: {
        path: traceFilePath,
        sessionId: fixture.sessionId,
      },
    });
    const traceByFileMeta = await server.inject({
      method: "GET",
      url: `/api/tracefile?path=${encodeURIComponent(traceFileToken)}&include_meta=1&limit=1`,
    });
    expect(traceByFileMeta.statusCode).toBe(200);
    expect((traceByFileMeta.json() as { events: unknown[] }).events.length).toBe(1);
    const traceByFileInvalidToken = await server.inject({ method: "GET", url: "/api/tracefile?path=%2A%2A%2A" });
    expect(traceByFileInvalidToken.statusCode).toBe(400);
    expect(traceByFileInvalidToken.json()).toEqual({
      error: "invalid trace file token",
    });
    const missingPathToken = Buffer.from("/tmp/agentlens-missing-file.jsonl", "utf8").toString("base64url");
    const traceByFileMissing = await server.inject({
      method: "GET",
      url: `/api/tracefile?path=${encodeURIComponent(missingPathToken)}`,
    });
    expect(traceByFileMissing.statusCode).toBe(404);
    expect(traceByFileMissing.json()).toEqual({
      error: "trace file not found",
    });

    const stopRes = await server.inject({ method: "POST", url: `/api/trace/${traceId}/stop` });
    expect(stopRes.statusCode).toBe(200);
    const stopPayload = stopRes.json() as {
      ok: boolean;
      status: string;
      signal: string;
      pids: number[];
      alivePids: number[];
    };
    expect(stopPayload.ok).toBe(true);
    expect(stopPayload.status).toBe("terminated");
    expect(stopPayload.signal).toBe("SIGINT");
    expect(stopPayload.pids).toEqual([4242]);
    expect(stopPayload.alivePids).toEqual([]);
    expect(stopTraceSession).toHaveBeenCalledTimes(1);
    expect(stopTraceSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: fixture.sessionId }),
      expect.objectContaining({ requesterPid: expect.any(Number), sessionCwd: "/tmp/proj" }),
    );

    const openRes = await server.inject({ method: "POST", url: `/api/trace/${traceId}/open` });
    expect(openRes.statusCode).toBe(200);
    expect(openRes.json()).toMatchObject({
      ok: true,
      status: "focused_pane",
      pid: 4242,
      tty: "/dev/ttys018",
      target: {
        tmuxSession: "main",
        windowIndex: 2,
        paneIndex: 1,
      },
      pids: [4242],
      alivePids: [4242],
    });
    expect(openTraceSession).toHaveBeenCalledTimes(1);
    expect(openTraceSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: fixture.sessionId }),
      expect.objectContaining({ requesterPid: expect.any(Number), sessionCwd: "/tmp/proj" }),
    );

    const inputRes = await server.inject({
      method: "POST",
      url: `/api/trace/${traceId}/input`,
      payload: { text: "Continue", submit: true },
    });
    expect(inputRes.statusCode).toBe(200);
    expect(inputRes.json()).toMatchObject({
      ok: true,
      status: "sent_tmux",
      pid: 4242,
      tty: "/dev/ttys018",
      target: {
        tmuxSession: "main",
        windowIndex: 2,
        paneIndex: 1,
      },
      pids: [4242],
      alivePids: [4242],
    });
    expect(sendTraceInput).toHaveBeenCalledTimes(1);
    expect(sendTraceInput).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: fixture.sessionId }),
      expect.objectContaining({
        requesterPid: expect.any(Number),
        sessionCwd: "/tmp/proj",
        text: "Continue",
        submit: true,
      }),
    );

    const inputTooLong = await server.inject({
      method: "POST",
      url: `/api/trace/${traceId}/input`,
      payload: { text: "x".repeat(2001) },
    });
    expect(inputTooLong.statusCode).toBe(400);
    expect(inputTooLong.json()).toMatchObject({
      ok: false,
      error: "input text too long (max 2000 chars)",
    });
    expect(sendTraceInput).toHaveBeenCalledTimes(1);

    const inputEmpty = await server.inject({
      method: "POST",
      url: `/api/trace/${traceId}/input`,
      payload: { text: "   " },
    });
    expect(inputEmpty.statusCode).toBe(400);
    expect(inputEmpty.json()).toMatchObject({
      ok: false,
      error: "input text is required",
    });
    expect(sendTraceInput).toHaveBeenCalledTimes(1);

    sendTraceInput.mockResolvedValueOnce({
      status: "not_resolvable",
      reason: "no active session process found",
      pid: null,
      tty: "",
      target: null,
      matchedPids: [],
      alivePids: [],
    });
    const inputNotResolvable = await server.inject({
      method: "POST",
      url: `/api/trace/${traceId}/input`,
      payload: { text: "Continue" },
    });
    expect(inputNotResolvable.statusCode).toBe(409);
    expect(inputNotResolvable.json()).toMatchObject({
      ok: false,
      status: "not_resolvable",
      error: "no active session process found",
    });
    expect(sendTraceInput).toHaveBeenCalledTimes(2);

    openTraceSession.mockResolvedValueOnce({
      status: "not_resolvable",
      reason: "no active session process found",
      pid: null,
      tty: "",
      target: null,
      matchedPids: [],
      alivePids: [],
    });
    const openNotResolvable = await server.inject({ method: "POST", url: `/api/trace/${traceId}/open` });
    expect(openNotResolvable.statusCode).toBe(409);
    expect(openNotResolvable.json()).toMatchObject({
      ok: false,
      status: "not_resolvable",
      error: "no active session process found",
    });

    stopTraceSession.mockResolvedValueOnce({
      status: "not_running",
      reason: "no active session process found",
      signal: null,
      matchedPids: [],
      alivePids: [],
    });
    const stopNotRunning = await server.inject({ method: "POST", url: `/api/trace/${traceId}/stop` });
    expect(stopNotRunning.statusCode).toBe(409);
    expect(stopNotRunning.json()).toMatchObject({
      ok: false,
      status: "not_running",
      error: "no active session process found",
    });

    const openUnknown = await server.inject({ method: "POST", url: "/api/trace/unknown/open" });
    expect(openUnknown.statusCode).toBe(404);
    expect(openUnknown.json()).toMatchObject({
      ok: false,
      error: expect.stringContaining("unknown trace/session"),
    });

    const inputUnknown = await server.inject({
      method: "POST",
      url: "/api/trace/unknown/input",
      payload: { text: "Continue" },
    });
    expect(inputUnknown.statusCode).toBe(404);
    expect(inputUnknown.json()).toMatchObject({
      ok: false,
      error: expect.stringContaining("unknown trace/session"),
    });

    const configPatch = await server.inject({
      method: "POST",
      url: "/api/config",
      payload: { scan: { intervalSeconds: 3 }, cost: { enabled: false } },
    });
    expect(configPatch.statusCode).toBe(200);
    const configPayload = configPatch.json() as {
      config: {
        scan: { intervalSeconds: number };
        cost: { enabled: boolean; modelRates: Array<{ model: string }> };
      };
    };
    expect(configPayload.config.scan.intervalSeconds).toBe(3);
    expect(configPayload.config.cost.enabled).toBe(false);
    expect(configPayload.config.cost.modelRates.some((rate) => rate.model === "gpt-5.3-codex")).toBe(true);

    await server.close();
  }, 20_000);

  it("serves web index for trace-file deep-link routes when static assets exist", async () => {
    const fixture = await buildFixture();
    const webDistPath = await mkdtemp(path.join(os.tmpdir(), "agentlens-web-dist-"));
    await writeFile(path.join(webDistPath, "index.html"), "<!doctype html><html><body>trace-file-deep-link</body></html>", "utf8");
    const server = await createServer({
      traceIndex: fixture.index,
      configPath: fixture.configPath,
      webDistPath,
      enableStatic: true,
    });

    const response = await server.inject({ method: "GET", url: "/trace-file/demo-token" });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("trace-file-deep-link");

    await server.close();
  });

  it("filters traces and analysis endpoints by agent=sakana", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-server-sakana-"));
    const sakanaSessions = path.join(root, ".sakana", "sessions");
    await mkdir(sakanaSessions, { recursive: true });
    await writeFile(
      path.join(sakanaSessions, "1797326612537-srv00001.jsonl"),
      [
        JSON.stringify({ type: "message", ts: 1_797_326_612_537, role: "user", content: "hello sakana" }),
        JSON.stringify({
          type: "message",
          ts: 1_797_326_612_600,
          role: "assistant",
          content: "reading skill",
          tool_calls: [{ id: "c1", type: "function", function: { name: "read_skill", arguments: '{"id":"clean-code"}' } }],
        }),
      ].join("\n"),
      "utf8",
    );

    const defaults = mergeConfig();
    const disabledSources = Object.fromEntries(
      Object.entries(defaults.sources).map(([name, profile]) => [name, { ...profile, enabled: false, roots: [] }]),
    );
    const config = mergeConfig({
      sessionLogDirectories: [{ directory: path.join(root, ".sakana"), logType: "sakana" }],
      sources: disabledSources,
      analysis: {
        skillRoots: [path.join(root, ".sakana", "skills")],
        cachePath: path.join(root, "analysis-cache.json"),
      },
      rag: {
        dbPath: path.join(root, "rag.db"),
        daemonPidPath: path.join(root, "rag.pid"),
        daemonLogPath: path.join(root, "rag.log"),
        embeddingBackend: "disabled",
      },
    });
    const configPath = path.join(root, "config.toml");
    await saveConfig(config, configPath);
    const index = new TraceIndex(config);
    await index.refresh();

    const server = await createServer({ traceIndex: index, configPath, enableStatic: false });
    try {
      const tracesRes = await server.inject({ method: "GET", url: "/api/traces?agent=sakana" });
      expect(tracesRes.statusCode).toBe(200);
      const tracesPayload = tracesRes.json() as { traces: Array<{ agent: string }> };
      expect(tracesPayload.traces).toHaveLength(1);
      expect(tracesPayload.traces[0]?.agent).toBe("sakana");

      const analysisRes = await server.inject({ method: "GET", url: "/api/analysis?agent=sakana" });
      expect(analysisRes.statusCode).toBe(200);
      expect(analysisRes.json()).toMatchObject({
        summary: {
          traceCount: 1,
          supportedTraceCount: 1,
          totalSkillCount: 1,
        },
      });
    } finally {
      await server.close();
    }
  });

  it("hydrates a cold trace on demand for /api/trace/:id/event/:eventId", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-server-cold-event-"));
    const codexDir = path.join(root, ".codex", "sessions", "2026", "02", "20");
    await mkdir(codexDir, { recursive: true });
    for (let i = 0; i < 130; i += 1) {
      const sid = `cold-event-${String(i).padStart(4, "0")}x`;
      const filePath = path.join(codexDir, `rollout-${String(i).padStart(3, "0")}-${sid}.jsonl`);
      await writeFile(
        filePath,
        [
          JSON.stringify({ timestamp: "2026-02-20T09:00:00.000Z", type: "session_meta", payload: { id: sid, cwd: "/tmp/cold" } }),
          JSON.stringify({
            timestamp: "2026-02-20T09:00:01.000Z",
            type: "response_item",
            payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `msg ${sid}` }] },
          }),
        ].join("\n") + "\n",
        "utf8",
      );
      const mtime = new Date(Date.UTC(2026, 1, 20, 10, 0, 0) + (130 - i) * 1_000);
      await utimes(filePath, mtime, mtime);
    }

    const defaults = mergeConfig();
    const disabledSources = Object.fromEntries(
      Object.entries(defaults.sources).map(([name, profile]) => [name, { ...profile, enabled: false, roots: [] }]),
    );
    const config = mergeConfig({
      sessionLogDirectories: [],
      sources: {
        ...disabledSources,
        codex_test: { name: "codex_test", enabled: true, roots: [codexDir], includeGlobs: ["*.jsonl"], excludeGlobs: [], maxDepth: 2, agentHint: "codex" },
      },
    });
    const configPath = path.join(root, "config.toml");
    await saveConfig(config, configPath);

    const oldestSessionId = "cold-event-0129x";
    const probeIndex = new TraceIndex(config);
    await probeIndex.refresh();
    const olderSummary = probeIndex.getSummaries().find((s) => s.sessionId === oldestSessionId)!;
    const probeEventId = probeIndex.getTracePage(olderSummary.id, { includeMeta: false }).events[0]!.eventId;

    const background = vi
      .spyOn(TraceIndex.prototype as unknown as { hydratePendingBatch: () => Promise<void> }, "hydratePendingBatch")
      .mockResolvedValue(undefined);
    const coldIndex = new TraceIndex(config);
    const server = await createServer({ traceIndex: coldIndex, configPath, enableStatic: false });
    try {
      await coldIndex.start();
      expect(() => coldIndex.resolveId(oldestSessionId)).toThrow(/unknown trace\/session/);

      const eventRes = await server.inject({
        method: "GET",
        url: `/api/trace/${encodeURIComponent(oldestSessionId)}/event/${encodeURIComponent(probeEventId)}`,
      });
      expect(eventRes.statusCode).toBe(200);
      expect((eventRes.json() as { event: { preview: string } }).event.preview).toContain(`msg ${oldestSessionId}`);
    } finally {
      background.mockRestore();
      coldIndex.stop();
      await server.close();
    }
  });

  it("keeps linked subagents attached under root limits and serves /api/trace/:id/subagents", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-server-subagents-"));
    const projDir = path.join(root, "-Users-dev-repo");
    const masterSid = "master-claude-sub-test";
    const otherSid = "older-claude-root";
    await mkdir(path.join(projDir, masterSid, "subagents"), { recursive: true });
    await writeFile(
      path.join(projDir, `${otherSid}.jsonl`),
      JSON.stringify({ type: "user", sessionId: otherSid, cwd: "/Users/dev/repo", timestamp: "2026-12-15T09:00:00.000Z", message: { role: "user", content: "Older root" } }) + "\n",
      "utf8",
    );
    await writeFile(
      path.join(projDir, `${masterSid}.jsonl`),
      JSON.stringify({ type: "user", sessionId: masterSid, cwd: "/Users/dev/repo", timestamp: "2026-12-15T10:00:00.000Z", message: { role: "user", content: "Master prompt" } }) + "\n",
      "utf8",
    );
    await writeFile(
      path.join(projDir, masterSid, "subagents", "agent-a1.jsonl"),
      JSON.stringify({ type: "user", isSidechain: true, agentId: "a1", sessionId: masterSid, cwd: "/Users/dev/repo", timestamp: "2026-12-15T10:01:00.000Z", message: { role: "user", content: "Subagent task" } }) + "\n",
      "utf8",
    );
    await writeFile(
      path.join(projDir, masterSid, "subagents", "agent-a1.meta.json"),
      JSON.stringify({ agentType: "Explore", description: "Explore codebase", toolUseId: "toolu_123" }),
      "utf8",
    );

    const defaults = mergeConfig();
    const disabledSources = Object.fromEntries(
      Object.entries(defaults.sources).map(([name, profile]) => [name, { ...profile, enabled: false, roots: [] }]),
    );
    const config = mergeConfig({
      sessionLogDirectories: [],
      sources: {
        ...disabledSources,
        claude_projects: { name: "claude_projects", enabled: true, roots: [root], includeGlobs: ["**/*.jsonl"], excludeGlobs: [], maxDepth: 6, agentHint: "claude" },
      },
    });
    const configPath = path.join(root, "config.toml");
    await saveConfig(config, configPath);
    const index = new TraceIndex(config);
    await index.refresh();

    const server = await createServer({ traceIndex: index, configPath, enableStatic: false });
    try {
      const limitedRes = await server.inject({ method: "GET", url: "/api/traces?limit=1" });
      expect(limitedRes.statusCode).toBe(200);
      const traces = (limitedRes.json() as { traces: Array<{ id: string; sessionId: string; parentTraceId?: string; subagentRole?: string }> }).traces;
      expect(traces).toHaveLength(2);
      const master = traces.find((t) => !t.parentTraceId)!;
      const child = traces.find((t) => t.parentTraceId === master.id)!;
      expect(master.sessionId).toBe(masterSid);
      expect(child.subagentRole).toBe("Explore");

      const subRes = await server.inject({ method: "GET", url: `/api/trace/${encodeURIComponent(master.id)}/subagents` });
      expect(subRes.statusCode).toBe(200);
      expect((subRes.json() as { subagents: Array<{ id: string }> }).subagents.map((s) => s.id)).toEqual([child.id]);
    } finally {
      await server.close();
    }
  });
});
