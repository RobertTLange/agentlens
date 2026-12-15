import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { mergeConfig } from "./config.js";
import { discoverTraceFiles } from "./discovery.js";
import {
  clearSakanaStoreCache,
  isSafeSakanaSessionDir,
  isSakanaDbPath,
  isSakanaEventsSidecarPath,
  isSakanaSessionTranscriptPath,
  isValidSakanaSessionId,
  lookupSakanaSessionMeta,
  readSakanaSessionDirs,
  readSakanaSessions,
  readSakanaSessionsWithStatus,
  resolveSakanaDbPath,
  resolveSakanaHome,
  resolveSakanaPath,
  sakanaTranscriptPath,
} from "./sakanaStore.js";

function createSessionsDb(dbPath: string, rows: Array<{ id: string; project: string; model?: string; updatedAt?: number }>): void {
  const db = new Database(dbPath);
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
  const insert = db.prepare(`
    INSERT OR REPLACE INTO sessions (id, project, ui_kind, title, name, model, reasoning_effort, turns, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of rows) {
    const ts = row.updatedAt ?? 1_797_326_612_537;
    insert.run(row.id, row.project, "cli", "hello", "Test Session", row.model ?? "fugu-max", "high", 1, ts, ts);
  }
  db.close();
}

describe("sakanaStore and discovery", () => {
  afterEach(() => {
    clearSakanaStoreCache();
    delete process.env.SAKANA_HOME;
  });

  it("reads sessions.db across workspaces and resolves metadata", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-sakana-store-"));
    const sakanaHome = path.join(root, ".sakana");
    const projectA = path.join(root, "proj-a");
    const projectB = path.join(root, "proj-b");
    await mkdir(sakanaHome, { recursive: true });
    await mkdir(path.join(projectA, ".sakana", "sessions"), { recursive: true });

    const sessionA = "1797326612537-ca301fd0";
    const sessionB = "1797326618567-9907feb6";
    const transcriptA = sakanaTranscriptPath(projectA, sessionA);
    await writeFile(transcriptA, '{"type":"message","ts":1797326612537,"role":"user","content":"hi"}\n', "utf8");

    createSessionsDb(path.join(sakanaHome, "sessions.db"), [
      { id: sessionA, project: projectA, model: "fugu-max", updatedAt: 1_797_326_612_537 },
      { id: sessionB, project: projectB, model: "fugu-max-v1.0", updatedAt: 1_797_326_618_567 },
    ]);

    const rows = readSakanaSessions(sakanaHome);
    expect(rows.map((row) => row.id)).toEqual([sessionB, sessionA]);
    expect(readSakanaSessionDirs(sakanaHome)).toEqual([path.join(projectA, ".sakana", "sessions")]);

    const meta = lookupSakanaSessionMeta(transcriptA, [sakanaHome]);
    expect(meta).toMatchObject({
      id: sessionA,
      project: path.resolve(projectA),
      model: "fugu-max",
      reasoningEffort: "high",
      uiKind: "cli",
      name: "Test Session",
    });

    // Updating the DB invalidates the cache.
    createSessionsDb(path.join(sakanaHome, "sessions.db"), [
      { id: sessionA, project: projectA, model: "fugu-max-v2.0", updatedAt: 1_797_326_699_000 },
    ]);
    expect(lookupSakanaSessionMeta(transcriptA, [sakanaHome])?.model).toBe("fugu-max-v2.0");
  });

  it("discovers workspace transcripts from sessions.db plus direct transcripts under sakanaHome", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-sakana-disc-"));
    const sakanaHome = path.join(root, ".sakana");
    const projectA = path.join(root, "repo-a");
    const missingProject = path.join(root, "deleted-repo");
    await mkdir(path.join(sakanaHome, "sessions"), { recursive: true });
    await mkdir(path.join(projectA, ".sakana", "sessions"), { recursive: true });

    const indexedPath = sakanaTranscriptPath(projectA, "1797326612537-ca301fd0");
    const directPath = path.join(sakanaHome, "sessions", "1797326619999-11112222.jsonl");
    const eventsSidecar = path.join(sakanaHome, "sessions", "1797326619999-11112222.events.jsonl");
    await writeFile(indexedPath, '{"type":"message","ts":1797326612537,"role":"user","content":"from repo"}\n', "utf8");
    await writeFile(directPath, '{"type":"message","ts":1797326619999,"role":"user","content":"from home"}\n', "utf8");
    await writeFile(eventsSidecar, '{"type":"turn.started"}\n', "utf8");

    createSessionsDb(path.join(sakanaHome, "sessions.db"), [
      { id: "1797326612537-ca301fd0", project: projectA },
      { id: "1797326618567-deadbeef", project: missingProject },
    ]);

    const defaults = mergeConfig();
    const disabledSources = Object.fromEntries(
      Object.entries(defaults.sources).map(([name, profile]) => [name, { ...profile, enabled: false, roots: [] }]),
    );
    const config = mergeConfig({
      sessionLogDirectories: [{ directory: sakanaHome, logType: "sakana" }],
      sources: disabledSources,
    });

    const discovered = await discoverTraceFiles(config);
    expect(discovered.map((file) => file.path).sort()).toEqual([path.resolve(directPath), path.resolve(indexedPath)].sort());
    expect(discovered.every((file) => file.agentHint === "sakana" && file.parserHint === "sakana")).toBe(true);
    expect(discovered.every((file) => file.sakanaHome === path.resolve(sakanaHome))).toBe(true);
  });

  it("handles missing or corrupt databases and honors SAKANA_HOME", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-sakana-err-"));
    expect(readSakanaSessions(root)).toEqual([]);

    await writeFile(path.join(root, "sessions.db"), "not a sqlite db", "utf8");
    expect(readSakanaSessions(root)).toEqual([]);

    process.env.SAKANA_HOME = root;
    expect(resolveSakanaHome("~/.sakana")).toBe(path.resolve(root));
    expect(resolveSakanaPath("~/.sakana/skills")).toBe(path.join(path.resolve(root), "skills"));

    expect(isSakanaDbPath(path.join(root, "sessions.db"))).toBe(true);
    expect(isSakanaDbPath(path.join(root, "sessions.db-wal"))).toBe(true);
    expect(isSakanaDbPath(path.join(root, "other.db"))).toBe(false);
    expect(isSakanaEventsSidecarPath("/var/lib/custom-home/sessions/123-abcd.events.jsonl")).toBe(true);
    expect(isSakanaSessionTranscriptPath("/tmp/repo/.sakana/sessions/123-abcd.jsonl")).toBe(true);
    expect(isSakanaSessionTranscriptPath("/tmp/repo/.sakana/sessions/123-abcd.events.jsonl")).toBe(false);
    expect(isSakanaSessionTranscriptPath("/tmp/repo/.codex/sessions/123.jsonl")).toBe(false);
  });

  it("rejects traversal rows, symlinked transcripts, and custom-home .events.jsonl sidecars", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-sakana-sec-"));
    const customHome = path.join(root, "custom-sakana-home");
    const project = path.join(root, "repo");
    const sessionsDir = path.join(project, ".sakana", "sessions");
    await mkdir(path.join(customHome, "sessions"), { recursive: true });
    await mkdir(sessionsDir, { recursive: true });

    const secretFile = path.join(root, "secret.jsonl");
    await writeFile(secretFile, '{"type":"message","ts":1,"role":"user","content":"secret"}\n', "utf8");
    const symlinkTranscript = path.join(sessionsDir, "1797326700001-sym00001.jsonl");
    await symlink(secretFile, symlinkTranscript);

    const validTranscript = path.join(sessionsDir, "1797326700002-ok000002.jsonl");
    await writeFile(validTranscript, '{"type":"message","ts":2,"role":"user","content":"safe"}\n', "utf8");
    await writeFile(path.join(customHome, "sessions", "1797326700003-sidecar.events.jsonl"), '{"type":"turn.started"}\n', "utf8");

    createSessionsDb(path.join(customHome, "sessions.db"), [
      { id: "../../secret", project },
      { id: "/etc/passwd", project },
      { id: "1797326700001-sym00001", project },
      { id: "1797326700002-ok000002", project },
      { id: "1797326700004-rel", project: "relative/path" },
    ]);

    const rows = readSakanaSessions(customHome);
    expect(rows.map((r) => r.id).sort()).toEqual(["1797326700001-sym00001", "1797326700002-ok000002"]);

    const defaults = mergeConfig();
    const disabledSources = Object.fromEntries(
      Object.entries(defaults.sources).map(([name, profile]) => [name, { ...profile, enabled: false, roots: [] }]),
    );
    const discovered = await discoverTraceFiles(
      mergeConfig({
        sessionLogDirectories: [{ directory: customHome, logType: "sakana" }],
        sources: disabledSources,
      }),
    );
    expect(discovered.map((file) => file.path)).toEqual([path.resolve(validTranscript)]);
  });

  it("enforces symlink guards and sessions.db workspace discovery in sources.sakana_sessions", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-sakana-prof-"));
    const sakanaHome = path.join(root, ".sakana");
    const outsideSessions = path.join(root, "outside-sessions");
    const project = path.join(root, "repo");
    const symlinkDotSakanaTarget = path.join(root, "escaped-dot-sakana");
    const projectSymlinkParent = path.join(root, "repo-sym-parent");

    await mkdir(sakanaHome, { recursive: true });
    await mkdir(outsideSessions, { recursive: true });
    await mkdir(path.join(project, ".sakana", "sessions"), { recursive: true });
    await mkdir(path.join(symlinkDotSakanaTarget, "sessions"), { recursive: true });
    await mkdir(projectSymlinkParent, { recursive: true });

    // Symlinked <sakanaHome>/sessions and symlinked <project>/.sakana must both be rejected.
    await symlink(outsideSessions, path.join(sakanaHome, "sessions"));
    await symlink(symlinkDotSakanaTarget, path.join(projectSymlinkParent, ".sakana"));

    await writeFile(path.join(outsideSessions, "1797326800001-escaped1.jsonl"), '{"type":"message","ts":1,"role":"user","content":"escaped"}\n', "utf8");
    const validTranscript = sakanaTranscriptPath(project, "1797326800002-valid001");
    await writeFile(validTranscript, '{"type":"message","ts":2,"role":"user","content":"ok"}\n', "utf8");
    const escapedParentTranscript = path.join(symlinkDotSakanaTarget, "sessions", "1797326800003-parent1.jsonl");
    await writeFile(escapedParentTranscript, '{"type":"message","ts":3,"role":"user","content":"escaped parent"}\n', "utf8");

    createSessionsDb(path.join(sakanaHome, "sessions.db"), [
      { id: "1797326800002-valid001", project },
      { id: "1797326800003-parent1", project: projectSymlinkParent },
    ]);

    expect(isSafeSakanaSessionDir(path.join(projectSymlinkParent, ".sakana", "sessions"))).toBe(false);
    expect(readSakanaSessionDirs(sakanaHome)).toEqual([path.join(project, ".sakana", "sessions")]);

    const defaults = mergeConfig();
    const disabledSources = Object.fromEntries(
      Object.entries(defaults.sources).map(([name, profile]) => [name, { ...profile, enabled: false, roots: [] }]),
    );
    const discovered = await discoverTraceFiles(
      mergeConfig({
        sessionLogDirectories: [],
        sources: {
          ...disabledSources,
          sakana_sessions: {
            ...defaults.sources.sakana_sessions!,
            enabled: true,
            roots: [sakanaHome],
          },
        },
      }),
    );

    expect(discovered.map((file) => file.path)).toEqual([path.resolve(validTranscript)]);
    expect(discovered[0]?.sakanaHome).toBe(path.resolve(sakanaHome));
  });

  it("normalizes /sessions roots, supports direct byId fallback, enforces cooldown and dir limits", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-sakana-norm-"));
    const sakanaHome = path.join(root, ".sakana");
    const directSessionsDir = path.join(sakanaHome, "sessions");
    const projectA = path.join(root, "proj-a");
    const projectB = path.join(root, "proj-b");
    await mkdir(directSessionsDir, { recursive: true });
    await mkdir(path.join(projectA, ".sakana", "sessions"), { recursive: true });
    await mkdir(path.join(projectB, ".sakana", "sessions"), { recursive: true });

    const sessionId = "1797326900001-direct01";
    const directFile = path.join(directSessionsDir, `${sessionId}.jsonl`);
    await writeFile(directFile, '{"type":"message","ts":1,"role":"user","content":"direct"}\n', "utf8");

    createSessionsDb(path.join(sakanaHome, "sessions.db"), [
      { id: sessionId, project: projectA, model: "fugu-max-v2.0", updatedAt: 200 },
      { id: "1797326900002-older002", project: projectB, model: "fugu-max", updatedAt: 100 },
    ]);

    expect(isValidSakanaSessionId("abc.events")).toBe(false);
    expect(resolveSakanaDbPath(directSessionsDir)).toBe(path.join(sakanaHome, "sessions.db"));
    expect(lookupSakanaSessionMeta(directFile, [directSessionsDir])?.model).toBe("fugu-max-v2.0");

    // Cap watched dirs by recency (updated_at DESC).
    expect(readSakanaSessionDirs(sakanaHome, { limit: 1 })).toEqual([path.join(projectA, ".sakana", "sessions")]);

    // Corrupting the DB triggers cooldown while retaining the last good cache and signaling failure.
    await writeFile(path.join(sakanaHome, "sessions.db"), "corrupt-bytes", "utf8");
    const failedRead = readSakanaSessionsWithStatus(sakanaHome, { bypassCache: true });
    expect(failedRead.failed).toBe(true);
    expect(failedRead.fromCache).toBe(true);
    expect(failedRead.rows).toHaveLength(2);
    // Subsequent bypassCache calls within cooldown return cached rows immediately without re-opening.
    const cooledRead = readSakanaSessionsWithStatus(sakanaHome, { bypassCache: true });
    expect(cooledRead.failed).toBe(true);
    expect(cooledRead.fromCache).toBe(true);
  });
});
