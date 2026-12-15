export interface DataTableRow {
  field: string;
  value: string;
}

const MAX_DEPTH = 16;
const MAX_ROWS = 500;

function safeStringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function collectDataTableRows(
  value: unknown,
  field: string,
  depth: number,
  seen: WeakSet<object>,
  rows: DataTableRow[],
): boolean {
  if (rows.length >= MAX_ROWS) return true;
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) {
      rows.push({ field, value: "[Circular]" });
      return false;
    }
    if (depth >= MAX_DEPTH) {
      rows.push({ field, value: safeStringify(value) });
      return false;
    }
    const entries = Object.entries(value);
    if (entries.length) {
      seen.add(value);
      let truncated = false;
      for (const [key, child] of entries) {
        const childField = Array.isArray(value)
          ? `${field}[${key}]`
          : /^[A-Za-z_$][\w$]*$/.test(key)
            ? `${field}.${key}`
            : `${field}[${JSON.stringify(key)}]`;
        if (collectDataTableRows(child, childField, depth + 1, seen, rows)) {
          truncated = true;
          break;
        }
      }
      seen.delete(value);
      return truncated;
    }
  }
  rows.push({ field, value: safeStringify(value) });
  return false;
}

export function dataTableRows(value: unknown, field = "$"): DataTableRow[] {
  const rows: DataTableRow[] = [];
  const truncated = collectDataTableRows(value, field, 0, new WeakSet<object>(), rows);
  if (truncated) {
    rows.push({ field: "$", value: `… truncated (${MAX_ROWS} row limit)` });
  }
  return rows;
}
