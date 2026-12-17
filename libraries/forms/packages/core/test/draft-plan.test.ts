import { expect, it } from "vite-plus/test";
import { createDraftPlanner } from "../src/index.ts";

it("defers a transitive dependency through a calculation, including an explicit clear", () => {
  const plan = createDraftPlanner({
    formatVersion: 2,
    steps: [
      {
        id: "quote",
        fields: [
          { id: "units", type: "number", label: "Units" },
          {
            id: "total",
            type: "calculated",
            label: "Total",
            formula: { op: "field", field: "units" },
          },
          {
            id: "notes",
            type: "text",
            label: "Notes",
            visibleWhen: { field: "total", op: "gt", value: 0 },
          },
          { id: "contact", type: "email", label: "Contact" },
        ],
      },
    ],
  });
  expect(plan({ units: "-", notes: undefined, contact: "alex@example.test" })).toEqual({
    deferred: ["units", "notes"],
    issues: [{ code: "invalid_type", path: ["units"] }],
  });
  expect(plan({ units: 1, notes: undefined })).toEqual({ deferred: [], issues: [] });
  expect(plan({ total: undefined })).toEqual({
    deferred: ["total"],
    issues: [{ code: "read_only", path: ["total"] }],
  });
});

it("keeps both sides of a step check together while a date is malformed", () => {
  const plan = createDraftPlanner({
    formatVersion: 2,
    steps: [
      {
        id: "stay",
        fields: [
          { id: "start", type: "date", label: "Start" },
          { id: "end", type: "date", label: "End" },
        ],
        checks: [
          {
            id: "ordered",
            assert: {
              op: "compare_fields",
              left: { field: "start" },
              right: { field: "end" },
              comparison: "lt",
            },
          },
        ],
      },
    ],
  });
  expect(plan({ start: "2026-05-", end: "2026-05-04" }).deferred).toEqual(["start", "end"]);
});
