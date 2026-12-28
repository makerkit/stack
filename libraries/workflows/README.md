# MakerKit Workflows

Let a customer decide which enquiries go to sales, which need review and when to follow up. You register the operations once. Each customer publishes a graph made from those operations. A run keeps its original version even when someone edits the graph tomorrow.

Use an **automation** to run a sequence of actions from one trigger. Use a **[state machine](docs/recipes.md)** to check whether an application record may move between states. Your application authorizes the transition and writes the record.

[Quickstart](#route-your-first-lead) · [Packages](#choose-packages) · [Editor and worker](#add-an-editor-persistence-and-a-worker) · [Recovery](docs/operations.md) · [API](#api-reference)

## Route your first lead

Run this as an ESM TypeScript module with Node 24 in the built Stack workspace. The memory store is for exploration and tests. The demo actor and input are synthetic.

<!-- snippet:preamble -->

```ts
import {
  createWorkflows,
  defineAction,
  memoryWorkflowsStore,
  type Workflow,
} from "@makerkit/workflows";

const definition: Workflow = {
  schema: 1,
  id: "intake",
  name: "Route a lead",
  revision: "",
  mode: "automation",
  nodes: [
    { id: "lead", name: "Received", type: "submitted", version: 1, config: {} },
    { id: "queue", name: "Choose queue", type: "route", version: 1, config: { minimum: 5000 } },
  ],
  edges: [{ id: "next", source: "lead", output: "out", target: "queue", input: "in" }],
};
function amount(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw Error("Invalid amount");
  return value;
}
const submitted = defineAction({
  type: "submitted",
  version: 1,
  kind: "trigger",
  input: (data) => ({ budget: amount(data.budget) }),
  execute: ({ input }) => ({ output: input }),
  simulate: ({ input }) => ({ output: input }),
});
const route = defineAction({
  type: "route",
  version: 1,
  kind: "action",
  capability: "crm.route",
  input: (data) => ({ budget: amount(data.budget) }),
  config: (data) => ({ minimum: amount(data.minimum) }),
  execute: ({ input, config }) => ({
    output: { queue: input.budget >= config.minimum ? "sales" : "review" },
  }),
  simulate: ({ input, config }) => ({
    output: { queue: input.budget >= config.minimum ? "sales" : "review" },
  }),
});
const registry = [submitted, route];
const workflows = createWorkflows({
  registry,
  context: undefined,
  store: memoryWorkflowsStore(),
  actorId: "demo",
  authorize: ({ actor }) => actor.tenantId === "studio" && actor.actorId === "demo",
  summarize: ({ output }) => (typeof output.queue === "string" ? { output: output.queue } : {}),
});
const studio = workflows.forTenant("studio");
const published = await studio.publish({
  draft: { definition },
  key: "publish-1",
  expectedRevision: "",
});
const input = { budget: 7500 };
const run = await studio.start({ workflowId: "intake", input, key: "submission-42" });
await studio.drive(run.id);
const attempts = await studio.attempts(run.id);
console.log(published.revision, attempts.items.at(-1)?.output); // 1 sales
```

### Change the rule and replay the first submission

Continue in the same module. Increase the minimum to $9,000 and publish against the revision you just received. The same $7,500 budget now routes to review. Replaying the first request still returns the original sales run.

```ts
const edited = structuredClone(definition);
edited.nodes.find((node) => node.id === "queue")!.config.minimum = 9000;
await studio.publish({
  draft: { definition: edited },
  key: "publish-2",
  expectedRevision: published.revision,
});
const replay = await studio.start({ workflowId: "intake", input, key: "submission-42" });
const next = await studio.start({ workflowId: "intake", input, key: "submission-43" });
await studio.drive(next.id);
const history = await studio.attempts(next.id);
console.log(replay.id === run.id, replay.revision, next.revision); // true 1 2
console.log(history.items.at(-1)?.output); // review
```

For real intake, use [transactional event acceptance](docs/application.md#trigger-from-an-existing-transaction). It records the event, matched runs and dispatch work as part of the original application write. Keep the same event key and payload across retries.

### Test without business writes

For a dry run, provide a simulation function or a fixture for every action. A missing simulator fails the step. No live handler is used as a fallback.

```ts
import { testWorkflow } from "@makerkit/workflows-testing";

const preview = await testWorkflow({
  definition,
  registry,
  context: undefined,
  input: { budget: 1200 },
});
console.log(preview.results.at(-1)?.result.output); // { queue: "review" }
```

The simulator exposes `calls`, `results`, `attempts()`, `state()`, `step()`, `advance(ms)` and `signal()`. Set `manual: true` to pause before the first step. Give it synthetic context and sanitized inputs. Keep parser, matcher, transform and validation callbacks pure.

## Choose packages

Use workspace links during development. These packages are prepared for distribution. The following commands describe installation **after publication**. Install only the adapters you use.

```sh
pnpm add @makerkit/workflows @makerkit/workflows-core
pnpm add @makerkit/workflows-postgres @makerkit/stack-kit pg
pnpm add @makerkit/workflows-drizzle drizzle-orm
pnpm add @makerkit/workflows-cloudflare
pnpm add -D @makerkit/workflows-testing @electric-sql/pglite
```

[Core](packages/core/README.md) exposes browser-safe data and validation. [Workflows](packages/workflows/README.md) owns execution policy. [PostgreSQL](packages/postgres/README.md) stores application state. [Drizzle](packages/drizzle/README.md) joins your existing transaction. [Cloudflare](packages/cloudflare/README.md) drives persistent execution. [Testing](packages/testing/README.md) supplies simulation and PGlite. The SDK has no dependency on an editor or a particular execution provider.

## Add an editor, persistence and a worker

```text
Workflow Builder → authorized server → draft + separate layout → immutable version
Forms or application write → transaction → event receipt + pinned runs + dispatch work
                                                   ↓ commit
dispatcher → Workflow binding → durable steps → application tick → PostgreSQL
                                               ↑
reviewer → decision transaction → signal + wake work → provider event
```

1. [Connect an application and the editor](docs/application.md). Bind actor, tenant, access revision and server registry. Publish a change without disturbing earlier runs.
2. [Add storage](packages/postgres/README.md) or [join Drizzle](packages/drizzle/README.md). Use `accept` in your existing write transaction. Keep provider calls outside.
3. [Run on Cloudflare](packages/cloudflare/README.md). Set the service provider to `cloudflare` before accepting work. Keep the dispatcher running independently of incoming requests.
4. [Choose a recipe](docs/recipes.md). Start with the lead form, then add approvals, appointment reminders, support routing or imports.
5. [Operate and recover](docs/operations.md). Monitor the dispatch queue, protect retries, meter usage and plan upgrades.

## Run the repository examples

Run `pnpm test:unit` in `libraries/workflows` to exercise the shared unit suite
against [linked TypeScript source](../../README.md#using-typescript-source-in-a-workspace)
without a build. Each individual Workflows package also exposes `pnpm typecheck`
and checks its export paths with `pnpm test:unit`.

For the compiled libraries, run `pnpm build` at the Stack root, then change to
`libraries/workflows` and run `pnpm test:unit:built`, `pnpm test:runtime` and
`node tools/benchmark.mjs`.

Give `pnpm test:postgres` a disposable `STACK_TEST_DATABASE_URL` with schema creation rights. It uses independent sessions, creates a random schema and drops that schema on exit. Without that variable the database suite skips locally and fails in CI. Runtime tests use Miniflare with an internal service binding. Nothing is deployed.

## API reference

| Need                        | Entry points                                                                                                                       |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Parse, validate and migrate | [parseWorkflow, validateWorkflow, migrateWorkflow, mapFields, firstMatch, transition](packages/core/api/index.api.md)              |
| Register and scope          | [defineAction, createWorkflows, forTenant, inTransaction](packages/workflows/api/index.api.md)                                     |
| Author                      | save, publish, recover, configure, restore, get, list, version, versions, history                                                  |
| Run                         | start, accept, tick, drive, run, runs, attempts, signal, cancel, retry                                                             |
| Operate                     | dispatch, commands, retryDispatch, reconcile, redrive                                                                              |
| Bind storage                | [migrations and postgresWorkflowsStore](packages/postgres/api/index.api.md), [drizzleWorkflows](packages/drizzle/api/index.api.md) |
| Bind execution              | [executeCloudflareWorkflow, cloudflareProvider](packages/cloudflare/api/index.api.md)                                              |
| Test                        | [testWorkflow, createTestWorkflows](packages/testing/api/index.api.md)                                                             |

Use `isWorkflowsError` and stable codes. `NOT_FOUND` can mean access was refused. A `KEY_CONFLICT` indicates that a key was reused with different data. Return safe application errors to the caller.
