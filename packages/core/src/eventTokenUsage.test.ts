import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { mergeConfig } from "./config.js";
import { attachEventTokenUsage, deriveSessionMetrics } from "./metrics.js";
import { makeEvent } from "./parsers/common.js";
import { redactEvents, redactText } from "./redaction.js";
import { TraceIndex } from "./traceIndex.js";

describe("event token usage", () => {
  it("uses cumulative differences when last-response usage is absent and does not mislabel an initial cumulative total", () => {
    const events = [100, 100, 150].map((total, index) => makeEvent({ traceId: "trace", index, offset: index, timestampMs: 1000 + index, eventKind: "meta", rawType: "event_msg", raw: {
      type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: total - 20, output_tokens: 20, total_tokens: total } } },
    } }));
    const points = deriveSessionMetrics(events, "codex", mergeConfig()).usagePoints;
    const measured = attachEventTokenUsage(events, points);
    expect(measured.map(event => event.consumedTokens)).toEqual([undefined, undefined, 50]);
    expect(measured[2]?.modelUsage).toMatchObject({ inputTokens: 50, outputTokens: 0, costUsd: null });
  });

  it("leaves tool text and encrypted reasoning without estimated token consumption", () => {
    const tool = makeEvent({ traceId: "trace", index: 1, offset: 1, eventKind: "tool_result", rawType: "function_call_output", textBlocks: ["truncated"], raw: { payload: { output: "x".repeat(1200) } } });
    const measured = attachEventTokenUsage([tool], [])[0];
    expect(measured).toEqual(tool);
    expect(measured?.consumedTokens).toBeUndefined();
    const reasoning = makeEvent({ traceId: "trace", index: 2, offset: 2, eventKind: "reasoning", rawType: "reasoning", textBlocks: ["[]"], raw: { payload: { encrypted_content: "hidden" } } });
    expect(attachEventTokenUsage([reasoning], [])[0]?.modelUsage).toBeUndefined();
  });

  it("exposes last-response usage as its own visible model-call checkpoint", () => {
    const events = [
      makeEvent({ traceId: "trace", index: 1, offset: 1, timestampMs: 1000, eventKind: "user", rawType: "message" }),
      makeEvent({ traceId: "trace", index: 2, offset: 2, timestampMs: 2000, eventKind: "meta", rawType: "event_msg", raw: {
        type: "event_msg", payload: { type: "token_count", info: {
          total_token_usage: { total_tokens: 10000 }, last_token_usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
        } },
      } }),
    ];
    const points = deriveSessionMetrics(events, "codex", mergeConfig()).usagePoints;
    expect(points[0]?.eventId).toBe(events[1]?.eventId);
    expect(attachEventTokenUsage(events, points)[0]?.consumedTokens).toBeUndefined();
    expect(attachEventTokenUsage(events, points)[1]?.consumedTokens).toBe(120);
    expect(attachEventTokenUsage(events, points)[1]?.eventKind).toBe("meta");
    expect(attachEventTokenUsage(events, points)[1]?.modelUsage).toMatchObject({ inputTokens: 100, outputTokens: 20, totalTokens: 120, costUsd: null });
    expect(attachEventTokenUsage(redactEvents(events, mergeConfig().redaction), points)[1]?.modelUsage?.totalTokens).toBe(120);
    expect(events[0]?.consumedTokens).toBeUndefined();
    const repeated = { ...events[1]!, eventId: "repeated", index: 3, raw: structuredClone(events[1]!.raw) };
    const repeatedEvents = [...events, repeated];
    const repeatedPoints = deriveSessionMetrics(repeatedEvents, "codex", mergeConfig()).usagePoints;
    expect(attachEventTokenUsage(repeatedEvents, repeatedPoints).map(event => event.consumedTokens)).toEqual([undefined, 120, undefined]);
  });

  it("does not duplicate Claude message usage across normalized blocks", () => {
    const raw = { type: "assistant", message: { id: "message-id", model: "model", usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 20 } } };
    const events = [1, 2].map(index => makeEvent({ traceId: "trace", index, offset: index, timestampMs: 1000, eventKind: "assistant", rawType: "assistant", raw }));
    const points = deriveSessionMetrics(events, "claude", mergeConfig()).usagePoints;
    const measured = attachEventTokenUsage(events, points);
    expect(measured.map(event => event.consumedTokens)).toEqual([170, undefined]);
    expect(measured[0]?.modelUsage).toMatchObject({ inputTokens: 150, cachedInputTokens: 50, outputTokens: 20 });
  });

  it("keeps unavailable token usage unknown and does not assign orphan metadata to another trace", () => {
    const event = makeEvent({ traceId: "trace", index: 1, offset: 1, eventKind: "meta", rawType: "event_msg" });
    expect(attachEventTokenUsage([event], [])[0]?.consumedTokens).toBeUndefined();
  });

  it("keeps includeMeta: false free of meta usage checkpoints unless includeUsage: true is requested", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "agentlens-usage-meta-"));
    const tracePath = path.join(dir, "rollout-2026-01-01-test.jsonl");
    await writeFile(
      tracePath,
      [
        JSON.stringify({ timestamp: "2026-01-01T00:00:01.000Z", type: "event_msg", payload: { type: "user_message", message: "hi" } }),
        JSON.stringify({ timestamp: "2026-01-01T00:00:02.000Z", type: "event_msg", payload: { type: "agent_message", message: "hello" } }),
        JSON.stringify({
          timestamp: "2026-01-01T00:00:03.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 10, total_tokens: 110 } },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const config = mergeConfig({
      sessionLogDirectories: [],
      sources: {
        codex_test: { name: "codex_test", enabled: true, roots: [dir], includeGlobs: ["*.jsonl"], excludeGlobs: [], maxDepth: 1, agentHint: "codex" },
      },
    });
    const index = new TraceIndex(config);
    await index.refresh();
    const id = index.getSummaries()[0]!.id;

    const withoutMeta = index.getTracePage(id, { includeMeta: false, eventPayload: "compact" });
    expect(withoutMeta.events.some((e) => e.eventKind === "meta")).toBe(false);
    expect(withoutMeta.events.some((e) => e.modelUsage)).toBe(false);

    const withUsage = index.getTracePage(id, { includeMeta: false, includeUsage: true, eventPayload: "compact" });
    const usageRow = withUsage.events.find((e) => e.modelUsage);
    expect(usageRow?.eventKind).toBe("meta");
    expect(usageRow?.modelUsage?.totalTokens).toBe(110);
    expect(index.getTraceEvent(id, usageRow!.eventId, { includeMeta: false, includeUsage: true }).modelUsage?.totalTokens).toBe(110);
    expect(() => index.getTraceEvent(id, usageRow!.eventId, { includeMeta: false })).toThrow(/unknown trace event/);
  });

  it("carries forward lastKnownModel on Antigravity checkpoint rows lacking model so session cost is preserved", () => {
    const config = mergeConfig();
    const events = [
      makeEvent({
        traceId: "ag-trace",
        index: 1,
        offset: 1,
        eventKind: "assistant",
        rawType: "PLANNER_RESPONSE",
        raw: { type: "PLANNER_RESPONSE", model: "gemini-2.5-pro", input_tokens: 1_000, cache_read_tokens: 5_000, output_tokens: 200 },
      }),
      makeEvent({
        traceId: "ag-trace",
        index: 2,
        offset: 2,
        eventKind: "meta",
        rawType: "CHECKPOINT",
        raw: { type: "CHECKPOINT", model: null, input_tokens: 500, cache_read_tokens: 10_000, output_tokens: 100 },
      }),
    ];
    const metrics = deriveSessionMetrics(events, "antigravity", config);
    expect(metrics.costEstimateUsd).not.toBeNull();
    expect(metrics.costEstimateUsd!).toBeGreaterThan(0);
    expect(metrics.modelTokenSharesTop.map((row) => row.model)).toEqual(["gemini-2.5-pro"]);
  });

  it("includes Codex reasoning_output_tokens in modelUsage.outputTokens without double counting", () => {
    const separateReasoning = [
      makeEvent({
        traceId: "codex-separate",
        index: 1,
        offset: 1,
        timestampMs: 1000,
        eventKind: "meta",
        rawType: "event_msg",
        raw: {
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 100, output_tokens: 20, reasoning_output_tokens: 30, total_tokens: 150 },
              total_token_usage: { input_tokens: 100, output_tokens: 20, reasoning_output_tokens: 30, total_tokens: 150 },
            },
          },
        },
      }),
    ];
    const separatePoints = deriveSessionMetrics(separateReasoning, "codex", mergeConfig()).usagePoints;
    expect(attachEventTokenUsage(separateReasoning, separatePoints)[0]?.modelUsage).toMatchObject({
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
    });

    const inclusiveReasoning = [
      makeEvent({
        traceId: "codex-inclusive",
        index: 1,
        offset: 1,
        timestampMs: 1000,
        eventKind: "meta",
        rawType: "event_msg",
        raw: {
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 100, output_tokens: 50, reasoning_output_tokens: 30, total_tokens: 150 },
              total_token_usage: { input_tokens: 100, output_tokens: 50, reasoning_output_tokens: 30, total_tokens: 150 },
            },
          },
        },
      }),
    ];
    const inclusivePoints = deriveSessionMetrics(inclusiveReasoning, "codex", mergeConfig()).usagePoints;
    expect(attachEventTokenUsage(inclusiveReasoning, inclusivePoints)[0]?.modelUsage).toMatchObject({
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
    });
  });

  it("redacts inline secret assignments, auth headers, and summary cwd/projectName", async () => {
    const config = mergeConfig();
    expect(redactText("curl -H 'Authorization: Bearer my-secret-jwt' API_KEY=plain123 --token=abc", config.redaction)).toBe(
      "curl -H 'Authorization: Bearer [REDACTED]' API_KEY=[REDACTED] --token=[REDACTED]",
    );
    expect(redactText('{"api_key":"secret-val","model":"gpt-5"}', config.redaction)).toBe(
      '{"api_key":"[REDACTED]","model":"gpt-5"}',
    );
    expect(redactText("token count: 120 tokens used", config.redaction)).toBe("token count: 120 tokens used");

    const dir = await mkdtemp(path.join(os.tmpdir(), "agentlens-redact-cwd-"));
    const tracePath = path.join(dir, "rollout-2026-01-01-redact.jsonl");
    await writeFile(
      tracePath,
      `${JSON.stringify({
        timestamp: "2026-01-01T00:00:01.000Z",
        type: "session_meta",
        payload: { id: "sess-cwd-redact", cwd: "/tmp/projects/sk-supersecret123" },
      })}\n`,
      "utf8",
    );
    const indexConfig = mergeConfig({
      sessionLogDirectories: [],
      sources: {
        codex_test: { name: "codex_test", enabled: true, roots: [dir], includeGlobs: ["*.jsonl"], excludeGlobs: [], maxDepth: 1, agentHint: "codex" },
      },
    });
    const index = new TraceIndex(indexConfig);
    await index.refresh();
    const summary = index.getSummaries()[0]!;
    expect(summary.cwd).toBe("/tmp/projects/[REDACTED]");
    expect(summary.projectName).toBe("[REDACTED]");
  });
});
