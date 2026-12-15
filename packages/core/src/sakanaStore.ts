import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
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

interface FailedStoreAttempt {
  stamp: string;
  untilMs: number;
}

const SAFE_SESSION_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const SQLITE_OPEN_TIMEOUT_MS = 200;
const FAILURE_COOLDOWN_MS = 1_500;

const storeCache = new Map<string, CachedSakanaStore>();
const failureCooldownByDbPath = new Map<string, FailedStoreAttempt>();

export function defaultSakanaHome(): string {
  const envHome = process.env.SAKANA_HOME?.trim();
  return envHome ? path.resolve(expandHome(envHome)) : path.resolve(expandHome("~/.sakana"));
}

export function resolveSakanaPath(input: string): string {
  const trimmed = input.trim();
  const envHome = process.env.SAKANA_HOME?.trim();
  if (envHome) {
    if (trimmed === "~/.sakana" || trimmed === "~/.sakana/") {
      return path.resolve(expandHome(envHome));
    }
    if (trimmed.startsWith("~/.sakana/") || trimmed.startsWith("~/.sakana\\")) {
      const rest = trimmed.slice("~/.sakana/".length);
      return path.resolve(expandHome(envHome), rest);
    }
  }
  return path.resolve(expandHome(trimmed));
}

export function resolveSakanaHome(directory: string): string {
  return resolveSakanaPath(directory);
}

export function resolveSakanaDbPath(sakanaHome: string): string {
  const resolved = resolveSakanaHome(sakanaHome);
  if (resolved.toLowerCase().endsWith(".db")) return resolved;
  return path.join(resolved, "sessions.db");
}

export function isValidSakanaSessionId(sessionId: string): boolean {
  if (!sessionId || sessionId === "." || sessionId === "..") return false;
  if (sessionId.includes("..") || sessionId.includes("/") || sessionId.includes("\\") || sessionId.includes("\0")) {
    return false;
  }
  if (sessionId.toLowerCase().endsWith(".events")) return false;
  return SAFE_SESSION_ID_PATTERN.test(sessionId);
}

export function sakanaTranscriptPath(project: string, sessionId: string): string {
  return path.resolve(project, ".sakana", "sessions", `${sessionId}.jsonl`);
}

function resolveSafeSakanaTranscriptPath(project: string, sessionId: string): string | null {
  if (!project || project.includes("\0") || !path.isAbsolute(project)) return null;
  if (!isValidSakanaSessionId(sessionId)) return null;
  const sessionsDir = path.resolve(project, ".sakana", "sessions");
  const transcriptPath = path.resolve(sessionsDir, `${sessionId}.jsonl`);
  if (path.dirname(transcriptPath) !== sessionsDir) return null;
  return transcriptPath;
}

export function isRealDirectory(dirPath: string): boolean {
  try {
    const info = lstatSync(dirPath);
    return !info.isSymbolicLink() && info.isDirectory();
  } catch {
    return false;
  }
}

export function isSafeSakanaTranscriptFile(filePath: string): boolean {
  try {
    const resolved = path.resolve(filePath);
    const fileInfo = lstatSync(resolved);
    if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) return false;
    const sessionsDir = path.dirname(resolved);
    if (!isRealDirectory(sessionsDir)) return false;
    const parentDir = path.dirname(sessionsDir);
    if (path.basename(parentDir).toLowerCase() === ".sakana" && !isRealDirectory(parentDir)) {
      return false;
    }
    const realFile = realpathSync(resolved);
    const realDir = realpathSync(sessionsDir);
    return path.dirname(realFile) === realDir;
  } catch {
    return false;
  }
}

export function isSakanaDbPath(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  return base === "sessions.db" || base === "sessions.db-wal";
}

export function isSakanaEventsSidecarPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").toLowerCase();
  return normalized.endsWith(".events.jsonl") && /\/sessions\/[^/]+\.events\.jsonl$/.test(normalized);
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
  failureCooldownByDbPath.clear();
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

function loadStore(dbPath: string, options: { bypassCache?: boolean } = {}): CachedSakanaStore | null {
  if (!existsSync(dbPath)) {
    storeCache.delete(dbPath);
    failureCooldownByDbPath.delete(dbPath);
    return null;
  }

  const stamp = `${statStamp(dbPath)}|${statStamp(`${dbPath}-wal`)}`;
  const cached = storeCache.get(dbPath);
  if (!options.bypassCache && cached && cached.stamp === stamp) {
    return cached;
  }

  const now = Date.now();
  const failed = failureCooldownByDbPath.get(dbPath);
  if (!options.bypassCache && failed && failed.stamp === stamp && failed.untilMs > now) {
    return cached ?? null;
  }

  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: SQLITE_OPEN_TIMEOUT_MS });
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
      const transcriptPath = resolveSafeSakanaTranscriptPath(project, id);
      if (!transcriptPath) continue;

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
    failureCooldownByDbPath.delete(dbPath);
    return next;
  } catch {
    failureCooldownByDbPath.set(dbPath, { stamp, untilMs: now + FAILURE_COOLDOWN_MS });
    return cached ?? null;
  } finally {
    db?.close();
  }
}

export function readSakanaSessions(sakanaHome: string, options: { bypassCache?: boolean } = {}): SakanaSessionRow[] {
  const dbPath = resolveSakanaDbPath(sakanaHome);
  return loadStore(dbPath, options)?.rows ?? [];
}

export function readSakanaSessionDirs(sakanaHome: string): string[] {
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const row of readSakanaSessions(sakanaHome)) {
    const dir = path.dirname(row.transcriptPath);
    if (seen.has(dir)) continue;
    seen.add(dir);
    if (isRealDirectory(dir)) dirs.push(dir);
  }
  return dirs;
}

export function lookupSakanaSessionMeta(transcriptPath: string, sakanaHomes?: string[]): SakanaSessionRow | null {
  const resolvedPath = path.resolve(transcriptPath);
  const sessionId = path.basename(resolvedPath, path.extname(resolvedPath)).trim();
  const homes = sakanaHomes && sakanaHomes.length > 0 ? sakanaHomes : [defaultSakanaHome()];
  const checkedDbPaths = new Set<string>();

  for (const home of homes) {
    const resolvedHome = resolveSakanaHome(home);
    const dbPath = resolveSakanaDbPath(resolvedHome);
    if (checkedDbPaths.has(dbPath)) continue;
    checkedDbPaths.add(dbPath);
    const store = loadStore(dbPath);
    if (!store) continue;
    const exact = store.byTranscriptPath.get(resolvedPath);
    if (exact) return exact;
    const directSessionsDir = path.join(resolvedHome, "sessions");
    if (sessionId && path.dirname(resolvedPath) === directSessionsDir) {
      const byId = store.byId.get(sessionId);
      if (byId) return byId;
    }
  }

  return null;
}
