import { describe, expect, it } from "vitest";
import { dataTableRows } from "./data-table.js";

describe("data table", () => {
  it("preserves nested fields, array indices, empty containers, and primitive values", () => {
    expect(dataTableRows({ payload: { content: [{ text: "hello\nworld" }], empty: [], object: {}, absent: null, count: 0, enabled: false } })).toEqual([
      { field: "$.payload.content[0].text", value: "hello\nworld" },
      { field: "$.payload.empty", value: "[]" },
      { field: "$.payload.object", value: "{}" },
      { field: "$.payload.absent", value: "null" },
      { field: "$.payload.count", value: "0" },
      { field: "$.payload.enabled", value: "false" },
    ]);
    expect(dataTableRows("root text")).toEqual([{ field: "$", value: "root text" }]);
  });

  it("caps depth, guards circular references, and truncates huge objects", () => {
    const cyclic: Record<string, unknown> = { name: "root" };
    cyclic.self = cyclic;
    expect(dataTableRows(cyclic)).toEqual([
      { field: "$.name", value: "root" },
      { field: "$.self", value: "[Circular]" },
    ]);

    let deep: Record<string, unknown> = { leaf: "ok" };
    for (let i = 0; i < 20; i++) deep = { nested: deep };
    const deepRows = dataTableRows(deep);
    expect(deepRows).toHaveLength(1);
    expect(deepRows[0]?.field.split(".").length).toBe(17);

    const wide: Record<string, number> = {};
    for (let i = 0; i < 600; i++) wide[`k${i}`] = i;
    const wideRows = dataTableRows(wide);
    expect(wideRows).toHaveLength(501);
    expect(wideRows[500]?.value).toContain("truncated");
  });
});
