import { it, expect } from "vite-plus/test";
import { fakeClock } from "@makerkit/stack-kit/testing/clock";
import {
  validateWorkflow,
  transition,
  snapshot,
  parseWorkflow,
  mapFields,
  firstMatch,
  interpolate,
  migrateWorkflow,
  resolve,
} from "@makerkit/workflows-core";
import {
  createWorkflows,
  defineAction,
  memoryWorkflowsStore,
  WorkflowsError,
  type Workflow,
  type Action,
  type Provider,
} from "@makerkit/workflows";
import { testWorkflow } from "@makerkit/workflows-testing";

function graph(): Workflow {
  return {
    schema: 1,
    revision: "",
    mode: "automation",
    name: "Intake",
    id: "lead",
    meta: { source: "form" },
    nodes: ["visit", "ping"].map((type) => ({
      type,
      version: 1,
      id: type,
      name: type,
      config: {},
    })),
    edges: [{ id: "next", source: "visit", target: "ping", output: "out", input: "in" }],
  };
}
const trigger: Action<null> = {
  type: "visit",
  version: 1,
  kind: "trigger",
  execute: ({ input }) => ({ output: input }),
  simulate: ({ input }) => ({ output: input }),
  fields: () => [{ id: "name", type: "text" }],
};
const ping: Action<null> = {
  type: "ping",
  kind: "action",
  version: 1,
  execute: () => ({}),
  simulate: () => ({}),
};
const registry = [trigger, ping];
const start = { workflowId: "lead", key: "event", input: { name: "Alex" } };
async function setup(action: Action<null> = ping) {
  let permitted = true;
  const clock = fakeClock(),
    store = memoryWorkflowsStore();
  const options = {
    context: null,
    actorId: "user",
    provider: "worker",
    clock,
    store,
    authorize: () => permitted,
    registry: [trigger, action],
  };
  const service = createWorkflows(options);
  const client = service.forTenant("north");
  const draft = { definition: graph() };
  const publish = { draft, expectedRevision: "", key: "create" };
  await client.publish(publish);
  return {
    clock,
    options,
    store,
    client,
    publish,
    service,
    deny: () => {
      permitted = false;
    },
  };
}
it("round trips and migrates only explicit configurations", () => {
  const original = graph();
  expect(
    parseWorkflow({ ...original, schema: 0 }, new Map([[0, (v) => ({ ...v, schema: 1 })]])),
  ).toEqual(original);
  expect(parseWorkflow(JSON.stringify(original))).toEqual(original);
  const next = migrateWorkflow(original, [
    { ...ping, version: 2, migrate: (old) => ({ from: old.version }) },
  ]);
  expect(next.nodes[1]).toMatchObject({ id: "ping", config: { from: 1 }, version: 2 });
  expect(validateWorkflow(next, registry)[0]?.code).toBe("registration");
  expect(validateWorkflow(original, registry)).toEqual([]);
  for (const v of [
    NaN,
    () => 1,
    BigInt(1),
    new Date(),
    JSON.parse('{"__proto__":1}'),
    {
      get key() {
        throw Error("invoked");
      },
    },
  ])
    expect(() => snapshot(v)).toThrow(WorkflowsError);
  expect(validateWorkflow({ ...original, schema: 2 }, registry)[0]?.code).toBe("schema");
});
it("rejects ambiguous automation and accepts explicitly guarded backward machine edges", () => {
  const w = graph();
  w.edges.push({ ...w.edges[0]!, id: "back", source: "ping", target: "visit" });
  expect(validateWorkflow(w, registry).map((i) => i.code)).toContain("cycle");
  const state: Workflow = {
    ...w,
    mode: "machine",
    initial: "visit",
    edges: w.edges.map((e) => ({ ...e, permission: "edit", guard: "active" })),
  };
  expect(
    validateWorkflow(
      state,
      registry.map((s) => ({ ...s, kind: "state" })),
    ),
  ).toEqual([]);
  expect(transition(state, "ping", "back", (p, g) => p === "edit" && g === "active")).toBe("visit");
  expect(() => transition(state, "ping", "back", () => false)).toThrow();
  expect(() => transition(state, "ping", "back", (async () => false) as never)).toThrow();
  state.nodes[1]!.final = true;
  expect(transition(state, "ping", "back", () => true)).toBe("visit");
  w.edges[0]!.target = "missing";
  expect(validateWorkflow(w, registry).map((i) => i.code)).toContain("endpoint");
});
it("checks predecessor visibility, types, ordered routes, defaults and transformations", () => {
  const ref = { kind: "variable", source: "visit", field: "name" } as const;
  const w = graph(),
    node = w.nodes[1]!;
  node.config.mapping = { value: { value: ref, transform: "caps" } };
  const mapped: Action<null> = {
    ...ping,
    destinations: [{ id: "value", type: "text", required: true }],
    transforms: [{ id: "caps", type: "text", apply: (v) => String(v).toUpperCase() }],
  };
  expect(validateWorkflow(w, [trigger, mapped])).toEqual([]);
  expect(
    mapFields(mapped.destinations!, node.config.mapping, mapped.transforms, { visit: start.input }),
  ).toEqual({ value: "ALEX" });
  expect(() =>
    mapFields(mapped.destinations!, node.config.mapping, mapped.transforms, {}),
  ).toThrow();
  expect(interpolate(["Hi ", ref], { visit: start.input })).toBe("Hi Alex");
  expect(resolve({ visit: { record: { name: "A" } } }, { ...ref, field: "record.name" })).toBe("A");
  for (const value of [true, { ...ref, source: "ping" }, { ...ref, field: "other" }]) {
    node.config.mapping = { value: { value } };
    expect(validateWorkflow(w, [trigger, mapped])).not.toEqual([]);
  }
  const cases = [
    { when: 1, port: "one" },
    { when: 2, port: "two" },
  ];
  expect(firstMatch(cases, () => true, "other")).toBe("one");
  expect(firstMatch(cases, () => false, "other")).toBe("other");
});
it("maintains immutable revisions, receipts, scoped cursors and enablement", async () => {
  const { client, publish, service } = await setup();
  const run = await client.start(start);
  expect((await client.start(start)).id).toBe(run.id);
  await expect(client.start({ ...start, input: {} })).rejects.toMatchObject({
    code: "KEY_CONFLICT",
  });
  await expect(service.forTenant("other").run(run.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  const next = graph();
  next.nodes[1]!.name = "Edited";
  const edit = { draft: { definition: next }, expectedRevision: "1", key: "edit" };
  await client.save(edit);
  expect(await client.recover("edit")).toEqual({ workflowId: "lead", revision: "2" });
  await expect(client.publish({ ...edit, key: "lost" })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  await client.publish({ ...edit, key: "publish", expectedRevision: "2" });
  expect((await client.run(run.id)).revision).toBe("1");
  expect((await client.version("lead", "1")).definition).toEqual({
    ...publish.draft.definition,
    revision: "1",
  });
  const first = await client.versions("lead", { limit: 1 });
  expect(
    (await client.versions("lead", { cursor: first.nextCursor })).items[0]?.definition.revision,
  ).toBe("1");
  await expect(client.runs({ cursor: first.nextCursor })).rejects.toThrow();
  await client.restore("lead", "1", "3", "restore");
  expect((await client.get("lead")).active).toBe("3");
  await client.configure("lead", "4", "disable");
  await expect(client.start({ ...start, key: "disabled" })).rejects.toThrow();
  await client.configure("lead", "5", "archive");
  await expect(client.configure("lead", "6", "enable")).rejects.toThrow();
  expect((await client.history("lead")).items).toHaveLength(6);
  expect((await client.drive(run.id)).status).toBe("completed");
});
it("refuses revoked permissions, missing capabilities, mutated event receipts and unbounded recursion", async () => {
  const { client, deny, options } = await setup();
  const event = {
    type: "visit",
    version: 1,
    key: "1",
    sourceId: "receipt",
    eventTime: new Date().toISOString(),
    input: {},
  };
  const runs = await client.accept(event);
  expect(await client.accept(event)).toEqual(runs);
  await expect(client.accept({ ...event, depth: 10 })).rejects.toThrow();
  await expect(client.accept({ ...event, input: { other: true } })).rejects.toThrow();
  const different = createWorkflows({ ...options, registry: [trigger] }).forTenant("north");
  expect((await different.drive(runs[0]!)).status).toBe("failed");
  deny();
  await expect(client.accept(event)).rejects.toThrow();
  await expect(client.retry(runs[0]!)).rejects.toThrow();
});
it("does not auto-replay uncertain external effects", async () => {
  let count = 0;
  const { client } = await setup({
    ...ping,
    execute() {
      count++;
      throw Error("private");
    },
  });
  const run = await client.start(start);
  await Promise.all([client.drive(run.id), client.drive(run.id)]);
  expect((await client.run(run.id)).status).toBe("uncertain");
  await expect(client.retry(run.id)).rejects.toThrow();
  expect(JSON.stringify(await client.attempts(run.id))).not.toContain("private");
  expect(count).toBe(1);
});
it("stably keys safe retries, exhaustion, explicit restart and stale provider generations", async () => {
  const seen = new Set<string>();
  const { client, clock } = await setup({
    ...ping,
    replaySafe: true,
    retry: { limit: 1, delayMs: 10 },
    execute({ executionKey, attempt }) {
      seen.add(executionKey);
      if (attempt <= 2) throw new WorkflowsError("RETRY", "busy");
      return {};
    },
  });
  const r = await client.start(start);
  expect((await client.drive(r.id)).status).toBe("waiting");
  clock.advance(11);
  expect((await client.drive(r.id)).status).toBe("failed");
  await client.retry(r.id);
  expect((await client.tick(r.id, 0)).status).toBe("cancelled");
  expect((await client.drive(r.id)).status).toBe("completed");
  expect(seen.size).toBe(1);
  expect((await client.attempts(r.id)).items.map((i) => i.attempt)).toEqual([1, 1, 2, 3]);
});
it("reconciles lost acknowledgement and exhausted delivery under the original provider", async () => {
  const { client, clock, options } = await setup();
  const run = await client.start(start);
  const ids = new Set<string>();
  const provider: Provider = {
    name: "worker",
    async send(req) {
      ids.add(req.instanceId);
      throw Error("lost");
    },
    status: async () => "complete",
  };
  const other = createWorkflows({ ...options, provider: "other" }).forTenant("north");
  expect((await other.dispatch({ ...provider, name: "other" })).status).toBe("idle");
  for (let i = 0; i < 6; i++) {
    await client.dispatch(provider);
    clock.advance(100000);
  }
  const cmd = (await client.commands("exhausted")).items[0]!;
  await client.retryDispatch(cmd.id);
  await client.dispatch({
    ...provider,
    async send(req) {
      ids.add(req.instanceId);
    },
  });
  expect(ids.size).toBe(1);
  expect(await client.reconcile(run.id, provider)).toMatchObject({ diverged: true });
  const replacement = await client.redrive(run.id, provider, run.instanceId);
  expect(replacement.instanceId).not.toBe(run.instanceId);
  await expect(client.redrive(run.id, provider, run.instanceId)).rejects.toThrow();
  await client.cancel(run.id);
  expect((await client.tick(run.id)).status).toBe("cancelled");
});
it("requires explicit simulations and uses the trigger parser only once", async () => {
  let executions = 0;
  const typed = defineAction({
    type: "visit",
    kind: "trigger",
    version: 1,
    input: (v) => ({ name: (typeof v.name === "string" ? v.name : "") + "!" }),
    execute() {
      executions++;
      return {};
    },
    simulate: ({ input }) => ({ output: { name: input.name } }),
  });
  const sim = await testWorkflow({
    definition: graph(),
    input: start.input,
    registry: [
      typed,
      {
        type: "ping",
        version: 1,
        kind: "action",
        simulate: () => ({}),
        execute() {
          throw Error("live");
        },
      },
    ],
    context: undefined,
  });
  expect(sim.results[0]?.result.output).toEqual({ name: "Alex!" });
  expect(executions).toBe(0);
  const { simulate: _simulate, ...noSim } = ping;
  const missing = await testWorkflow({
    definition: graph(),
    input: {},
    registry: [trigger, noSim],
    context: null,
  });
  expect((await missing.state()).status).toBe("failed");
});

it("enforces application policy and retry budgets even with registry warnings", async () => {
  const { options, publish } = await setup();
  const action: Action<null> = {
    ...ping,
    retry: { limit: 2, delayMs: 5 },
    validate: () => [{ code: "advice", severity: "warning", message: "Optional" }],
  };
  const policy = createWorkflows({
    ...options,
    store: memoryWorkflowsStore(),
    registry: [trigger, action],
    limits: { retries: 1 },
    validate: () => [{ code: "policy", severity: "error", message: "Blocked" }],
  });
  expect(policy.validate(graph()).map((i) => i.code)).toEqual(["advice", "limit", "policy"]);
  await expect(policy.forTenant("north").publish(publish)).rejects.toMatchObject({
    code: "INVALID_DEFINITION",
  });
});
it("never re-enters an external handler with a missing result", async () => {
  let calls = 0;
  const { client } = await setup({
    ...ping,
    execute() {
      calls++;
      return undefined as never;
    },
  });
  const r = await client.start(start);
  expect((await client.drive(r.id)).status).toBe("uncertain");
  expect(calls).toBe(1);
});
it("checks combined signal output before consuming a one-shot continuation", async () => {
  const { options, clock } = await setup();
  const step: Action<null> = {
    ...trigger,
    execute: () => ({
      output: { a: "a".repeat(40000) },
      wait: {
        kind: "event",
        subject: "s",
        revision: "1",
        until: new Date(clock.now().getTime() + 60000).toISOString(),
      },
    }),
  };
  const client = createWorkflows({ ...options, registry: [step, ping] }).forTenant("north");
  const r = await client.start(start);
  expect((await client.drive(r.id)).status).toBe("waiting");
  const signal = { runId: r.id, node: "visit", subject: "s", revision: "1", port: "out" };
  await expect(client.signal({ ...signal, data: { b: "b".repeat(40000) } })).rejects.toMatchObject({
    code: "LIMIT",
  });
  expect((await client.commands("pending")).items.map((i) => i.kind)).toEqual(["create"]);
  await client.signal({ ...signal, data: { b: "ok" } });
  expect((await client.drive(r.id)).status).toBe("completed");
});
it("retains the same reservation across provider redrives", async () => {
  const { options } = await setup();
  const charges: string[] = [];
  const client = createWorkflows({
    ...options,
    quota: async ({ generation, operation }) => {
      charges.push(operation + generation);
    },
  }).forTenant("north");
  const provider: Provider = {
    name: "worker",
    send: async () => {},
    status: async () => "errored",
  };
  const r = await client.start(start);
  const next = await client.redrive(r.id, provider, r.instanceId);
  await client.redrive(r.id, provider, next.instanceId);
  expect((await client.drive(r.id)).status).toEqual("completed");
  expect(charges).toEqual(["reserve0", "settle0"]);
});
it("requires current permission for the original trigger even on replay", async () => {
  const { options, client } = await setup();
  const event = {
    type: "visit",
    version: 1,
    key: "first",
    sourceId: "source",
    input: {},
    eventTime: "2026-03-01T00:00:00Z",
  };
  await client.start(start);
  await client.accept(event);
  const denied = createWorkflows({
    ...options,
    authorize: ({ step }) => step?.type !== "visit",
  }).forTenant("north");
  await expect(denied.start(start)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(denied.accept(event)).rejects.toMatchObject({ code: "NOT_FOUND" });
});
it("isolates provider instance ids and command queues across scopes", async () => {
  const { options, publish } = await setup();
  const run = async (tenant: string) => {
    let n = 0;
    const client = createWorkflows({ ...options, id: () => String(++n) }).forTenant(tenant);
    await client.publish(publish);
    return client.start(start);
  };
  const a = await run("east"),
    b = await run("west");
  expect(a.id).toBe(b.id);
  expect(a.instanceId).not.toBe(b.instanceId);
  const other = createWorkflows({ ...options, provider: "other" }).forTenant("east");
  expect((await other.commands("pending")).items).toEqual([]);
});
it("fails impossible waits before recording a continuation", async () => {
  const { options, clock } = await setup();
  const step: Action<null> = {
    ...trigger,
    transactional: true,
    execute: () => ({
      output: { a: "x".repeat(65527) },
      wait: {
        kind: "event",
        subject: "s",
        revision: "1",
        until: new Date(clock.now().getTime() + 60000).toISOString(),
      },
    }),
  };
  const client = createWorkflows({ ...options, registry: [step, ping] }).forTenant("north");
  const r = await client.start(start);
  expect((await client.drive(r.id)).status).toBe("failed");
  expect(await client.run(r.id)).toMatchObject({ error: "LIMIT" });
});
it("does not terminate an instance that was never dispatched", async () => {
  const { client } = await setup();
  const r = await client.start(start);
  await client.cancel(r.id);
  const sent: string[] = [];
  const provider: Provider = {
    name: "worker",
    send: async (c) => {
      sent.push(c.kind);
    },
  };
  await client.dispatch(provider);
  expect((await client.dispatch(provider)).status).toBe("idle");
  expect(sent).toEqual([]);
});
it("fences the previous executor after an expired lease and provider replacement", async () => {
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const { client, clock } = await setup({
    ...ping,
    replaySafe: true,
    retry: { limit: 1, delayMs: 1 },
    execute: async () => {
      started.resolve();
      await release.promise;
      return {};
    },
  });
  const r = await client.start(start);
  const prior = client.drive(r.id);
  await started.promise;
  clock.advance(36000);
  await client.redrive(
    r.id,
    { name: "worker", send: async () => {}, status: async () => "errored" },
    r.instanceId,
  );
  release.resolve();
  await prior;
  expect(await client.run(r.id)).toMatchObject({ status: "running", generation: 1 });
  expect((await client.drive(r.id)).status).toBe("completed");
  expect((await client.run(r.id)).attempt).toBe(2);
});
it("keeps a resumable run when authorization is temporarily unavailable", async () => {
  const { client, options } = await setup();
  const r = await client.start(start);
  const offline = createWorkflows({
    ...options,
    authorize: ({ step }) => {
      if (step) throw Error("unavailable");
      return true;
    },
  }).forTenant("north");
  await expect(offline.tick(r.id)).rejects.toThrow("unavailable");
  expect((await client.run(r.id)).status).toBe("queued");
  expect((await client.drive(r.id)).status).toBe("completed");
});
it("rejects normalized calendar dates and malformed events even without a subscriber", async () => {
  const { client } = await setup();
  const evt = {
    key: "e",
    sourceId: "source",
    type: "absent",
    version: 1,
    eventTime: "2027-02-30T12:00:00Z",
    input: {},
  };
  await expect(client.accept(evt)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await expect(
    client.accept({ ...evt, eventTime: "2027-02-28T12:00:00Z", input: null as never }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
});

it("matches the authenticated source and rejects malformed parsers and predicates", async () => {
  const { options } = await setup();
  const scoped = (spec: Action<null>) =>
    createWorkflows({ ...options, registry: [spec, ping] }).forTenant("north");
  const event = {
    key: "input",
    type: "visit",
    version: 1,
    sourceId: "lead-1",
    eventTime: "2026-02-01T00:00:00Z",
    input: { name: "Alex" },
  };
  await expect(
    scoped({ ...trigger, parseInput: () => null as never }).accept(event),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await expect(
    scoped({ ...trigger, matches: (async () => false) as never }).accept(event),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  const client = scoped({ ...trigger, matches: (_input, _config, source) => source === "lead-1" });
  expect(await client.accept(event)).toHaveLength(1);
  expect(await client.accept({ ...event, key: "another", sourceId: "lead-2" })).toEqual([]);
  expect(() =>
    firstMatch([{ port: "yes", when: true }], (async () => false) as never, "no"),
  ).toThrow();
});
