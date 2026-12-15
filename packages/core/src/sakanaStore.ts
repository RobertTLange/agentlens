import { existsSync, statSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { expandHome } from "./utils.js";

export interface SakanaSessionRow {
  id: string;
  project: string;
  uiKind: string;
  title: string;
  name: string;
  model: string;
  reasoningEffort: string;
  turns: number;
  createdAtMs: number;
  updatedAtMs: number;
  transcriptPath: string;
}

interface RawSakanaSessionRow {
  id: unknown;
  project: unknown;
  ui_kind: unknown;
  title: unknown;
  name: unknown;
  model: unknown;
  reasoning_effort: unknown;
  turns: unknown;
  created_at: unknown;
  updated_at: unknown;
}

interface CachedSakanaStore {
  stamp: string;
  rows: SakanaSessionRow[];
  byTranscriptPath: Map<string, SakanaSessionRow>;
  byId: Map<string, SakanaSessionRow>;
}

const storeCache = new Map<string, CachedSakanaStore>();

export function defaultSakanaHome(): string {
  const envHome = process.env.SAKANA_HOME?.trim();
  return envHome ? path.resolve(expandHome(envHome)) : path.resolve(expandHome("~/.sakana"));
}

export function resolveSakanaHome(directory: string): string {
  const trimmed = directory.trim();
  const envHome = process.env.SAKANA_HOME?.trim();
  if (envHome && (trimmed === "~/.sakana" || trimmed === "~/.sakana/")) {
    return path.resolve(expandHome(envHome));
  }
  return path.resolve(expandHome(trimmed));
}

export function resolveSakanaDbPath(sakanaHome: string): string {
  const resolved = resolveSakanaHome(sakanaHome);
  if (resolved.toLowerCase().endsWith(".db")) return resolved;
  return path.join(resolved, "sessions.db");
}

export function sakanaTranscriptPath(project: string, sessionId: string): string {
  return path.resolve(project, ".sakana", "sessions", `${sessionId}.jsonl`);
}

export function isSakanaDbPath(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  return base === "sessions.db" || base === "sessions.db-wal";
}

export function isSakanaEventsSidecarPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").toLowerCase();
  return normalized.includes("/.sakana/sessions/") && normalized.endsWith(".events.jsonl");
}

export function isSakanaSessionTranscriptPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").toLowerCase();
  return (
    normalized.endsWith(".jsonl") &&
    !normalized.endsWith(".events.jsonl") &&
    /\/\.sakana\/sessions\/[^/]+\.jsonl$/.test(normalized)
  );
}

export function clearSakanaStoreCache(): void {
  storeCache.clear();
}

function statStamp(filePath: string): string {
  try {
    const info = statSync(filePath);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return "missing";
  }
}

function toNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function toText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function loadStore(dbPath: string): CachedSakanaStore | null {
  if (!existsSync(dbPath)) {
    storeCache.delete(dbPath);
    return null;
  }

  const stamp = `${statStamp(dbPath)}|${statStamp(`${dbPath}-wal`)}`;
  const cached = storeCache.get(dbPath);
  if (cached && cached.stamp === stamp) {
    return cached;
  }

  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const rawRows = db
      .prepare(
        "SELECT id, project, ui_kind, title, name, model, reasoning_effort, turns, created_at, updated_at FROM sessions ORDER BY updated_at DESC, id DESC",
      )
      .all() as RawSakanaSessionRow[];

    const rows: SakanaSessionRow[] = [];
    const byTranscriptPath = new Map<string, SakanaSessionRow>();
    const byId = new Map<string, SakanaSessionRow>();

    for (const raw of rawRows) {
      const id = toText(raw.id);
      const project = toText(raw.project);
      if (!id || !project) continue;

      const transcriptPath = sakanaTranscriptPath(project, id);
      const row: SakanaSessionRow = {
        id,
        project: path.resolve(project),
        uiKind: toText(raw.ui_kind),
        title: toText(raw.title),
        name: toText(raw.name),
        model: toText(raw.model),
        reasoningEffort: toText(raw.reasoning_effort),
        turns: toNumber(raw.turns),
        createdAtMs: toNumber(raw.created_at),
        updatedAtMs: toNumber(raw.updated_at),
        transcriptPath,
      };
      rows.push(row);
      byTranscriptPath.set(transcriptPath, row);
      byId.set(id, row);
    }

    const next: CachedSakanaStore = { stamp, rows, byTranscriptPath, byId };
    storeCache.set(dbPath, next);
    return next;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export function readSakanaSessions(sakanaHome: string): SakanaSessionRow[] {
  const dbPath = resolveSakanaDbPath(sakanaHome);
  return loadStore(dbPath)?.rows ?? [];
}

export function readSakanaSessionDirs(sakanaHome: string): string[] {
  const dirs = new Set<string>();
  for (const row of readSakanaSessions(sakanaHome)) {
    const dir = path.dirname(row.transcriptPath);
    if (existsSync(dir)) dirs.add(dir);
  }
  return Array.from(dirs);
}

export function lookupSakanaSessionMeta(transcriptPath: string, sakanaHomes?: string[]): SakanaSessionRow | null {
  const resolvedPath = path.resolve(transcriptPath);
  const sessionId = path.basename(resolvedPath, path.extname(resolvedPath)).trim();
  const homes = sakanaHomes && sakanaHomes.length > 0 ? sakanaHomes : [defaultSakanaHome()];
  const checkedDbPaths = new Set<string>();

  for (const home of homes) {
    const dbPath = resolveSakanaDbPath(home);
    if (checkedDbPaths.has(dbPath)) continue;
    checkedDbPaths.add(dbPath);
    const store = loadStore(dbPath);
    if (!store) continue;
    const exact = store.byTranscriptPath.get(resolvedPath);
    if (exact) return exact;
    if (sessionId) {
      const byId = store.byId.get(sessionId);
      if (byId) return byId;
    }
  }

  return null;
}
