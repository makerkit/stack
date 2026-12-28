import { createTestDatabase } from "@makerkit/stack-kit/testing";
import { fakeClock } from "@makerkit/stack-kit/testing/clock";
import { migrations, postgresWorkflowsStore } from "@makerkit/workflows-postgres";
import {
  createWorkflows,
  memoryWorkflowsStore,
  type Action,
  type Result,
  type Signal,
} from "@makerkit/workflows";
import { fail, snapshot, type Workflow, type Data } from "@makerkit/workflows-core";

export async function createTestWorkflows(options: { schema?: string } = {}) {
  const db = await createTestDatabase({ migrations, ...options });
  return {
    store: postgresWorkflowsStore(db.executor, options),
    executor: db.executor,
    close: () => db.close(),
  };
}
export async function testWorkflow<C>(options: {
  definition: Workflow;
  input: Data;
  registry: readonly Action<C>[];
  context: C;
  start?: string;
  fixtures?: Record<string, Result>;
  manual?: boolean;
  variables?: Data;
  contextFields?: import("@makerkit/workflows-core").Field[];
  summarize?: import("@makerkit/workflows").Options<C>["summarize"];
}) {
  const clock = fakeClock(options.start ?? "2027-01-01T00:00:00Z");
  const calls: { node: string; input: Data; executionKey: string; attempt: number }[] = [];
  const results: { node: string; result: Result }[] = [];
  let index = 0;
  const registry: Action<C>[] = options.registry.map((spec) => ({
    ...spec,
    execute: async (req) => {
      calls.push({
        node: req.step.id,
        input: snapshot(req.input),
        executionKey: req.executionKey,
        attempt: req.attempt,
      });
      const response = options.fixtures?.[req.step.id];
      const result = response ?? (spec.simulate ? await spec.simulate(req) : fail("UNAVAILABLE"));
      results.push({ node: req.step.id, result: snapshot(result) });
      return result;
    },
  }));
  const client = createWorkflows({
    store: memoryWorkflowsStore(),
    clock,
    ...(options.summarize ? { summarize: options.summarize } : {}),
    variables: () => options.variables ?? {},
    contextFields: options.contextFields ?? [],
    actorId: "simulator",
    id: () => "sim-" + ++index,
    registry,
    context: options.context,
    authorize: () => true,
  }).forTenant("simulation");
  await client.publish({
    draft: { definition: options.definition },
    expectedRevision: "",
    key: "publish",
  });
  const { id } = await client.start({
    workflowId: options.definition.id,
    input: options.input,
    key: "start",
  });
  const resume = () => client.drive(id);
  if (!options.manual) await resume();
  return {
    client: client as import("@makerkit/workflows").WorkflowsClient<C>,
    id,
    clock,
    calls,
    results,
    resume,
    step: () => client.tick(id),
    state: () => client.run(id),
    attempts: () => client.attempts(id, { limit: 100 }),
    advance(ms: number) {
      clock.advance(ms);
      return resume();
    },
    async signal(signal: Omit<Signal, "runId">) {
      await client.signal({ ...signal, runId: id });
      return resume();
    },
  };
}
