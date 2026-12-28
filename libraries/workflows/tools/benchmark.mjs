import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
import { createTestWorkflows } from "@makerkit/workflows-testing";
import { createWorkflows } from "@makerkit/workflows";
import { parseWorkflow, validateWorkflow, indexWorkflow, resolve } from "@makerkit/workflows-core";
import { fakeClock } from "@makerkit/stack-kit/testing/clock";
const db = await createTestWorkflows();
const clock = fakeClock();
const registry = ["start", "check", "delay", "effect"].map((type) => ({
  type,
  version: 1,
  kind: { start: "trigger", check: "condition" }[type] ?? "action",
  ports:
    type === "check"
      ? () => ({ inputs: [{ id: "in" }], outputs: [{ id: "go" }, { id: "skip", fallback: true }] })
      : undefined,
  transactional: true,
  execute: ({ now }) => {
    if (type === "check") return { port: "go" };
    if (type === "delay")
      return { wait: { kind: "timer", until: new Date(Date.parse(now) + 86400000).toISOString() } };
    return {};
  },
}));
const client = createWorkflows({
  clock,
  registry,
  store: db.store,
  context: null,
  provider: "benchmark",
  actorId: "bot",
  authorize: () => true,
}).forTenant("performance");
try {
  for (const count of [10, 50, 100, 250]) {
    const id = "size" + count;
    const nodes = Array.from({ length: count }, (_, i) => ({
      id: "n" + i,
      type: ["start", "check", "delay"][i] ?? "effect",
      name: "step " + i,
      version: 1,
      config: {},
    }));
    const edges = nodes.slice(1).map((n, j) => ({
      id: "e" + j,
      source: "n" + (j === count - 2 ? 1 : j),
      target: n.id,
      input: "in",
      output: { 1: "go", [count - 2]: "skip" }[j] ?? "out",
    }));
    const w = { schema: 1, id, name: id, mode: "automation", revision: "", nodes, edges };
    const serialized = JSON.stringify(w);
    const results = { count };
    async function measure(name, fn, n = 1) {
      const start = performance.now();
      for (let i = 0; i < n; i++) await fn();
      results[name] = +((performance.now() - start) / n).toFixed(3);
    }
    await measure("parse", () => parseWorkflow(serialized), 20);
    await measure("validate", () => assert.equal(validateWorkflow(w, registry).length, 0), 20);
    await measure("index", () => indexWorkflow(w), 50);
    await measure(
      "resolve1000",
      () => {
        for (let i = 0; i < 1000; i++)
          resolve({ n0: { field: 1 } }, { source: "n0", field: "field" });
      },
      10,
    );
    await measure("publish", () =>
      client.publish({ draft: { definition: w }, key: id, expectedRevision: "" }),
    );
    let run;
    await measure("accept", async () => {
      run = await client.start({ key: id, workflowId: id, input: {} });
    });
    await measure("outbox", () => client.dispatch({ name: "benchmark", async send() {} }));
    await measure("execute", async () => {
      assert.equal((await client.drive(run.id)).status, "waiting");
      clock.advance(86400001);
      assert.equal((await client.drive(run.id)).status, "completed");
    });
    await measure("page", () => client.attempts(run.id, { limit: 50 }), 5);
    console.log(JSON.stringify(results));
  }
} finally {
  await db.close();
}
