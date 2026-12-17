import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseWorkflow } from "../workflow-yaml.mjs";

const workflowDir = fileURLToPath(new URL("../../.github/workflows/", import.meta.url));

void test("reads every repository workflow with scalars as strings", () => {
  for (const name of readdirSync(workflowDir)) {
    const workflow = parseWorkflow(readFileSync(join(workflowDir, name), "utf8"));
    assert.equal(typeof workflow.jobs, "object", name);
  }
  assert.deepEqual(parseWorkflow("on: push\njobs:\n  a:\n    if: false\n"), {
    on: "push",
    jobs: { a: { if: "false" } },
  });
});

void test("refuses YAML that GitHub would reject or that has no single reading", () => {
  assert.throws(() => parseWorkflow("jobs: {}\n---\njobs: {}\n"), /multiple documents/);
  assert.throws(() => parseWorkflow("a: 1\na: 2\n"), /unique/);
  assert.throws(() => parseWorkflow("a:\n\t- x\n"), /Tabs/);
  // A warning is a problem too: unquoted, `!cancelled()` is an unknown tag, not a condition.
  assert.throws(() => parseWorkflow("if: !cancelled()\n"), /Unresolved tag/);
});
