import { watch, type FSWatcher as NodeFsWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import chokidar from "chokidar";
import { isInternalAgentLensTracePath } from "./discovery.js";
import { isSakanaDbPath, isSakanaEventsSidecarPath } from "./sakanaStore.js";

/**
 * How trace roots are watched.
 * - "recursive": one recursive OS watch per root. Its watch set never changes.
 * - "per-directory": chokidar, one watch per directory and file under the roots.
 */
export type TraceWatchStrategy = "recursive" | "per-directory";

export interface TraceWatcherOptions {
  roots: string[];
  strategy: TraceWatchStrategy;
  /** A changed file is reported once it has been quiet for this long. */
  writeStabilityMs: number;
  /** A trace file was added, changed or removed. */
  onChange(filePath: string): void;
  /** A root that was missing at start is now watched; files in it may predate the watch. */
  onRootAttached(root: string): void;
}

export interface TraceWatcher {
  close(): Promise<void>;
  /** Incrementally attach additional watch roots without tearing down existing watches. */
  addRoots?(roots: string[]): void;
}

const TRACE_FILE_EXTENSIONS = [".jsonl", ".json", ".txt"];
const WRITE_POLL_INTERVAL_MS = 20;
const MISSING_ROOT_RETRY_MS = 15_000;
/** A file written without a pause is still reported after this many stability periods. */
const MAX_STABILITY_PERIODS = 4;

/**
 * On macOS Node watches every directory through one FSEvents stream, which it
 * restarts whenever a directory watch starts or stops. With thousands of
 * watched directories the restart takes long enough to lose the events that
 * arrive meanwhile, so a session whose directories appear right after any other
 * new directory is never seen. Recursive watches avoid the restarts.
 */
export function defaultTraceWatchStrategy(platform: NodeJS.Platform = process.platform): TraceWatchStrategy {
  return platform === "darwin" ? "recursive" : "per-directory";
}

export function isTraceCandidatePath(filePath: string): boolean {
  if (isInternalAgentLensTracePath(filePath)) return false;
  if (isSakanaEventsSidecarPath(filePath)) return false;
  if (isSakanaDbPath(filePath)) return true;
  const normalized = filePath.toLowerCase();
  return TRACE_FILE_EXTENSIONS.some((extension) => normalized.endsWith(extension));
}

/** Roots without the ones inside another root: the outer root already covers them. */
export function dropNestedRoots(roots: string[]): string[] {
  const unique = Array.from(new Set(roots.map((root) => path.resolve(root))));
  return unique.filter((root) => !unique.some((other) => other !== root && root.startsWith(`${other}${path.sep}`)));
}

/** True when the file last changed before `sinceMs`. A missing file counts as changed: it was removed. */
async function isUnchangedSince(filePath: string, sinceMs: number): Promise<boolean> {
  try {
    return (await stat(filePath)).ctimeMs < sinceMs;
  } catch {
    return false;
  }
}

function watchRecursively(options: TraceWatcherOptions): TraceWatcher {
  const watchers = new Map<string, NodeFsWatcher>();
  const settling = new Map<string, { timer: NodeJS.Timeout; firstChangeAtMs: number }>();
  let closed = false;

  // A new watch also gets the events of the moments before it started. Those
  // changes are the startup scan's: reporting them would hydrate files early.
  const report = async (filePath: string, watchingSinceMs: number): Promise<void> => {
    if (await isUnchangedSince(filePath, watchingSinceMs)) return;
    if (!closed) options.onChange(filePath);
  };

  const reportWhenStable = (filePath: string, watchingSinceMs: number): void => {
    const pending = settling.get(filePath);
    if (pending) clearTimeout(pending.timer);
    const firstChangeAtMs = pending?.firstChangeAtMs ?? Date.now();
    const latestReportAtMs = firstChangeAtMs + options.writeStabilityMs * MAX_STABILITY_PERIODS;
    const delayMs = Math.max(0, Math.min(options.writeStabilityMs, latestReportAtMs - Date.now()));
    const timer = setTimeout(() => {
      settling.delete(filePath);
      void report(filePath, watchingSinceMs);
    }, delayMs);
    settling.set(filePath, { timer, firstChangeAtMs });
  };

  const attach = (root: string): boolean => {
    // Date.now() drops the fraction: the next millisecond is the first one fully after this point.
    const watchingSinceMs = Date.now() + 1;
    try {
      const watcher = watch(root, { recursive: true, persistent: true }, (_event, fileName) => {
        if (closed || !fileName) return;
        const filePath = path.join(root, fileName.toString());
        if (isTraceCandidatePath(filePath)) reportWhenStable(filePath, watchingSinceMs);
      });
      // A removed root stops its watch; the retry below picks it up again.
      watcher.on("error", () => {
        watcher.close();
        watchers.delete(root);
      });
      watchers.set(root, watcher);
      return true;
    } catch {
      return false;
    }
  };

  const trackedRoots = new Set<string>(options.roots.map((root) => path.resolve(root)));
  for (const root of trackedRoots) attach(root);
  const retryTimer = setInterval(() => {
    for (const root of trackedRoots) {
      if (!watchers.has(root) && attach(root)) options.onRootAttached(root);
    }
  }, MISSING_ROOT_RETRY_MS);
  retryTimer.unref();

  return {
    addRoots: (newRoots: string[]) => {
      if (closed) return;
      for (const rawRoot of newRoots) {
        const root = path.resolve(rawRoot);
        if (trackedRoots.has(root)) continue;
        trackedRoots.add(root);
        attach(root);
      }
    },
    close: async () => {
      closed = true;
      clearInterval(retryTimer);
      for (const { timer } of settling.values()) clearTimeout(timer);
      settling.clear();
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
    },
  };
}

function watchPerDirectory(options: TraceWatcherOptions): TraceWatcher {
  const trackedRoots = new Set<string>(options.roots.map((root) => path.resolve(root)));
  const watcher = chokidar.watch(Array.from(trackedRoots), {
    ignoreInitial: true,
    ignored: (watchPath) =>
      isInternalAgentLensTracePath(String(watchPath)) || isSakanaEventsSidecarPath(String(watchPath)),
    persistent: true,
    followSymlinks: false,
    awaitWriteFinish: {
      stabilityThreshold: options.writeStabilityMs,
      pollInterval: WRITE_POLL_INTERVAL_MS,
    },
  });
  const report = (rawPath: string): void => {
    if (isTraceCandidatePath(rawPath)) options.onChange(path.resolve(rawPath));
  };
  watcher.on("add", report);
  watcher.on("change", report);
  watcher.on("unlink", report);
  watcher.on("error", () => {
    // The periodic full rescan covers what the watcher misses.
  });
  return {
    addRoots: (newRoots: string[]) => {
      const toAdd: string[] = [];
      for (const rawRoot of newRoots) {
        const root = path.resolve(rawRoot);
        if (trackedRoots.has(root)) continue;
        trackedRoots.add(root);
        toAdd.push(root);
      }
      if (toAdd.length > 0) watcher.add(toAdd);
    },
    close: () => watcher.close(),
  };
}

export function createTraceWatcher(options: TraceWatcherOptions): TraceWatcher {
  return options.strategy === "recursive" ? watchRecursively(options) : watchPerDirectory(options);
}
