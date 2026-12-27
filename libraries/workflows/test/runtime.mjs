import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { createWorkflows, WorkflowsError } from "@makerkit/workflows";
import { createTestWorkflows } from "@makerkit/workflows-testing";
import { startWorker } from "./local-worker.mjs";
const db = await createTestWorkflows();
const seen = [];
const action = (type, execute, options = {}) => ({
  type,
  kind: "action",
  version: 1,
  execute,
  ...options,
});
const registry = [
  action("start", ({ input }) => ({ output: input }), { kind: "trigger" }),
  action(
    "check",
    ({ config, input }) => ({ port: input.budget >= config.minimum ? "yes" : "no" }),
    {
      kind: "condition",
      ports: () => ({
        inputs: [{ id: "in" }],
        outputs: [{ id: "yes" }, { id: "no", fallback: true }],
      }),
    },
  ),
  action(
    "notify",
    ({ executionKey, attempt }) => {
      seen.push(executionKey);
      if (attempt === 1) throw new WorkflowsError("RETRY", "busy");
      return {};
    },
    { retry: { limit: 1, delayMs: 500 }, replaySafe: true },
  ),
  action("absolute", () => ({
    wait: { kind: "timer", until: new Date(Date.now() + 1250).toISOString() },
  })),
  action("pause", () => ({
    wait: { kind: "timer", relative: true, until: new Date(Date.now() + 1200).toISOString() },
  })),
  action(
    "review",
    ({ config }) => ({
      wait: {
        kind: "event",
        subject: "deal",
        revision: "1",
        until: new Date(Date.now() + config.timeout).toISOString(),
        timeoutPort: "late",
      },
    }),
    {
      kind: "event",
      ports: () => ({
        inputs: [{ id: "in" }],
        outputs: [{ id: "ok" }, { id: "late", fallback: true }],
      }),
    },
  ),
  action("stop", () => {
    throw new WorkflowsError("PERMANENT", "refused");
  }),
  action("done", () => ({})),
];
const service = createWorkflows({
  store: db.store,
  registry,
  provider: "cloudflare",
  actorId: "worker",
  authorize: () => true,
});
const client = service.forTenant("north");
const arrived = Promise.withResolvers(),
  release = Promise.withResolvers();
let intercept = false;
const worker = await startWorker(async (p) => {
  const result = await client.tick(p.runId, p.generation);
  if (intercept && result.event) {
    intercept = false;
    arrived.resolve(result.event);
    await release.promise;
  }
  return result;
});
const { provider } = worker;
function graph(minimum, extra, timeout) {
  const nodes = ["start", "check", ...extra, "notify", "review", "done", "stop"].map((type) => ({
    type,
    name: type,
    id: type,
    version: 1,
    config: { minimum, timeout },
  }));
  const edges = [];
  const link = (source, target, output = "out") =>
    edges.push({ source, target, output, id: "edge" + edges.length, input: "in" });
  link("start", "check");
  link("check", extra[0] ?? "notify", "yes");
  if (extra.length) link(extra[0], "notify");
  link("check", "review", "no");
  link("review", "done", "ok");
  link("review", "stop", "late");
  return { schema: 1, name: "lead", mode: "automation", revision: "", id: "crm", nodes, edges };
}
async function until(fn, want) {
  for (let i = 0; i < 160; i++) {
    const state = await fn();
    if (state === want) return;
    await sleep(100);
  }
  assert.equal(await fn(), want);
}
let revision = "";
async function launch(minimum, extra = [], timeout = 30000) {
  const key = crypto.randomUUID();
  revision = (
    await client.publish({
      key,
      draft: { definition: graph(minimum, extra, timeout) },
      expectedRevision: revision,
    })
  ).revision;
  const run = await client.start({ key, input: { budget: 7500 }, workflowId: "crm" });
  assert.equal((await client.dispatch(provider)).status, "done");
  return run;
}
try {
  const a = await launch(5000, ["pause"]);
  const b = await launch(9000);
  await until(async () => (await client.run(b.id)).status, "waiting");
  await provider.send({ kind: "wake", event: "resume-3", instanceId: b.instanceId, generation: 0 });
  await sleep(300);
  assert.equal((await client.run(b.id)).status, "waiting");
  await client.signal({ runId: b.id, node: "review", subject: "deal", revision: "1", port: "ok" });
  await client.dispatch(provider);
  await until(() => provider.status(b.instanceId), "complete");
  await until(() => provider.status(a.instanceId), "complete");
  assert.deepEqual(
    (await client.attempts(a.id)).items.map((a) => a.node),
    ["start", "check", "pause", "pause", "notify", "notify"],
  );
  assert.deepEqual(
    (await client.attempts(b.id)).items.map((a) => a.node),
    ["start", "check", "review", "review", "done"],
  );
  assert.equal(seen.length, 2);
  assert.equal(seen[0], seen[1]);
  // A second definition on the very same Worker, including an absolute deadline.
  const alternate = { ...graph(5000, ["absolute"], 30000), id: "second" };
  await client.publish({
    draft: { definition: alternate },
    expectedRevision: "",
    key: "new-definition",
  });
  const alternateRun = await client.start({
    workflowId: "second",
    key: "second",
    input: { budget: 7500 },
  });
  await client.dispatch(provider);
  await provider.send({
    kind: "create",
    tenantId: "north",
    runId: alternateRun.id,
    instanceId: alternateRun.instanceId,
    generation: 0,
  });
  await until(() => provider.status(alternateRun.instanceId), "complete");
  assert.equal((await client.run(alternateRun.id)).status, "completed");
  assert.equal(seen.length, 4);
  intercept = true;
  const early = await launch(9000);
  // Hold the step.do response until the durable signal and provider wake are both accepted.
  await until(async () => (await client.run(early.id)).status, "waiting");
  assert.equal(await arrived.promise, "resume-3");
  await client.signal({
    runId: early.id,
    node: "review",
    subject: "deal",
    revision: "1",
    port: "ok",
  });
  await client.dispatch(provider);
  release.resolve();
  await until(() => provider.status(early.instanceId), "complete");
  const c = await launch(9000, [], 1200);
  await until(() => provider.status(c.instanceId), "errored");
  assert.equal((await client.run(c.id)).status, "failed");
  const d = await launch(9000);
  await until(async () => (await client.run(d.id)).status, "waiting");
  await client.cancel(d.id);
  await client.dispatch(provider);
  await until(() => provider.status(d.instanceId), "terminated");
  console.log(
    "Miniflare passed: two revisions, branches, sleep, transient retries, event verification, timeout, permanent refusal and cancellation",
  );
} finally {
  release.resolve();
  await worker.close();
  await db.close();
}
