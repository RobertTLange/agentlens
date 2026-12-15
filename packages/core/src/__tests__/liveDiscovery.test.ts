import { appendFile, mkdtemp, mkdir, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import type { AppConfig, SessionLogDirectoryConfig } from "@agentlens/contracts";
import { describe, expect, it, vi } from "vitest";
import { mergeConfig } from "../config.js";
import { discoverTraceFiles } from "../discovery.js";
import { TraceIndex } from "../traceIndex.js";
import {
  createTraceWatcher,
  defaultTraceWatchStrategy,
  dropNestedRoots,
  isTraceCandidatePath,
  type TraceWatchStrategy,
} from "../traceWatcher.js";

const CONVERSATION_ID = "c3fa9a43-e2c4-440f-b3fe-865cfd625c0e";
const ANTIGRAVITY_ROW = JSON.stringify({
  step_index: 0,
  source: "USER_EXPLICIT",
  type: "USER_INPUT",
  status: "DONE",
  created_at: "2026-12-04T11:34:19Z",
  content: "hi there",
});
// Recursive watching is what macOS runs; elsewhere it is not the default and stays untested.
const STRATEGIES: TraceWatchStrategy[] = process.platform === "darwin" ? ["recursive", "per-directory"] : ["per-directory"];

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function sessionLogConfig(sessionLogDirectories: SessionLogDirectoryConfig[]): AppConfig {
  const defaults = mergeConfig();
  const sources = Object.fromEntries(
    Object.entries(defaults.sources).map(([name, profile]) => [name, { ...profile, enabled: false, roots: [] }]),
  );
  return mergeConfig({
    scan: { ...defaults.scan, intervalMinMs: 60, intervalMaxMs: 200, fullRescanIntervalMs: 600_000, batchDebounceMs: 40 },
    sessionLogDirectories,
    sources,
  });
}

async function writeAntigravitySession(antigravityHome: string, conversationId: string): Promise<string> {
  const logsDir = path.join(antigravityHome, "brain", conversationId, ".system_generated", "logs");
  await mkdir(logsDir, { recursive: true });
  await writeFile(path.join(logsDir, "transcript.jsonl"), `${ANTIGRAVITY_ROW}\n`, "utf8");
  await writeFile(path.join(logsDir, "transcript_full.jsonl"), `${ANTIGRAVITY_ROW}\n`, "utf8");
  return path.join(logsDir, "transcript.jsonl");
}

async function waitForSummary(index: TraceIndex, sessionId: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const summary = index.getSummaries().find((item) => item.path.includes(sessionId));
    if (summary || Date.now() >= deadline) return summary;
    await sleep(25);
  }
}

describe.each(STRATEGIES)("live antigravity sessions (%s watching)", (watchStrategy) => {
  it("indexes a session started while running as antigravity, inside a gemini home", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-live-"));
    const geminiHome = path.join(root, ".gemini");
    const antigravityHome = path.join(geminiHome, "antigravity-cli");
    await mkdir(path.join(antigravityHome, "brain"), { recursive: true });
    await mkdir(path.join(geminiHome, "tmp"), { recursive: true });

    const index = new TraceIndex(
      sessionLogConfig([
        { directory: geminiHome, logType: "gemini" },
        { directory: antigravityHome, logType: "antigravity" },
      ]),
      { watchStrategy },
    );
    await index.start();
    try {
      await sleep(200);
      await writeFile(path.join(antigravityHome, "history.jsonl"), `${JSON.stringify({ display: "hi there" })}\n`, "utf8");
      await writeAntigravitySession(antigravityHome, CONVERSATION_ID);

      const summary = await waitForSummary(index, CONVERSATION_ID);
      expect(summary?.agent).toBe("antigravity");
      expect(summary?.parser).toBe("antigravity");
      expect(summary?.sessionId).toBe(CONVERSATION_ID);
      // Antigravity's prompt history is not a Gemini session.
      await sleep(300);
      expect(index.getSummaries().map((item) => path.basename(item.path))).toEqual(["transcript.jsonl"]);
    } finally {
      index.stop();
    }
  });
});

