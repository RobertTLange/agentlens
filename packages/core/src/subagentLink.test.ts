import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { NormalizedEvent, TraceSummary } from "@agentlens/contracts";
import { mergeConfig } from "./config.js";
import { clearAntigravitySummaryCache } from "./sessionNaming.js";
import { inferSubagentLink, resolveParentTraceLinks } from "./subagentLink.js";
import { TraceIndex } from "./traceIndex.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agentlens-subagent-link-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  clearAntigravitySummaryCache();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeEvent(overrides: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return {
    eventId: "e-1",
    traceId: "t-1",
    index: 1,
    offset: 0,
    timestampMs: 1_000,
    sessionId: "sess-1",
    eventKind: "user",
    rawType: "user",
    role: "user",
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

function makeSummary(overrides: Partial<TraceSummary>): TraceSummary {
  return {
    id: "trace-1",
    sourceProfile: "test",
    path: "/tmp/trace.jsonl",
    agent: "claude",
    parser: "claude",
    sessionId: "sess-1",
    sizeBytes: 100,
    mtimeMs: 1_000,
    firstEventTs: 1_000,
    lastEventTs: 2_000,
    eventCount: 2,
    parseable: true,
    parseError: "",
    errorCount: 0,
    toolUseCount: 0,
    toolResultCount: 0,
    compactionCount: 0,
    lastCompactionTs: null,
    unmatchedToolUses: 0,
    unmatchedToolResults: 0,
    activityStatus: "idle",
    activityReason: "recent",
    activityBins: [],
    activityBinCount: 0,
    tokenTotals: {
      inputTokens: 0,
      cachedReadTokens: 0,
      cachedCreateTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0,
    },
    modelTokenSharesTop: [],
    modelTokenSharesEstimated: false,
    contextWindowPct: null,
    costEstimateUsd: null,
    eventKindCounts: {
      system: 0,
      assistant: 0,
      user: 0,
      tool_use: 0,
      tool_result: 0,
      reasoning: 0,
      compaction: 0,
      meta: 0,
    },
    topTools: [],
    residentTier: "hot",
    isMaterialized: true,
    ...overrides,
  };
}

