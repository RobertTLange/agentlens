import type { AppConfig, NormalizedEvent } from "@agentlens/contracts";

interface CompiledPatterns {
  key: RegExp;
  value: RegExp;
}

function toGlobalRegex(regex: RegExp): RegExp {
  if (regex.global) return regex;
  return new RegExp(regex.source, `${regex.flags}g`);
}

function compilePattern(pattern: string, fallback: RegExp): RegExp {
  const trimmed = pattern.trim();
  if (!trimmed) return fallback;

  let source = trimmed;
  let flags = "";
  if (source.startsWith("(?i)")) {
    source = source.slice(4);
    flags = "i";
  }

  try {
    return new RegExp(source, flags);
  } catch {
    return fallback;
  }
}

function compilePatterns(config: AppConfig["redaction"]): CompiledPatterns {
  const keyFallback = /api[_-]?key|token|secret|password|private[_-]?key|access[_-]?key|auth|credential|cookie/i;
  const valueFallback = /sk-[a-z0-9_-]+|ghp_[a-z0-9]+|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z\-_]{20,}|-----BEGIN [A-Z ]+ PRIVATE KEY-----/i;
  return {
    key: compilePattern(config.keyPattern, keyFallback),
    value: compilePattern(config.valuePattern, valueFallback),
  };
}

function shouldRedact(config: AppConfig["redaction"]): boolean {
  if (config.alwaysOn) return true;
  return config.mode !== "off";
}

const INLINE_ASSIGNMENT_PATTERN = /\b([A-Za-z0-9_.-]+)(\s*=\s*)(?:"([^"\n]*)"|'([^'\n]*)'|([^\s,;"')\]}&]+))/g;
const INLINE_JSON_STRING_FIELD_PATTERN = /"([^"\n]{1,64})"(\s*:\s*)"([^"\n]*)"/g;
const INLINE_AUTH_HEADER_PATTERN = /\b(authorization\s*:\s*(?:bearer|basic|token)\s+)([^\s,;"')\]}]+)/gi;

function redactString(value: string, replacement: string, patterns: CompiledPatterns): string {
  if (!value) return value;
  const matcher = toGlobalRegex(patterns.value);
  let out = value.replace(matcher, replacement);
  out = out.replace(INLINE_AUTH_HEADER_PATTERN, (match, prefix: string, secret: string) =>
    !secret || secret === replacement ? match : `${prefix}${replacement}`,
  );
  out = out.replace(
    INLINE_ASSIGNMENT_PATTERN,
    (match, key: string, sep: string, dqVal?: string, sqVal?: string, bareVal?: string) => {
      if (!patterns.key.test(key)) return match;
      if (dqVal !== undefined) {
        if (!dqVal || dqVal === replacement) return match;
        return `${key}${sep}"${replacement}"`;
      }
      if (sqVal !== undefined) {
        if (!sqVal || sqVal === replacement) return match;
        return `${key}${sep}'${replacement}'`;
      }
      if (!bareVal || bareVal === replacement) return match;
      return `${key}${sep}${replacement}`;
    },
  );
  out = out.replace(INLINE_JSON_STRING_FIELD_PATTERN, (match, key: string, sep: string, strVal: string) => {
    if (!patterns.key.test(key) || !strVal || strVal === replacement) return match;
    return `"${key}"${sep}"${replacement}"`;
  });
  return out;
}

function redactUnknown(
  value: unknown,
  replacement: string,
  patterns: CompiledPatterns,
  seen: WeakMap<object, unknown>,
): unknown {
  if (typeof value === "string") {
    return redactString(value, replacement, patterns);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, replacement, patterns, seen));
  }
  if (!value || typeof value !== "object") {
    return value;
  }

  const cached = seen.get(value as object);
  if (cached !== undefined) return cached;

  const out: Record<string, unknown> = {};
  seen.set(value as object, out);
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (patterns.key.test(key)) {
      out[key] = replacement;
      continue;
    }
    out[key] = redactUnknown(nested, replacement, patterns, seen);
  }
  return out;
}

function redactEventWithCompiled(
  event: NormalizedEvent,
  replacement: string,
  patterns: CompiledPatterns,
): NormalizedEvent {
  const seen = new WeakMap<object, unknown>();

  const preview = redactString(event.preview, replacement, patterns);
  const textBlocks = event.textBlocks.map((text) => redactString(text, replacement, patterns));
  const toolArgsText = redactString(event.toolArgsText, replacement, patterns);
  const toolResultText = redactString(event.toolResultText, replacement, patterns);
  const tocLabel = redactString(event.tocLabel, replacement, patterns);
  const raw = redactUnknown(event.raw, replacement, patterns, seen) as Record<string, unknown>;

  return {
    ...event,
    preview,
    textBlocks,
    toolArgsText,
    toolResultText,
    tocLabel,
    raw,
    searchText: `${preview}\n${event.rawType}\n${textBlocks.join("\n")}\n${toolArgsText}\n${toolResultText}`.toLowerCase(),
  };
}

export function redactText(value: string, config: AppConfig["redaction"]): string {
  if (!value || !shouldRedact(config)) return value;
  const patterns = compilePatterns(config);
  return redactString(value, config.replacement, patterns);
}

export function redactEvent(event: NormalizedEvent, config: AppConfig["redaction"]): NormalizedEvent {
  if (!shouldRedact(config)) return event;
  const patterns = compilePatterns(config);
  return redactEventWithCompiled(event, config.replacement, patterns);
}

export function redactEvents(events: NormalizedEvent[], config: AppConfig["redaction"]): NormalizedEvent[] {
  if (!shouldRedact(config)) return events;
  const patterns = compilePatterns(config);
  return events.map((event) => redactEventWithCompiled(event, config.replacement, patterns));
}