describe("live session discovery", () => {
  it("indexes a session whose directories appear right after another new directory", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-live-"));
    const claudeHome = path.join(root, ".claude");
    const antigravityHome = path.join(root, ".gemini", "antigravity-cli");
    await mkdir(path.join(antigravityHome, "brain"), { recursive: true });
    // Enough watched directories that re-arming a per-directory watcher on macOS loses events.
    for (let project = 0; project < 1_500; project += 1) {
      await mkdir(path.join(claudeHome, "projects", `project-${project}`), { recursive: true });
    }

    const index = new TraceIndex(
      sessionLogConfig([
        { directory: claudeHome, logType: "claude" },
        { directory: antigravityHome, logType: "antigravity" },
      ]),
    );
    await index.start();
    try {
      await sleep(1_500);
      for (const gapMs of [10, 30, 80]) {
        const conversationId = `conversation-${gapMs}`;
        await mkdir(path.join(claudeHome, "projects", `new-project-${gapMs}`, "subagents"), { recursive: true });
        await sleep(gapMs);
        await writeAntigravitySession(antigravityHome, conversationId);
        expect((await waitForSummary(index, conversationId, 3_000))?.agent, `${gapMs}ms after a new directory`).toBe("antigravity");
      }
    } finally {
      index.stop();
    }
  }, 30_000);

  it("leaves antigravity files to their own log directory when a gemini directory contains them", async () => {
    // A gemini directory inside a "tmp" folder takes every .jsonl below it.
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-live-"));
    const geminiHome = path.join(root, "tmp", ".gemini");
    const antigravityHome = path.join(geminiHome, "antigravity-cli");
    const transcriptPath = await writeAntigravitySession(antigravityHome, CONVERSATION_ID);
    await writeFile(path.join(antigravityHome, "history.jsonl"), `${JSON.stringify({ display: "hi there" })}\n`, "utf8");

    const discovered = await discoverTraceFiles(
      sessionLogConfig([
        { directory: geminiHome, logType: "gemini" },
        { directory: antigravityHome, logType: "antigravity" },
      ]),
    );

    expect(discovered.map((file) => [file.path, file.agentHint])).toEqual([[transcriptPath, "antigravity"]]);
  });
});