describe("subagent linking", () => {
  it("extracts Claude subagent link and .meta.json role/toolUseId/description", async () => {
    const dir = await makeTempDir();
    const subDir = path.join(dir, "-Users-dev-repo", "master-uuid-1234", "subagents");
    await mkdir(subDir, { recursive: true });
    const subJsonl = path.join(subDir, "agent-abc123.jsonl");
    const subMeta = path.join(subDir, "agent-abc123.meta.json");
    await writeFile(subJsonl, "", "utf8");
    await writeFile(
      subMeta,
      JSON.stringify({
        agentType: "Explore",
        description: "Audit API endpoints",
        toolUseId: "toolu_01ParentCall",
      }),
      "utf8",
    );

    const link = inferSubagentLink({
      agent: "claude",
      path: subJsonl,
      sessionId: "master-uuid-1234",
      events: [makeEvent({ raw: { isSidechain: true, sessionId: "master-uuid-1234", agentId: "abc123" } })],
    });
    expect(link).toEqual({
      parentSessionId: "master-uuid-1234",
      subagentRole: "Explore",
      parentToolUseId: "toolu_01ParentCall",
      subagentDescription: "Audit API endpoints",
    });
  });

  it("extracts Codex, OpenCode, Cursor, and Antigravity subagent links", () => {
    expect(
      inferSubagentLink({
        agent: "codex",
        path: "/tmp/codex/rollout-child.jsonl",
        sessionId: "child-thread-2",
        events: [
          makeEvent({
            rawType: "session_meta",
            raw: {
              type: "session_meta",
              payload: {
                id: "child-thread-2",
                parent_thread_id: "master-thread-1",
                source: { subagent: { thread_spawn: { agent_role: "reviewer", tool_call_id: "call_spawn_1" } } },
              },
            },
          }),
        ],
      }),
    ).toEqual({
      parentSessionId: "master-thread-1",
      subagentRole: "reviewer",
      parentToolUseId: "call_spawn_1",
    });

    expect(
      inferSubagentLink({
        agent: "opencode",
        path: "/tmp/opencode/storage/session/proj/ses_child.json",
        sessionId: "ses_child",
        events: [makeEvent({ raw: { id: "ses_child", parentID: "ses_master" } })],
      }),
    ).toEqual({
      parentSessionId: "ses_master",
      subagentRole: "subagent",
    });

    expect(
      inferSubagentLink({
        agent: "cursor",
        path: "/tmp/cursor/projects/repo/agent-transcripts/parent-1/subagents/sub-1.jsonl",
        sessionId: "sub-1",
        events: [],
      }),
    ).toEqual({
      parentSessionId: "parent-1",
      subagentRole: "subagent",
    });

    expect(
      inferSubagentLink({
        agent: "antigravity",
        path: "/tmp/ag/brain/conv-child/transcript.jsonl",
        sessionId: "conv-child",
        events: [],
        antigravityParentId: "conv-master",
        antigravityAgentName: "research",
      }),
    ).toEqual({
      parentSessionId: "conv-master",
      subagentRole: "research",
    });
  });

  it("resolves parentTraceId across multi-level trees and prevents cycles", () => {
    const master = makeSummary({
      id: "t-master",
      agent: "claude",
      sessionId: "sess-master",
      path: "/proj/sess-master.jsonl",
    });
    const childA = makeSummary({
      id: "t-child-a",
      agent: "claude",
      sessionId: "sess-master",
      parentSessionId: "sess-master",
      path: "/proj/sess-master/subagents/agent-a.jsonl",
    });
    const childB = makeSummary({
      id: "t-child-b",
      agent: "claude",
      sessionId: "sess-master",
      parentSessionId: "sess-master",
      path: "/proj/sess-master/subagents/agent-b.jsonl",
    });
    const agRoot = makeSummary({ id: "ag-0", agent: "antigravity", sessionId: "c-0", path: "/ag/brain/c-0/transcript.jsonl" });
    const agL1 = makeSummary({ id: "ag-1", agent: "antigravity", sessionId: "c-1", parentSessionId: "c-0", path: "/ag/brain/c-1/transcript.jsonl" });
    const agL2 = makeSummary({ id: "ag-2", agent: "antigravity", sessionId: "c-2", parentSessionId: "c-1", path: "/ag/brain/c-2/transcript.jsonl" });
    const cyc1 = makeSummary({ id: "cyc-1", agent: "codex", sessionId: "x-1", parentSessionId: "x-2" });
    const cyc2 = makeSummary({ id: "cyc-2", agent: "codex", sessionId: "x-2", parentSessionId: "x-1" });

    const links = resolveParentTraceLinks([master, childA, childB, agRoot, agL1, agL2, cyc1, cyc2]);
    expect(links.get("t-child-a")).toBe("t-master");
    expect(links.get("t-child-b")).toBe("t-master");
    expect(links.get("t-master")).toBeUndefined();
    expect(links.get("ag-1")).toBe("ag-0");
    expect(links.get("ag-2")).toBe("ag-1");
    expect(links.get("cyc-1")).toBeUndefined();
    expect(links.get("cyc-2")).toBeUndefined();
  });

  it("links Claude and Antigravity subagents end-to-end inside TraceIndex", async () => {
    const dir = await makeTempDir();
    const claudeProj = path.join(dir, "claude", "-Users-dev-demo");
    const masterSid = "claude-master-001";
    const subDir = path.join(claudeProj, masterSid, "subagents");
    await mkdir(subDir, { recursive: true });
    await writeFile(
      path.join(claudeProj, `${masterSid}.jsonl`),
      [
        JSON.stringify({ type: "user", sessionId: masterSid, cwd: "/Users/dev/demo", timestamp: "2026-12-15T10:00:00.000Z", message: { role: "user", content: "Run full audit" } }),
        JSON.stringify({ type: "assistant", sessionId: masterSid, cwd: "/Users/dev/demo", timestamp: "2026-12-15T10:00:05.000Z", message: { id: "m1", role: "assistant", model: "claude-opus-4-6", content: [{ type: "tool_use", id: "toolu_sub_1", name: "Agent", input: { description: "Check security", subagent_type: "Explore" } }] } }),
      ].join("\n") + "\n",
      "utf8",
    );
    await writeFile(
      path.join(subDir, "agent-sec1.jsonl"),
      JSON.stringify({ type: "user", isSidechain: true, agentId: "sec1", sessionId: masterSid, cwd: "/Users/dev/demo", timestamp: "2026-12-15T10:00:06.000Z", message: { role: "user", content: "Check auth boundaries" } }) + "\n",
      "utf8",
    );
    await writeFile(
      path.join(subDir, "agent-sec1.meta.json"),
      JSON.stringify({ agentType: "Explore", description: "Check security", toolUseId: "toolu_sub_1" }),
      "utf8",
    );

    const agRoot = path.join(dir, "antigravity");
    await mkdir(path.join(agRoot, "brain", "ag-master", ".system_generated", "logs"), { recursive: true });
    await mkdir(path.join(agRoot, "brain", "ag-child", ".system_generated", "logs"), { recursive: true });
    const db = new Database(path.join(agRoot, "conversation_summaries.db"));
    db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, agent_name TEXT, parent_conversation_id TEXT);");
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run("ag-master", "Master Task", "[]", "", "");
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run("ag-child", "", "[]", "research", "ag-master");
    db.close();
    await writeFile(
      path.join(agRoot, "brain", "ag-master", ".system_generated", "logs", "transcript.jsonl"),
      JSON.stringify({ timestamp: "2026-12-15T11:00:00.000Z", type: "USER_INPUT", content: "Research docs" }) + "\n",
      "utf8",
    );
    await writeFile(
      path.join(agRoot, "brain", "ag-child", ".system_generated", "logs", "transcript.jsonl"),
      JSON.stringify({ timestamp: "2026-12-15T11:00:02.000Z", type: "SYSTEM_MESSAGE", content: "[Message] content=Inspect API" }) + "\n",
      "utf8",
    );

    const config = mergeConfig({
      sessionLogDirectories: [],
      sources: {
        claude_projects: { name: "claude_projects", enabled: true, roots: [path.join(dir, "claude")], includeGlobs: ["**/*.jsonl"], excludeGlobs: [], maxDepth: 6, agentHint: "claude" },
        antigravity_brain: { name: "antigravity_brain", enabled: true, roots: [path.join(agRoot, "brain")], includeGlobs: ["**/transcript.jsonl"], excludeGlobs: [], maxDepth: 6, agentHint: "antigravity" },
      },
    });
    const index = new TraceIndex(config);
    await index.refresh();

    const summaries = index.getSummaries();
    const claudeMaster = summaries.find((s) => s.agent === "claude" && !s.parentTraceId)!;
    const claudeChild = summaries.find((s) => s.agent === "claude" && s.parentTraceId === claudeMaster.id)!;
    expect(claudeChild).toBeTruthy();
    expect(claudeChild.subagentRole).toBe("Explore");
    expect(claudeChild.parentToolUseId).toBe("toolu_sub_1");
    expect(claudeChild.title).toBe("Check security");
    expect(index.getSubagents(claudeMaster.id).map((s) => s.id)).toEqual([claudeChild.id]);

    const agMasterSummary = summaries.find((s) => s.agent === "antigravity" && s.sessionId === "ag-master")!;
    const agChildSummary = summaries.find((s) => s.agent === "antigravity" && s.sessionId === "ag-child")!;
    expect(agChildSummary.parentTraceId).toBe(agMasterSummary.id);
    expect(agChildSummary.subagentRole).toBe("research");
    expect(index.getSubagents(agMasterSummary.id).map((s) => s.id)).toEqual([agChildSummary.id]);
  });
});
