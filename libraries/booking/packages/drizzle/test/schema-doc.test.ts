import { readFileSync } from "node:fs";
import { expect, it } from "vite-plus/test";

it("DZ4 documents that typed schema writes bypass command invariants", () => {
  const source = readFileSync(new URL("../src/schema.ts", import.meta.url), "utf8");

  expect(source).toContain("Typed writes bypass command invariants");
  expect(source).toContain("allocations unrelated to their booking");
  expect(source).toContain("read-only by contract");
});

it("DC4/DC5 documents search_path and destructive push hazards", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  expect(readme).toContain("options=-csearch_path%3Dpublic");
  expect(readme).toContain('PostgreSQL\'s default `"$user", public`');
  expect(readme).toContain("NEW application tables after booking installation");
  expect(readme).toContain("DROP SCHEMA CASCADE");
  expect(readme).toContain("mutate booking defaults");
});