describe("trace watcher", () => {
  it("watches recursively on macOS and per directory elsewhere", () => {
    expect(defaultTraceWatchStrategy("darwin")).toBe("recursive");
    expect(defaultTraceWatchStrategy("linux")).toBe("per-directory");
  });

  it("drops roots that another root already covers", () => {
    const roots = ["/home/a/.gemini/tmp", "/home/a/.opencode/storage", "/home/a/.opencode/storage/session", "/home/a/.gemini/tmp"];
    expect(dropNestedRoots(roots)).toEqual(["/home/a/.gemini/tmp", "/home/a/.opencode/storage"].map((root) => path.resolve(root)));
  });

  it.runIf(process.platform === "darwin")("starts watching a root that appears later and asks for a rescan", async () => {
    const root = path.join(await mkdtemp(path.join(os.tmpdir(), "agentlens-live-")), "brain");
    const changed: string[] = [];
    const attached: string[] = [];
    vi.useFakeTimers({ toFake: ["setInterval"] });
    const watcher = createTraceWatcher({
      roots: [root],
      strategy: "recursive",
      writeStabilityMs: 35,
      onChange: (filePath) => changed.push(filePath),
      onRootAttached: (attachedRoot) => attached.push(attachedRoot),
    });
    try {
      await mkdir(root);
      vi.advanceTimersByTime(60_000);
      expect(attached).toEqual([root]);

      await sleep(200);
      await mkdir(path.join(root, "session", "logs"), { recursive: true });
      await writeFile(path.join(root, "session", "logs", "transcript.jsonl"), `${ANTIGRAVITY_ROW}\n`, "utf8");
      await vi.waitFor(() => expect(changed).toContain(path.join(root, "session", "logs", "transcript.jsonl")), { timeout: 3_000 });
    } finally {
      vi.useRealTimers();
      await watcher.close();
    }
  });

  it.runIf(process.platform === "darwin")("leaves files written just before it started to the startup scan", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-live-"));
    for (let file = 0; file < 50; file += 1) {
      await writeFile(path.join(root, `before-${file}.jsonl`), `${ANTIGRAVITY_ROW}\n`, "utf8");
    }
    const changed: string[] = [];
    const watcher = createTraceWatcher({
      roots: [root],
      strategy: "recursive",
      writeStabilityMs: 35,
      onChange: (filePath) => changed.push(path.basename(filePath)),
      onRootAttached: () => {},
    });
    try {
      await sleep(300);
      await writeFile(path.join(root, "after.jsonl"), `${ANTIGRAVITY_ROW}\n`, "utf8");
      await vi.waitFor(() => expect(changed).toContain("after.jsonl"), { timeout: 3_000 });
      expect(changed).toEqual(["after.jsonl"]);
    } finally {
      await watcher.close();
    }
  });

  it("reports only trace file types outside agentlens's own runs", () => {
    expect(isTraceCandidatePath("/logs/transcript.jsonl")).toBe(true);
    expect(isTraceCandidatePath("/logs/session.JSON")).toBe(true);
    expect(isTraceCandidatePath("/home/user/.sakana/sessions.db")).toBe(true);
    expect(isTraceCandidatePath("/home/user/.sakana/sessions.db-wal")).toBe(true);
    expect(isTraceCandidatePath("/repo/.sakana/sessions/1797326700000-aabbccdd.events.jsonl")).toBe(false);
    expect(isTraceCandidatePath("/logs/conversation.db")).toBe(false);
    expect(isTraceCandidatePath("/tmp/agentlens-rag-1/session.jsonl")).toBe(false);
  });

  it("discovers new Sakana Code workspace sessions live via sessions.db and streams appends", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-live-sakana-"));
    const sakanaHome = path.join(root, ".sakana");
    const project = path.join(root, "my-project");
    await mkdir(sakanaHome, { recursive: true });
    const dbPath = path.join(sakanaHome, "sessions.db");
    const db = new Database(dbPath);
    db.pragma("journal_mode = WAL");
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        ui_kind TEXT,
        title TEXT NOT NULL DEFAULT '',
        name TEXT,
        model TEXT NOT NULL DEFAULT '',
        reasoning_effort TEXT NOT NULL DEFAULT '',
        turns INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        name_is_manual INTEGER NOT NULL DEFAULT 0
      );
    `);

    const watchedRootsHistory: string[][] = [];
    const watcherRef: { emit: ((filePath: string) => void) | null } = { emit: null };
    const index = new TraceIndex(sessionLogConfig([{ directory: sakanaHome, logType: "sakana" }]), {
      watcherFactory: (options) => {
        watchedRootsHistory.push(options.roots);
        watcherRef.emit = options.onChange;
        return { close: async () => {} };
      },
    });
    await index.start();
    try {
      expect(watchedRootsHistory[0]).toEqual([path.resolve(sakanaHome)]);

      const sessionId = "1797326700000-aabbccdd";
      const sessionDir = path.join(project, ".sakana", "sessions");
      const transcriptPath = path.join(sessionDir, `${sessionId}.jsonl`);
      await mkdir(sessionDir, { recursive: true });
      await writeFile(
        transcriptPath,
        `${JSON.stringify({ type: "message", ts: 1_797_326_700_000, role: "user", content: "hello sakana" })}\n`,
        "utf8",
      );
      db.prepare(
        `INSERT INTO sessions (id, project, ui_kind, title, name, model, reasoning_effort, turns, created_at, updated_at)
         VALUES (?, ?, 'cli', 'hello sakana', 'Live Test', 'fugu-max', 'high', 1, 1797326700000, 1797326700000)`,
      ).run(sessionId, project);

      watcherRef.emit?.(path.join(sakanaHome, "sessions.db-wal"));

      const firstSummary = await waitForSummary(index, sessionId, 3_000);
      expect(firstSummary?.agent).toBe("sakana");
      expect(firstSummary?.parser).toBe("sakana");
      expect(firstSummary?.eventCount).toBe(1);
      await vi.waitFor(() => {
        expect(watchedRootsHistory.at(-1)).toContain(path.resolve(sessionDir));
      });

      await appendFile(
        transcriptPath,
        [
          JSON.stringify({
            type: "message",
            ts: 1_797_326_700_300,
            role: "assistant",
            content: "Checking file",
            tool_calls: [{ id: "call_read_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }],
          }),
        ].join("\n") + "\n",
        "utf8",
      );
      watcherRef.emit?.(transcriptPath);

      await vi.waitFor(
        () => {
          const mid = index.getSummaries().find((item) => item.sessionId === sessionId);
          expect(mid?.eventCount).toBe(3);
          expect(mid?.activityStatus).toBe("running");
        },
        { timeout: 3_000 },
      );

      // Incremental append in a later chunk backfills toolName/toolType on role:"tool" result.
      await appendFile(
        transcriptPath,
        [
          JSON.stringify({ type: "message", ts: 1_797_326_700_400, role: "tool", tool_call_id: "call_read_1", content: "ok", exit_code: 0 }),
          JSON.stringify({ type: "message", ts: 1_797_326_700_500, role: "assistant", content: "pong" }),
          JSON.stringify({
            type: "token_usage",
            ts: 1_797_326_700_600,
            context_tokens: 1000,
            context_window: 1_000_000,
            total_input_tokens: 1000,
            total_output_tokens: 50,
            total_cached_input_tokens: 0,
          }),
        ].join("\n") + "\n",
        "utf8",
      );
      watcherRef.emit?.(transcriptPath);

      await vi.waitFor(
        () => {
          const updated = index.getSummaries().find((item) => item.sessionId === sessionId);
          expect(updated?.eventCount).toBe(6);
          expect(updated?.activityStatus).toBe("idle");
          expect(updated?.modelTokenSharesTop?.[0]?.model).toBe("fugu-max");
          const detail = index.getSessionDetail(updated!.id);
          const toolResult = detail?.events.find((e) => e.eventKind === "tool_result" && e.toolCallId === "call_read_1");
          expect(toolResult?.toolName).toBe("read_file");
          expect(toolResult?.toolType).toBe("read");
          expect(toolResult?.tocLabel).toBe("Result: read_file");
        },
        { timeout: 3_000 },
      );

      // Stray .jsonl outside /sessions/ under sakanaHome is ignored on live watch.
      const strayJsonl = path.join(sakanaHome, "history.jsonl");
      await writeFile(strayJsonl, '{"display":"not a session"}\n', "utf8");
      watcherRef.emit?.(strayJsonl);
      await sleep(150);
      expect(index.getSummaries().map((s) => s.sessionId)).toEqual([sessionId]);

      // Updating model in sessions.db triggers forceReparse and refreshes model attribution.
      db.prepare("UPDATE sessions SET model = 'fugu-max-v2.0', updated_at = 1797326701000 WHERE id = ?").run(sessionId);
      watcherRef.emit?.(path.join(sakanaHome, "sessions.db-wal"));

      await vi.waitFor(
        () => {
          const updated = index.getSummaries().find((item) => item.sessionId === sessionId);
          expect(updated?.modelTokenSharesTop?.[0]?.model).toBe("fugu-max-v2.0");
        },
        { timeout: 3_000 },
      );

      // Model update picked up by refreshFull() without a WAL event also forces reparse.
      db.prepare("UPDATE sessions SET model = 'fugu-max-v1.0', updated_at = 1797326702000 WHERE id = ?").run(sessionId);
      await index.refresh();
      expect(index.getSummaries().find((item) => item.sessionId === sessionId)?.modelTokenSharesTop?.[0]?.model).toBe("fugu-max-v1.0");

      // Replacing an already-indexed Sakana transcript with a symlink must be rejected on live watch.
      const secretFile = path.join(root, "secret.jsonl");
      await writeFile(secretFile, `${JSON.stringify({ type: "message", ts: 1_797_326_703_000, role: "user", content: "TOP_SECRET" })}\n`, "utf8");
      await unlink(transcriptPath);
      await symlink(secretFile, transcriptPath);
      watcherRef.emit?.(transcriptPath);

      await vi.waitFor(
        () => {
          expect(index.getSummaries().find((item) => item.sessionId === sessionId)).toBeUndefined();
        },
        { timeout: 3_000 },
      );
    } finally {
      db.close();
      index.stop();
    }
  });

  it("attaches new Sakana workspace dirs incrementally via watcher.addRoots without restarting existing watchers", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-live-sakana-add-"));
    const sakanaHome = path.join(root, ".sakana");
    const project = path.join(root, "proj-inc");
    await mkdir(sakanaHome, { recursive: true });
    const db = new Database(path.join(sakanaHome, "sessions.db"));
    db.pragma("journal_mode = WAL");
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        ui_kind TEXT,
        title TEXT NOT NULL DEFAULT '',
        name TEXT,
        model TEXT NOT NULL DEFAULT '',
        reasoning_effort TEXT NOT NULL DEFAULT '',
        turns INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        name_is_manual INTEGER NOT NULL DEFAULT 0
      );
    `);

    let createCount = 0;
    let closeCount = 0;
    const addedRoots: string[][] = [];
    const watcherRef: { emit: ((filePath: string) => void) | null } = { emit: null };
    const index = new TraceIndex(sessionLogConfig([{ directory: sakanaHome, logType: "sakana" }]), {
      watcherFactory: (options) => {
        createCount += 1;
        watcherRef.emit = options.onChange;
        return {
          addRoots: (roots) => addedRoots.push(roots),
          close: async () => {
            closeCount += 1;
          },
        };
      },
    });
    await index.start();
    try {
      const sessionId = "1797326800000-11223344";
      const sessionDir = path.join(project, ".sakana", "sessions");
      await mkdir(sessionDir, { recursive: true });
      await writeFile(
        path.join(sessionDir, `${sessionId}.jsonl`),
        `${JSON.stringify({ type: "message", ts: 1_797_326_800_000, role: "user", content: "hi" })}\n`,
        "utf8",
      );
      db.prepare(
        `INSERT INTO sessions (id, project, ui_kind, title, name, model, reasoning_effort, turns, created_at, updated_at)
         VALUES (?, ?, 'cli', 'hi', 'Inc', 'fugu-max', 'high', 1, 1797326800000, 1797326800000)`,
      ).run(sessionId, project);

      watcherRef.emit?.(path.join(sakanaHome, "sessions.db-wal"));
      const summary = await waitForSummary(index, sessionId, 3_000);
      expect(summary?.agent).toBe("sakana");
      expect(addedRoots).toEqual([[path.resolve(sessionDir)]]);
      expect(createCount).toBe(1);
      expect(closeCount).toBe(0);
    } finally {
      db.close();
      index.stop();
    }
  });

  it("discovers new Sakana sessions via WAL stamp polling even when fs watcher emits no WAL event", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-live-sakana-poll-"));
    const sakanaHome = path.join(root, ".sakana");
    const project = path.join(root, "proj-poll");
    await mkdir(sakanaHome, { recursive: true });
    const db = new Database(path.join(sakanaHome, "sessions.db"));
    db.pragma("journal_mode = WAL");
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        ui_kind TEXT,
        title TEXT NOT NULL DEFAULT '',
        name TEXT,
        model TEXT NOT NULL DEFAULT '',
        reasoning_effort TEXT NOT NULL DEFAULT '',
        turns INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        name_is_manual INTEGER NOT NULL DEFAULT 0
      );
    `);

    const addedRoots: string[][] = [];
    const config = sessionLogConfig([{ directory: sakanaHome, logType: "sakana" }]);
    config.scan.intervalMinMs = 50;
    config.scan.intervalMaxMs = 100;
    const index = new TraceIndex(config, {
      watcherFactory: () => ({
        addRoots: (roots) => addedRoots.push(roots),
        close: async () => {},
      }),
    });
    await index.start();
    try {
      const sessionId = "1797326900000-55667788";
      const sessionDir = path.join(project, ".sakana", "sessions");
      await mkdir(sessionDir, { recursive: true });
      await writeFile(
        path.join(sessionDir, `${sessionId}.jsonl`),
        `${JSON.stringify({ type: "message", ts: 1_797_326_900_000, role: "user", content: "hello poll" })}\n`,
        "utf8",
      );
      db.prepare(
        `INSERT INTO sessions (id, project, ui_kind, title, name, model, reasoning_effort, turns, created_at, updated_at)
         VALUES (?, ?, 'cli', 'hello poll', 'Poll Test', 'fugu-max', 'high', 1, 1797326900000, 1797326900000)`,
      ).run(sessionId, project);

      // No watcher emit: simulates macOS FSEvents skipping in-place SQLite WAL writes.
      const summary = await waitForSummary(index, sessionId, 3_000);
      expect(summary?.agent).toBe("sakana");
      expect(summary?.eventCount).toBe(1);
      expect(addedRoots).toEqual([[path.resolve(sessionDir)]]);
    } finally {
      db.close();
      index.stop();
    }
  });
});
