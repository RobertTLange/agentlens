import { stat } from "node:fs/promises";
import path from "node:path";
import fg from "fast-glob";
import type { AgentKind, AppConfig, SessionLogDirectoryConfig } from "@agentlens/contracts";
import {
  isSakanaEventsSidecarPath,
  normalizeSakanaStoreHome,
  readSakanaSessions,
  resolveSakanaHome,
  statSafeSakanaTranscriptFile,
} from "./sakanaStore.js";
import { expandHome, stableId } from "./utils.js";

export interface DiscoveredTraceFile {
  id: string;
  path: string;
  sourceProfile: string;
  agentHint: AgentKind;
  parserHint?: AgentKind;
  sakanaHome?: string;
  sizeBytes: number;
  mtimeMs: number;
  ino: number;
  dev: number;
}

export function isInternalAgentLensTracePath(filePath: string): boolean {
  return filePath.replace(/\\/g, "/").toLowerCase().includes("agentlens-rag-");
}

export function isAntigravityTranscriptFullPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").toLowerCase();
  return normalized.includes("/.gemini/antigravity-cli/brain/") && normalized.endsWith("/transcript_full.jsonl");
}

export function hasPathSegment(input: string, segment: string): boolean {
  return path
    .normalize(input)
    .split(path.sep)
    .some((part) => part.toLowerCase() === segment.toLowerCase());
}

function comparablePath(input: string): string {
  return path.resolve(input).replace(/\\/g, "/").toLowerCase();
}

/**
 * Returns a lookup for the session log directories that own a path: the ones
 * whose directory is the most specific one containing it. A nested directory
 * (~/.gemini/antigravity-cli) owns its files, so the broader one around it
 * (~/.gemini) never claims them.
 */
export function sessionLogDirectoryOwners(config: AppConfig): (filePath: string) => SessionLogDirectoryConfig[] {
  const roots = config.sessionLogDirectories.map((entry) => ({
    entry,
    root: comparablePath(entry.logType === "sakana" ? resolveSakanaHome(entry.directory) : expandHome(entry.directory)),
  }));
  return (filePath) => {
    const target = comparablePath(filePath);
    const containing = roots.filter(({ root }) => target === root || target.startsWith(`${root}/`));
    const ownerLength = Math.max(-1, ...containing.map(({ root }) => root.length));
    return containing.filter(({ root }) => root.length === ownerLength).map(({ entry }) => entry);
  };
}

/** Gemini CLI keeps sessions under <home>/tmp; a directory already inside tmp or chats is taken as is. */
export function isGeminiSessionLogPath(directory: string, filePath: string): boolean {
  const root = path.resolve(expandHome(directory));
  if (hasPathSegment(root, "chats") || hasPathSegment(root, "tmp")) return true;
  const [firstSegment = ""] = path.relative(root, path.resolve(filePath)).split(path.sep);
  return firstSegment.toLowerCase() === "tmp";
}

async function discoverProfile(config: AppConfig, profileName: string): Promise<DiscoveredTraceFile[]> {
  const profile = config.sources[profileName];
  if (!profile || !profile.enabled) {
    return [];
  }

  const files: DiscoveredTraceFile[] = [];
  const agentHint = profile.agentHint ?? "unknown";
  for (const rootRaw of profile.roots) {
    const root = agentHint === "sakana" ? resolveSakanaHome(rootRaw) : expandHome(rootRaw);
    const sakanaStoreHome = agentHint === "sakana" ? normalizeSakanaStoreHome(root) : undefined;
    const globMatches = await fg(profile.includeGlobs, {
      cwd: root,
      absolute: true,
      onlyFiles: true,
      dot: true,
      deep: profile.maxDepth,
      suppressErrors: true,
      ignore: profile.excludeGlobs,
      unique: true,
      followSymbolicLinks: false,
    });

    const matches = (() => {
      if (agentHint !== "sakana" || !sakanaStoreHome) return globMatches;
      const dedupMatches = new Set<string>();
      for (const row of readSakanaSessions(sakanaStoreHome)) {
        dedupMatches.add(row.transcriptPath);
      }
      for (const directPath of globMatches) {
        dedupMatches.add(path.resolve(directPath));
      }
      return Array.from(dedupMatches);
    })();

    for (const filePath of matches) {
      if (isInternalAgentLensTracePath(filePath)) continue;
      if (isAntigravityTranscriptFullPath(filePath)) continue;
      if (isSakanaEventsSidecarPath(filePath)) continue;
      try {
        const fileStat = agentHint === "sakana" ? await statSafeSakanaTranscriptFile(filePath) : await stat(filePath);
        if (!fileStat) continue;
        const resolvedPath = path.resolve(filePath);
        const id = stableId([resolvedPath, String(fileStat.dev), String(fileStat.ino)]);
        files.push({
          id,
          path: resolvedPath,
          sourceProfile: profileName,
          agentHint,
          ...(agentHint !== "unknown" ? { parserHint: agentHint } : {}),
          ...(agentHint === "sakana" && sakanaStoreHome ? { sakanaHome: sakanaStoreHome } : {}),
          sizeBytes: fileStat.size,
          mtimeMs: fileStat.mtimeMs,
          ino: Number(fileStat.ino),
          dev: Number(fileStat.dev),
        });
      } catch {
        // ignore stale files
      }
    }
  }

  return files;
}

