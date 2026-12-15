import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { mergeConfig } from "../config.js";
import type { DiscoveredTraceFile } from "../discovery.js";
import { deriveSessionMetrics } from "../metrics.js";
import { clearSakanaStoreCache, sakanaTranscriptPath } from "../sakanaStore.js";
import { SakanaParser } from "./sakana.js";

function makeFile(filePath: string, sakanaHome?: string): DiscoveredTraceFile {
  return {
    id: "trace-sakana-1",
    path: filePath,
    sourceProfile: "session_log",
    agentHint: "sakana",
    parserHint: "sakana",
    ...(sakanaHome ? { sakanaHome } : {}),
    sizeBytes: 1024,
    mtimeMs: 1_797_326_624_711,
    ino: 1,
    dev: 1,
  };
}

function seedSakanaDb(sakanaHome: string, id: string, project: string, model: string): void {
  const db = new Database(path.join(sakanaHome, "sessions.db"));
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id               TEXT PRIMARY KEY,
      project          TEXT NOT NULL,
      ui_kind          TEXT,
      title            TEXT NOT NULL DEFAULT '',
      name             TEXT,
      model            TEXT NOT NULL DEFAULT '',
      reasoning_effort TEXT NOT NULL DEFAULT '',
      turns            INTEGER NOT NULL DEFAULT 0,
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL,
      name_is_manual   INTEGER NOT NULL DEFAULT 0
    );
  `);
  db.prepare(
    `INSERT OR REPLACE INTO sessions (id, project, ui_kind, title, name, model, reasoning_effort, turns, created_at, updated_at)
     VALUES (?, ?, 'cli', 'hi', 'Demo', ?, 'high', 2, 1797326612537, 1797326624711)`,
  ).run(id, project, model);
  db.close();
}

describe("SakanaParser and metrics", () => {
  afterEach(() => {
    clearSakanaStoreCache();
  });

  it("parses all Sakana Code transcript record types and normalizes tools", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-sakana-parse-"));
    const sakanaHome = path.join(root, ".sakana");
    const project = path.join(root, "repo");
    const sessionId = "1797326612537-ca301fd0";
    await mkdir(sakanaHome, { recursive: true });
    await mkdir(path.join(project, ".sakana", "sessions"), { recursive: true });
    seedSakanaDb(sakanaHome, sessionId, project, "fugu-max");

    const transcriptPath = sakanaTranscriptPath(project, sessionId);
    const jsonl = [
      JSON.stringify({ type: "message", ts: 1_797_326_612_537, role: "system", content: "You are SakanaCode." }),
      JSON.stringify({
        type: "message",
        ts: 1_797_326_612_600,
        role: "user",
        content: "Check tests and fix failures",
      }),
      JSON.stringify({
        type: "message",
        ts: 1_797_326_612_700,
        role: "user",
        content: "",
        attachments: [{ name: "shot.png", mime: "image/png", size: 123, sha256: "abc" }],
      }),
      JSON.stringify({
        type: "message",
        ts: 1_797_326_612_800,
        role: "user",
        author: "researcher",
        content: "Found root cause in parser",
      }),
      JSON.stringify({
        type: "message",
        ts: 1_797_326_613_000,
        role: "assistant",
        content: "Running tests now.",
        response_items: [
          {
            id: "rs_1",
            type: "reasoning",
            summary: [{ type: "summary_text", text: "Need to inspect test suite first." }],
          },
          {
            id: "ws_1",
            type: "web_search_call",
            status: "completed",
            action: { type: "search", query: "vitest mock" },
          },
        ],
        tool_calls: [
          {
            id: "call_bash",
            type: "function",
            function: { name: "bash", arguments: '{"cmd":"npm test"}' },
          },
          {
            id: "call_skill",
            type: "function",
            function: { name: "read_skill", arguments: '{"id":"clean-code"}' },
          },
        ],
      }),
      JSON.stringify({
        type: "message",
        ts: 1_797_326_613_500,
        role: "tool",
        tool_call_id: "call_bash",
        content: "FAIL src/app.test.ts",
        exit_code: 1,
      }),
      JSON.stringify({
        type: "message",
        ts: 1_797_326_613_600,
        role: "tool",
        tool_call_id: "call_skill",
        content: "Skill body",
        exit_code: 0,
      }),
      JSON.stringify({
        type: "middleware",
        ts: 1_797_326_613_700,
        turn_id: "turn-1",
        call_id: "call_bash",
        point: "tool.after_execute",
        applied: [{ module_id: "@std/output-limit", action: "tool.result.rewrite" }],
        rejected: [],
      }),
      JSON.stringify({
        type: "compaction",
        ts: 1_797_326_614_000,
        summary: "Condensed earlier output.",
        replacement: [{ role: "system", content: "You are SakanaCode." }],
        reason: "tokens",
        tokens_before: 180_000,
        tokens_after: 12_000,
        compaction_version: 1,
      }),
      JSON.stringify({
        type: "message",
        ts: 1_797_326_614_500,
        role: "assistant",
        content: 'All fixed.\n\n<!--pragma[@std/session-title] {"title":"Fix tests"}-->',
        response_id: "resp_1",
      }),
      JSON.stringify({
        type: "token_usage",
        ts: 1_797_326_614_600,
        context_tokens: 150_000,
        context_window: 1_000_000,
        compact_limit: 850_000,
        last_output_tokens: 1_200,
        total_input_tokens: 300_000,
        total_output_tokens: 10_000,
        total_cached_input_tokens: 100_000,
      }),
      JSON.stringify({
        type: "turn_failed",
        ts: 1_797_326_615_000,
        turn_id: "turn-2",
        message: "rate limited",
        error_code: "llm.http.429",
        params: { status: 429 },
      }),
      JSON.stringify({ type: "queue", ts: 1_797_326_615_100, pending: [] }),
      JSON.stringify({ type: "accepted", ts: 1_797_326_615_200, client_message_id: "c-1" }),
    ].join("\n");

    const parser = new SakanaParser();
    const file = makeFile(transcriptPath, sakanaHome);
    expect(parser.canParse(file, jsonl)).toBeGreaterThanOrEqual(0.8);
    expect(parser.canParse(makeFile(transcriptPath.replace(/\.jsonl$/, ".events.jsonl")), jsonl)).toBe(0);

    const parsed = parser.parse(file, jsonl);
    expect(parsed.agent).toBe("sakana");
    expect(parsed.parser).toBe("sakana");
    expect(parsed.sessionId).toBe(sessionId);
    expect(parsed.parseError).toBe("");

    expect(parsed.events.some((e) => e.eventKind === "system")).toBe(true);
    expect(parsed.events.filter((e) => e.eventKind === "user")).toHaveLength(2);
    expect(parsed.events.find((e) => e.rawType === "sub_agent_report")?.eventKind).toBe("meta");
    expect(parsed.events.find((e) => e.eventKind === "reasoning")?.textBlocks[0]).toContain("Need to inspect test suite first.");
    expect(parsed.events.find((e) => e.rawType === "web_search_call")?.toolType).toBe("web:search");
    expect(parsed.events.find((e) => e.rawType === "web_search_result")?.eventKind).toBe("tool_result");

    const bashCall = parsed.events.find((e) => e.eventKind === "tool_use" && e.toolName === "bash");
    const bashResult = parsed.events.find((e) => e.eventKind === "tool_result" && e.toolCallId === "call_bash");
    expect(bashCall?.toolType).toBe("bash");
    expect(bashResult?.toolName).toBe("bash");
    expect(bashResult?.hasError).toBe(true);

    const skillCall = parsed.events.find((e) => e.eventKind === "tool_use" && e.toolName === "read_skill");
    expect(skillCall?.toolType).toBe("skill");

    expect(parsed.events.find((e) => e.eventKind === "compaction")?.textBlocks).toEqual(["Condensed earlier output."]);
    expect(parsed.events.find((e) => e.rawType === "sakana_assistant")?.textBlocks).toEqual(["All fixed."]);
    expect(parsed.events.find((e) => e.rawType === "turn_failed")?.hasError).toBe(true);
    expect(parsed.events.find((e) => e.rawType === "token_usage")?.raw._sakanaModel).toBe("fugu-max");

    // Verify metrics & pricing from enriched token_usage.
    const config = mergeConfig();
    const metrics = deriveSessionMetrics(parsed.events, "sakana", config);
    // 300k total input with 100k cached -> 200k billable input + 100k cached read + 10k output.
    expect(metrics.tokenTotals).toEqual({
      inputTokens: 200_000,
      cachedReadTokens: 100_000,
      cachedCreateTokens: 0,
      outputTokens: 10_000,
      reasoningOutputTokens: 0,
      totalTokens: 310_000,
    });
    expect(metrics.contextWindowPct).toBeCloseTo(15, 5);
    expect(metrics.modelTokenSharesTop[0]?.model).toBe("fugu-max");
    // fugu-max: 0.2M * $1.00 + 0.1M * $0.10 + 0.01M * $4.50 = $0.20 + $0.01 + $0.045 = $0.255
    expect(metrics.costEstimateUsd).toBeCloseTo(0.255, 6);
  });

  it("accumulates multi-turn deltas and handles cumulative counter resets across resumed runs", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-sakana-resume-"));
    const sakanaHome = path.join(root, ".sakana");
    const project = path.join(root, "repo");
    const sessionId = "1797326619000-11223344";
    await mkdir(sakanaHome, { recursive: true });
    await mkdir(path.join(project, ".sakana", "sessions"), { recursive: true });
    seedSakanaDb(sakanaHome, sessionId, project, "fugu-max-v1.0");

    const transcriptPath = sakanaTranscriptPath(project, sessionId);
    const jsonl = [
      // Run 1, turn 1: 100k in (40k cached), 5k out
      JSON.stringify({
        type: "token_usage",
        ts: 1_797_326_619_100,
        context_tokens: 100_000,
        context_window: 1_000_000,
        total_input_tokens: 100_000,
        total_output_tokens: 5_000,
        total_cached_input_tokens: 40_000,
      }),
      // Run 1, turn 2 (cumulative): +150k in (+80k cached), +10k out
      JSON.stringify({
        type: "token_usage",
        ts: 1_797_326_619_200,
        context_tokens: 200_000,
        context_window: 1_000_000,
        total_input_tokens: 250_000,
        total_output_tokens: 15_000,
        total_cached_input_tokens: 120_000,
      }),
      // Run 2 (resumed process, counter reset to 0): +50k in (+30k cached), +5k out
      JSON.stringify({
        type: "token_usage",
        ts: 1_797_326_619_500,
        context_tokens: 250_000,
        context_window: 1_000_000,
        total_input_tokens: 50_000,
        total_output_tokens: 5_000,
        total_cached_input_tokens: 30_000,
      }),
    ].join("\n");

    const parser = new SakanaParser();
    const parsed = parser.parse(makeFile(transcriptPath, sakanaHome), jsonl);
    const metrics = deriveSessionMetrics(parsed.events, "sakana", mergeConfig());

    // Total across both runs: 300k input (150k cached, 150k billable), 20k output
    expect(metrics.tokenTotals).toEqual({
      inputTokens: 150_000,
      cachedReadTokens: 150_000,
      cachedCreateTokens: 0,
      outputTokens: 20_000,
      reasoningOutputTokens: 0,
      totalTokens: 320_000,
    });
    expect(metrics.contextWindowPct).toBeCloseTo(25, 5);
    expect(metrics.usagePoints).toHaveLength(3);
    // fugu-max-v1.0: 0.15M * $2.00 + 0.15M * $0.25 + 0.02M * $6.00 = $0.30 + $0.0375 + $0.12 = $0.4575
    expect(metrics.costEstimateUsd).toBeCloseTo(0.4575, 6);
  });

  it("strips untrusted _sakana* fields, handles pragma cleaning linearly, and covers metrics edge cases", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-sakana-edge-"));
    const sakanaHome = path.join(root, ".sakana");
    const project = path.join(root, "repo");
    const sessionId = "1797326699000-edge0001";
    await mkdir(sakanaHome, { recursive: true });
    await mkdir(path.join(project, ".sakana", "sessions"), { recursive: true });

    const transcriptPath = sakanaTranscriptPath(project, sessionId);
    const longNewlines = `${"\n".repeat(60_000)}Done`;
    const jsonl = [
      JSON.stringify({
        type: "message",
        ts: 1_797_326_699_100,
        role: "assistant",
        content: longNewlines,
        _sakanaProject: "/spoofed/project",
        _sakanaModel: "spoofed-model",
      }),
      JSON.stringify({
        type: "message",
        ts: 1_797_326_699_200,
        role: "assistant",
        content: 'Part A\n\n<!--pragma[@std/session-title] {"title":"One"}-->\nPart B',
      }),
    ].join("\n");

    const parser = new SakanaParser();
    const startMs = Date.now();
    const parsed = parser.parse(makeFile(transcriptPath, sakanaHome), jsonl);
    expect(Date.now() - startMs).toBeLessThan(1_000);

    expect(parsed.events[0]?.textBlocks).toEqual(["Done"]);
    expect(parsed.events[0]?.raw._sakanaProject).toBeUndefined();
    expect(parsed.events[0]?.raw._sakanaModel).toBeUndefined();
    expect(parsed.events[1]?.textBlocks).toEqual(["Part APart B"]);

    // No token_usage rows -> costEstimateUsd is null.
    const config = mergeConfig();
    const noUsageMetrics = deriveSessionMetrics(parsed.events, "sakana", config);
    expect(noUsageMetrics.costEstimateUsd).toBeNull();
    expect(noUsageMetrics.contextWindowPct).toBeNull();

    // Unknown model & missing context_window + clamped cached > input.
    const unknownUsageJsonl = JSON.stringify({
      type: "token_usage",
      ts: 1_797_326_699_300,
      context_tokens: 50_000,
      total_input_tokens: 10_000,
      total_output_tokens: 2_000,
      total_cached_input_tokens: 25_000,
      _sakanaModel: "spoofed-model",
    });
    const unknownParsed = parser.parse(makeFile(transcriptPath, sakanaHome), unknownUsageJsonl);
    const unknownMetrics = deriveSessionMetrics(unknownParsed.events, "sakana", config);
    expect(unknownMetrics.modelTokenSharesTop[0]?.model).toBe("<unknown>");
    expect(unknownMetrics.costEstimateUsd).toBeNull();
    expect(unknownMetrics.tokenTotals.cachedReadTokens).toBe(10_000);
    expect(unknownMetrics.tokenTotals.inputTokens).toBe(0);

    // Known model without context_window falls back to configured Fugu 1M context window.
    seedSakanaDb(sakanaHome, sessionId, project, "fugu-max");
    clearSakanaStoreCache();
    const knownParsed = parser.parse(makeFile(transcriptPath, sakanaHome), unknownUsageJsonl);
    const knownMetrics = deriveSessionMetrics(knownParsed.events, "sakana", config);
    expect(knownMetrics.contextWindowPct).toBeCloseTo(5, 5);
    expect(knownMetrics.costEstimateUsd).not.toBeNull();
  });
});
