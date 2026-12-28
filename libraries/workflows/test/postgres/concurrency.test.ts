import { it, expect } from "vite-plus/test";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { migrate } from "@makerkit/stack-kit/sql";
import { fakeClock } from "@makerkit/stack-kit/testing/clock";
import { createWorkflows, type Provider, type Workflow } from "@makerkit/workflows";
import { postgresWorkflowsStore, migrations } from "@makerkit/workflows-postgres";
import { drizzleWorkflows } from "@makerkit/workflows-drizzle";

const connectionString = process.env.STACK_TEST_DATABASE_URL;
if (!connectionString && process.env.CI) throw Error("Set STACK_TEST_DATABASE_URL");
const graph: Workflow = {
  id: "lead",
  revision: "",
  name: "Lead",
  schema: 1,
  mode: "automation",
  nodes: [
    { id: "event", type: "lead", name: "Lead", version: 1, config: {} },
    { id: "effect", type: "write", name: "Save", version: 1, config: {} },
  ],
  edges: [{ id: "next", source: "event", target: "effect", input: "in", output: "out" }],
};
it.skipIf(!connectionString)(
  "commits acceptance and outbox together and fences competing postgres and drizzle operations",
  async () => {
    const pool = new Pool({ connectionString, max: 6, statement_timeout: 10000 });
    const schema = "wf_" + crypto.randomUUID().replaceAll("-", "");
    const executor = fromPg(pool),
      orm = drizzle(pool);
    let created = false;
    try {
      await pool.query(`CREATE SCHEMA "${schema}"`);
      created = true;
      await migrate({ executor, schema, migrations });
      await pool.query(`CREATE TABLE "${schema}".effects (run text PRIMARY KEY)`);
      const clock = fakeClock();
      const bridge = drizzleWorkflows(orm, { schema });
      const [first, second] = [postgresWorkflowsStore(executor, { schema }), bridge.store].map(
        (store) =>
          createWorkflows({
            store,
            provider: "remote",
            context: null,
            actorId: "service",
            authorize: () => true,
            registry: [
              { type: "lead", kind: "trigger", version: 1, execute: () => ({}) },
              {
                type: "write",
                kind: "action",
                version: 1,
                transactional: true,
                async execute({ tx, runId, input }) {
                  await tx!.query(`INSERT INTO "${schema}".effects VALUES ($1)`, [runId]);
                  if (input.rollback) throw Error("abort action");
                  return {};
                },
              },
            ],
            clock,
          }).forTenant("north"),
      );
      const client = first!,
        other = second!;
      const draft = { definition: graph };
      await client.save({ draft, key: "draft", expectedRevision: "" });
      async function race<T>(
        task: (i: number, tx: import("@makerkit/stack-kit/sql").SqlExecutor) => Promise<T>,
      ) {
        const barrier = Promise.withResolvers<void>();
        let joined = 0;
        return Promise.allSettled(
          [0, 1].map((i) =>
            executor.transaction(async (tx) => {
              await tx.query("SELECT pg_backend_pid()", []);
              if (++joined === 2) barrier.resolve();
              await barrier.promise;
              return task(i, tx);
            }),
          ),
        );
      }
      const edits = await race((i, tx) =>
        client.inTransaction(tx).publish({ draft, expectedRevision: "1", key: "author" + i }),
      );
      expect(edits.filter((e) => e.status === "fulfilled")).toHaveLength(1);
      expect(edits.find((e) => e.status === "rejected")?.reason).toMatchObject({
        code: "CONFLICT",
      });
      const event = {
        type: "lead",
        version: 1,
        key: "event",
        eventTime: clock.now().toISOString(),
        sourceId: "form",
        input: {},
      };
      await expect(
        orm.transaction(async (tx) => {
          await bridge.join(other, tx).accept(event);
          throw Error("abort");
        }),
      ).rejects.toThrow("abort");
      expect((await client.runs()).items).toHaveLength(0);
      expect((await client.commands("pending")).items).toHaveLength(0);
      const deliveries = await race((_i, tx) => client.inTransaction(tx).accept(event));
      expect(deliveries[0]).toMatchObject({ status: "fulfilled" });
      expect(deliveries[0]).toEqual(deliveries[1]);
      expect((await other.runs()).items).toHaveLength(1);
      const [run] = (await client.runs()).items;
      const ids = new Set<string>(),
        entered = Promise.withResolvers<void>(),
        reply = Promise.withResolvers<void>();
      const provider: Provider = {
        name: "remote",
        async send(command) {
          ids.add(command.instanceId);
          entered.resolve();
          await reply.promise;
        },
      };
      const lost = client.dispatch(provider, 1000);
      await entered.promise;
      expect(await other.dispatch(provider)).toEqual({ status: "idle" });
      clock.advance(1001);
      expect(
        await other.dispatch({
          name: "remote",
          async send(c) {
            ids.add(c.instanceId);
          },
        }),
      ).toEqual({ status: "done" });
      reply.resolve();
      expect(await lost).toEqual({ status: "lease_lost" });
      expect(ids.size).toBe(1);
      await client.tick(run!.id);
      await Promise.all([client.drive(run!.id), other.drive(run!.id)]);
      expect((await client.run(run!.id)).status).toBe("completed");
      expect((await client.attempts(run!.id)).items).toHaveLength(2);
      const failed = await client.start({
        key: "rollback",
        workflowId: "lead",
        input: { rollback: true },
      });
      expect((await client.drive(failed.id)).status).toBe("failed");
      expect((await pool.query(`SELECT run FROM "${schema}".effects`)).rows).toEqual([
        { run: run!.id },
      ]);
      const durable = createWorkflows({
        store: bridge.store,
        actorId: "service",
        context: null,
        authorize: () => true,
        clock,
        registry: [
          {
            type: "gate",
            version: 1,
            kind: "trigger",
            execute: () => ({
              wait: {
                kind: "event",
                subject: "r1",
                revision: "7",
                until: new Date(clock.now().getTime() + 30000).toISOString(),
              },
            }),
            ports: () => ({ inputs: [], outputs: [{ id: "yes" }, { id: "no", fallback: true }] }),
          },
          { type: "end", version: 1, kind: "end", execute: () => ({}) },
        ],
      }).forTenant("north");
      const definition: Workflow = {
        ...graph,
        id: "gate",
        nodes: ["gate", "yes", "no"].map((id) => ({
          id,
          name: id,
          type: id === "gate" ? "gate" : "end",
          version: 1,
          config: {},
        })),
        edges: ["yes", "no"].map((output) => ({
          source: "gate",
          target: output,
          id: "to-" + output,
          input: "in",
          output,
        })),
      };
      await durable.publish({ draft: { definition }, expectedRevision: "", key: "gate" });
      const waiting = await durable.start({ workflowId: "gate", key: "open", input: {} });
      await durable.drive(waiting.id);
      const signal = { runId: waiting.id, node: "gate", subject: "r1", revision: "7", port: "yes" };
      await expect(durable.signal({ ...signal, revision: "6" })).rejects.toMatchObject({
        code: "CONFLICT",
      });
      const responses = await race((i, tx) =>
        durable.inTransaction(tx).signal({ ...signal, port: i === 0 ? "yes" : "no" }),
      );
      expect(responses.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const port = responses[0]!.status === "fulfilled" ? "yes" : "no";
      clock.advance(30001);
      await durable.drive(waiting.id);
      expect((await durable.run(waiting.id)).node).toBe(port);
      expect(await durable.signal({ ...signal, port })).toEqual({ status: "duplicate" });
      const cancelled = await durable.start({ workflowId: "gate", key: "stop", input: {} });
      await durable.drive(cancelled.id);
      await durable.cancel(cancelled.id);
      await expect(durable.signal({ ...signal, runId: cancelled.id })).rejects.toMatchObject({
        code: "CONFLICT",
      });
    } finally {
      try {
        if (created) await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      } finally {
        await pool.end();
      }
    }
  },
);
