import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { NormalizedEvent } from "@agentlens/contracts";
import { clearAntigravitySummaryCache, getAntigravitySummaryCacheSize, inferSessionNaming, projectNameFromCwd } from "./sessionNaming.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agentlens-naming-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  clearAntigravitySummaryCache();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeEvent(overrides: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return {
    eventId: "trace:1:0",
    traceId: "trace",
    index: 1,
    offset: 0,
    timestampMs: 1_700_000_000_000,
    sessionId: "sess-1",
    eventKind: "user",
    rawType: "message",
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

describe("sessionNaming", () => {
  it("extracts Claude cwd and prefers latest ai-title/custom-title over first user prompt", () => {
    const naming = inferSessionNaming({
      agent: "claude",
      path: "/Users/rob/.claude/projects/-Users-rob-Dropbox-projects-nautilus/abc.jsonl",
      sessionId: "abc",
      events: [
        makeEvent({
          eventKind: "user",
          textBlocks: ["Check why requests return 402"],
          raw: { cwd: "/Users/rob/Dropbox/projects/nautilus" },
        }),
        makeEvent({
          index: 2,
          eventKind: "meta",
          rawType: "ai-title",
          raw: { type: "ai-title", aiTitle: "Nautilus feedback and 402 errors" },
        }),
        makeEvent({
          index: 3,
          eventKind: "meta",
          rawType: "custom-title",
          raw: { type: "custom-title", customTitle: "Nautilus billing fix" },
        }),
      ],
    });
    expect(naming).toEqual({
      cwd: "/Users/rob/Dropbox/projects/nautilus",
      projectName: "nautilus",
      title: "Nautilus billing fix",
    });
  });

  it("extracts Antigravity title and workspace from conversation_summaries.db without RAG", async () => {
    const agHome = await makeTempDir();
    const convId = "560a8cea-b3e4-49e9-a66d-b1ab614759ec";
    const transcriptDir = path.join(agHome, "brain", convId, ".system_generated", "logs");
    await mkdir(transcriptDir, { recursive: true });
    const db = new Database(path.join(agHome, "conversation_summaries.db"));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '[]'
      );
    `);
    db.prepare("INSERT INTO conversation_summaries (conversation_id, title, workspace_uris) VALUES (?, ?, ?)").run(
      convId,
      "Update Agents.md With CEST Time",
      JSON.stringify(["file:///Users/rob/Dropbox/projects/agentic-aquarium/agentic-garden"]),
    );
    db.close();

    const naming = inferSessionNaming({
      agent: "antigravity",
      path: path.join(transcriptDir, "transcript.jsonl"),
      sessionId: convId,
      events: [
        makeEvent({
          eventKind: "user",
          textBlocks: ["<USER_REQUEST>\nin agents.md add berlin time\n</USER_REQUEST>"],
        }),
      ],
    });
    expect(naming).toEqual({
      cwd: "/Users/rob/Dropbox/projects/agentic-aquarium/agentic-garden",
      projectName: "agentic-garden",
      title: "Update Agents.md With CEST Time",
    });
  });

  it("falls back cleanly to cleaned first user prompt and Codex session_meta cwd", () => {
    const naming = inferSessionNaming({
      agent: "codex",
      path: "/Users/rob/.codex/sessions/2026/12/15/rollout-1.jsonl",
      sessionId: "codex-1",
      events: [
        makeEvent({
          eventKind: "meta",
          rawType: "session_meta",
          textBlocks: ["/Users/rob/Dropbox/projects/agentlens"],
          raw: { payload: { cwd: "/Users/rob/Dropbox/projects/agentlens" } },
        }),
        makeEvent({
          index: 2,
          eventKind: "user",
          textBlocks: [
            "<system-reminder>ignore this boilerplate</system-reminder>\n<USER_REQUEST>\nFix the drawer clipping on macOS\nmore details on line 2\n</USER_REQUEST>",
          ],
        }),
      ],
    });
    expect(naming).toEqual({
      cwd: "/Users/rob/Dropbox/projects/agentlens",
      projectName: "agentlens",
      title: "Fix the drawer clipping on macOS",
    });
  });

  it("extracts Sakana project from transcript path and session-title pragma", () => {
    const naming = inferSessionNaming({
      agent: "sakana",
      path: "/Users/rob/Dropbox/projects/agentic-aquarium/agentic-garden/.sakana/sessions/s-1.jsonl",
      sessionId: "s-1",
      events: [
        makeEvent({
          eventKind: "assistant",
          textBlocks: ['Done.\n\n<!--pragma[@std/session-title] {"title":"Sync configs across hosts"}-->'],
        }),
      ],
    });
    expect(naming).toEqual({
      cwd: "/Users/rob/Dropbox/projects/agentic-aquarium/agentic-garden",
      projectName: "agentic-garden",
      title: "Sync configs across hosts",
    });
  });

  it("labels global Claude history.jsonl without inheriting its oldest project or prompt", () => {
    const naming = inferSessionNaming({
      agent: "claude",
      sourceProfile: "claude_history",
      path: "/Users/rob/.claude/history.jsonl",
      sessionId: "/Users/rob/Dropbox/2025_sakana/code/coral-code-tune",
      events: [
        makeEvent({
          eventKind: "user",
          rawType: "history_entry",
          textBlocks: ["/init"],
          raw: { display: "/init", project: "/Users/rob/Dropbox/2025_sakana/code/coral-code-tune" },
        }),
      ],
    });
    expect(naming).toEqual({ title: "Claude command history" });
  });

  it("ignores Sakana title pragmas mentioned in non-Sakana transcripts and punctuation-only titles", () => {
    const naming = inferSessionNaming({
      agent: "antigravity",
      path: "/tmp/ag/brain/conv-1/.system_generated/logs/transcript.jsonl",
      sessionId: "conv-1",
      events: [
        makeEvent({ eventKind: "user", textBlocks: ["Explain session titles"] }),
        makeEvent({
          index: 2,
          eventKind: "assistant",
          textBlocks: ['Sakana uses <!--pragma[@std/session-title] {"title":"..."}-->'],
        }),
      ],
    });
    expect(naming.title).toBe("Explain session titles");
  });

  it("labels Antigravity subagents from agent_name and SYSTEM_MESSAGE task content", async () => {
    const agHome = await makeTempDir();
    const parentId = "560a8cea-b3e4-49e9-a66d-b1ab614759ec";
    const subId = "0ea4097e-47b9-4708-abb0-ec6ac72e6d2c";
    const transcriptDir = path.join(agHome, "brain", subId, ".system_generated", "logs");
    await mkdir(transcriptDir, { recursive: true });
    const db = new Database(path.join(agHome, "conversation_summaries.db"));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '[]',
        agent_name TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT ''
      );
    `);
    db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, agent_name, parent_conversation_id) VALUES (?, ?, ?, ?, ?)",
    ).run(parentId, "Parent Task", JSON.stringify(["file:///Users/rob/Dropbox/projects/agentic-garden"]), "", "");
    db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, agent_name, parent_conversation_id) VALUES (?, ?, ?, ?, ?)",
    ).run(subId, "", JSON.stringify(["file:///Users/rob/Dropbox/projects/agentic-garden"]), "research", parentId);
    db.close();

    const naming = inferSessionNaming({
      agent: "antigravity",
      path: path.join(transcriptDir, "transcript.jsonl"),
      sessionId: subId,
      events: [
        makeEvent({
          eventKind: "system",
          rawType: "SYSTEM_MESSAGE",
          textBlocks: [
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T15:44:20Z sender=560a8cea priority=HIGH content=Review Packet (Role 4: Contracts & Coverage):\ndetails",
          ],
        }),
      ],
    });
    expect(naming).toEqual({
      cwd: "/Users/rob/Dropbox/projects/agentic-garden",
      projectName: "agentic-garden",
      title: "research · Review Packet (Role 4: Contracts & Coverage):",
    });
  });

  it("extracts latest substantive user prompt and latest tool action for multi-turn sessions", () => {
    const naming = inferSessionNaming({
      agent: "antigravity",
      path: "/tmp/ag/brain/conv-2/.system_generated/logs/transcript.jsonl",
      sessionId: "conv-2",
      events: [
        makeEvent({ index: 1, eventKind: "user", textBlocks: ["Update AGENTS.md with Berlin time"] }),
        makeEvent({ index: 2, eventKind: "user", textBlocks: ["Improve loop summaries and timeline TOC"] }),
        makeEvent({ index: 3, eventKind: "user", textBlocks: ["yes, please."] }),
        makeEvent({ index: 4, eventKind: "user", textBlocks: ["[Request interrupted by user for tool use]"] }),
        makeEvent({
          index: 5,
          eventKind: "tool_use",
          toolName: "edit_file",
          toolArgsText: JSON.stringify({ Path: "/Users/rob/Dropbox/projects/agentlens/apps/web/src/TraceTree.tsx" }),
        }),
      ],
    });
    expect(naming.title).toBe("Update AGENTS.md with Berlin time");
    expect(naming.latestUserPrompt).toBe("Improve loop summaries and timeline TOC");
    expect(naming.lastAction).toBe("Edit: TraceTree.tsx");
  });

  it("reads Claude last-prompt metadata and formats Bash command action", () => {
    const naming = inferSessionNaming({
      agent: "claude",
      path: "/Users/rob/.claude/projects/-Users-rob-nautilus/sess.jsonl",
      sessionId: "sess",
      events: [
        makeEvent({ index: 1, eventKind: "user", textBlocks: ["Check 402 errors"] }),
        makeEvent({
          index: 2,
          eventKind: "meta",
          rawType: "ai-title",
          raw: { type: "ai-title", aiTitle: "Nautilus 402 errors" },
        }),
        makeEvent({
          index: 3,
          eventKind: "meta",
          rawType: "last-prompt",
          raw: { type: "last-prompt", lastPrompt: "Add retry backoff for webhook delivery" },
        }),
        makeEvent({
          index: 4,
          eventKind: "tool_use",
          toolName: "Bash",
          toolArgsText: JSON.stringify({ command: "npm test -- --run" }),
        }),
      ],
    });
    expect(naming.title).toBe("Nautilus 402 errors");
    expect(naming.latestUserPrompt).toBe("Add retry backoff for webhook delivery");
    expect(naming.lastAction).toBe("Bash: npm test -- --run");
  });

  it("formats home directory as tilde in projectNameFromCwd", () => {
    expect(projectNameFromCwd(os.homedir())).toBe("~");
    expect(projectNameFromCwd("file:///Users/rob/Dropbox/projects/agentlens/")).toBe("agentlens");
  });

  it("bounds the Antigravity summary DB cache size", async () => {
    clearAntigravitySummaryCache();
    const baseDir = await makeTempDir();
    for (let i = 0; i < 20; i += 1) {
      const agRoot = path.join(baseDir, `ag-${i}`);
      await mkdir(path.join(agRoot, "brain", `conv-${i}`), { recursive: true });
      const dbPath = path.join(agRoot, "conversation_summaries.db");
      const db = new Database(dbPath);
      db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT);");
      db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?)").run(`conv-${i}`, `Title ${i}`, "[]");
      db.close();
      const naming = inferSessionNaming({
        agent: "antigravity",
        path: path.join(agRoot, "brain", `conv-${i}`, "transcript.jsonl"),
        sessionId: `conv-${i}`,
        events: [],
      });
      expect(naming.title).toBe(`Title ${i}`);
    }
    expect(getAntigravitySummaryCacheSize()).toBeLessThanOrEqual(16);
  });
});