async function discoverSessionLogDirectories(config: AppConfig): Promise<DiscoveredTraceFile[]> {
  const ownersOf = sessionLogDirectoryOwners(config);
  const isClaudeCompactionSidechainFile = (input: string): boolean => {
    const normalized = input.replace(/\\/g, "/").toLowerCase();
    return normalized.includes("/subagents/") && /\/agent-acompact-[^/]+\.jsonl$/.test(normalized);
  };

  const includeGlobsForSessionDirectory = (root: string, logType: AgentKind): string[] => {
    if (logType === "codex") {
      return hasPathSegment(root, "sessions") ? ["**/*.jsonl"] : ["sessions/**/*.jsonl"];
    }
    if (logType === "claude") {
      return hasPathSegment(root, "projects") ? ["**/*.jsonl"] : ["projects/**/*.jsonl"];
    }
    if (logType === "cursor") {
      if (hasPathSegment(root, "agent-transcripts")) {
        return ["**/*.txt", "**/*.jsonl"];
      }
      if (hasPathSegment(root, "projects")) {
        return ["**/agent-transcripts/**/*.txt", "**/agent-transcripts/**/*.jsonl"];
      }
      return ["projects/**/agent-transcripts/**/*.txt", "projects/**/agent-transcripts/**/*.jsonl"];
    }
    if (logType === "gemini") {
      if (hasPathSegment(root, "chats")) {
        return ["**/session-*.json", "**/*.jsonl"];
      }
      if (hasPathSegment(root, "tmp")) {
        return ["**/chats/session-*.json", "**/*.jsonl"];
      }
      return ["tmp/**/chats/session-*.json", "tmp/**/*.jsonl"];
    }
    if (logType === "antigravity") {
      if (hasPathSegment(root, "logs")) {
        return ["transcript.jsonl"];
      }
      if (hasPathSegment(root, "brain")) {
        return ["*/.system_generated/logs/transcript.jsonl"];
      }
      return ["brain/*/.system_generated/logs/transcript.jsonl"];
    }
    if (logType === "opencode") {
      if (hasPathSegment(root, "storage")) {
        return hasPathSegment(root, "session") ? ["**/*.json"] : ["session/**/*.json"];
      }
      return ["storage/session/**/*.json"];
    }
    if (logType === "pi") {
      if (hasPathSegment(root, "sessions")) {
        return ["**/*.jsonl"];
      }
      if (hasPathSegment(root, "agent")) {
        return ["sessions/**/*.jsonl"];
      }
      return ["agent/sessions/**/*.jsonl"];
    }
    if (logType === "sakana") {
      return hasPathSegment(root, "sessions") ? ["**/*.jsonl"] : ["sessions/*.jsonl"];
    }
    return ["**/*.jsonl"];
  };

  const files: DiscoveredTraceFile[] = [];
  for (const entry of config.sessionLogDirectories) {
    const root = entry.logType === "sakana" ? resolveSakanaHome(entry.directory) : expandHome(entry.directory);
    const collectMatches = async (includeGlobs: string[], excludeGlobs: string[] = []): Promise<string[]> => {
      if (includeGlobs.length === 0) return [];
      return fg(includeGlobs, {
        cwd: root,
        absolute: true,
        onlyFiles: true,
        dot: true,
        deep: 12,
        ignore: excludeGlobs,
        suppressErrors: true,
        unique: true,
        followSymbolicLinks: false,
      });
    };

    let matches: string[] = [];
    const sakanaIndexedPaths = new Set<string>();
    const sakanaStoreHome = entry.logType === "sakana" ? normalizeSakanaStoreHome(root) : undefined;
    if (entry.logType === "opencode") {
      const sessionGlobs = (() => {
        if (hasPathSegment(root, "storage")) {
          if (hasPathSegment(root, "session")) return ["**/*.json"];
          return ["session/**/*.json"];
        }
        return ["storage/session/**/*.json"];
      })();
      const sessionDiffGlobs = (() => {
        if (hasPathSegment(root, "storage")) {
          if (hasPathSegment(root, "session_diff")) return ["**/*.json"];
          return ["session_diff/**/*.json"];
        }
        return ["storage/session_diff/**/*.json"];
      })();

      const sessionMatches = await collectMatches(sessionGlobs);
      const discoveredSessionIds = new Set(
        sessionMatches
          .map((filePath) => path.basename(filePath, path.extname(filePath)).trim())
          .filter((value) => value.length > 0),
      );

      const sessionDiffMatches = await collectMatches(sessionDiffGlobs);
      const filteredSessionDiffMatches = sessionDiffMatches.filter((filePath) => {
        const sessionId = path.basename(filePath, path.extname(filePath)).trim();
        if (!sessionId) return false;
        return !discoveredSessionIds.has(sessionId);
      });

      matches = [...sessionMatches, ...filteredSessionDiffMatches];
    } else if (entry.logType === "sakana") {
      const indexedRows = readSakanaSessions(sakanaStoreHome ?? root);
      for (const row of indexedRows) {
        sakanaIndexedPaths.add(row.transcriptPath);
      }
      const directMatches = await collectMatches(includeGlobsForSessionDirectory(root, "sakana"), ["**/*.events.jsonl"]);
      const dedupMatches = new Set<string>(sakanaIndexedPaths);
      for (const directPath of directMatches) {
        dedupMatches.add(path.resolve(directPath));
      }
      matches = Array.from(dedupMatches);
    } else {
      matches = await collectMatches(includeGlobsForSessionDirectory(root, entry.logType));
    }

    for (const filePath of matches) {
      if (isInternalAgentLensTracePath(filePath)) continue;
      if (isAntigravityTranscriptFullPath(filePath)) continue;
      if (isSakanaEventsSidecarPath(filePath)) continue;
      const isSakanaIndexed = entry.logType === "sakana" && sakanaIndexedPaths.has(path.resolve(filePath));
      if (!isSakanaIndexed && !ownersOf(filePath).includes(entry)) continue;
      if (entry.logType === "claude" && isClaudeCompactionSidechainFile(filePath)) {
        continue;
      }
      try {
        const fileStat = entry.logType === "sakana" ? await statSafeSakanaTranscriptFile(filePath) : await stat(filePath);
        if (!fileStat) continue;
        const resolvedPath = path.resolve(filePath);
        const id = stableId([resolvedPath, String(fileStat.dev), String(fileStat.ino)]);
        files.push({
          id,
          path: resolvedPath,
          sourceProfile: "session_log",
          agentHint: entry.logType,
          parserHint: entry.logType,
          ...(entry.logType === "sakana" && sakanaStoreHome ? { sakanaHome: sakanaStoreHome } : {}),
          sizeBytes: fileStat.size,
          mtimeMs: fileStat.mtimeMs,
          ino: Number(fileStat.ino),
          dev: Number(fileStat.dev),
        });
      } catch {
        // ignore stale files
      }
    }
  }
  return files;
}

export async function discoverTraceFiles(config: AppConfig): Promise<DiscoveredTraceFile[]> {
  const dedup = new Map<string, DiscoveredTraceFile>();
  const sessionLogFiles = await discoverSessionLogDirectories(config);
  for (const file of sessionLogFiles) {
    dedup.set(file.id, file);
  }

  const names = Object.keys(config.sources).sort();
  for (const name of names) {
    const profileFiles = await discoverProfile(config, name);
    for (const file of profileFiles) {
      if (!dedup.has(file.id)) {
        dedup.set(file.id, file);
      }
    }
  }
  const all = Array.from(dedup.values());
  all.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
  return all;
}
