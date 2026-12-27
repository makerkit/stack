# @makerkit/workflows-cloudflare

Use one [Workflow binding](https://developers.cloudflare.com/workflows/build/trigger-workflows/) per deployment environment. The Worker executes a stable interpreter. A private engine service owns the registry, authentication and application database. Alternatively, inject a function that calls the SDK directly inside the Worker.

## Wire a Worker

Use Workers types from Wrangler or the `@cloudflare/workers-types` development peer. The [complete example](https://github.com/makerkit/stack/blob/main/libraries/workflows/examples/worker.ts) exports a named class and refuses public HTTP requests. Only the Miniflare harness adds a control endpoint. Use a private service binding for `ENGINE`, with a tenant-authorized handler that accepts only run identity and generation and returns the result of `client.tick(runId, generation)`. Return 403, 404 or 422 for definitive authorization or validation failures. Reserve 5xx for retriable infrastructure failures. Never trust an unauthenticated public request with this capability.

In the Worker project's `wrangler.jsonc` set the main path relative to that project. Use your own service name for the binding.

```jsonc
{
  "name": "automation-worker",
  "main": "examples/worker.ts",
  "compatibility_date": "2026-06-01",
  "workflows": [
    { "name": "automations", "binding": "AUTOMATIONS", "class_name": "AutomationWorkflow" },
  ],
  "services": [{ "binding": "ENGINE", "service": "application-engine" }],
}
```

The application service runs with `provider: "cloudflare"`. Give its authorized dispatcher a binding to this Workflow, adding `script_name: "automation-worker"` for a separate Worker. Drain one item per call or schedule bounded batches per tenant. Retry from the SQL queue after a crash. A queue message can accelerate dispatch, but the database poller must also find missed work.

<!-- snippet:types @cloudflare/workers-types -->

```ts
import { cloudflareProvider, type WorkflowParams } from "@makerkit/workflows-cloudflare";
import type { WorkflowsClient } from "@makerkit/workflows";

export async function drain(client: WorkflowsClient, binding: Workflow<WorkflowParams>) {
  const adapter = cloudflareProvider(binding);
  for (let i = 0; i < 10; i++) {
    const { status } = await client.dispatch(adapter);
    if (status === "idle" || status === "retry") break;
  }
}
```

For local development, run `pnpm test:runtime` in the Workflows workspace to use the included engine fixture. For your own deployment, provision the private service, configure the bindings, test locally with Wrangler and validate the deployed binding in a staging account before enabling traffic. The local test uses the installed Miniflare runtime, Workflow binding, instance status, and the same class. It does not test account quotas, staging credentials, upgrades between deployed binaries, or production retention. [Cloudflare testing APIs](https://developers.cloudflare.com/workers/testing/vitest-integration/test-apis/) describe additional introspection available in the Workers Vitest pool.

## Replay and upgrades

Each [durable step](https://developers.cloudflare.com/workflows/build/workers-api/) calls the engine once per attempt. Only the small progress result is cached. An application action can commit before the provider checkpoints. A repeat sees the advanced cursor or waits on the lease. Use `executionKey` for remote effects. Do not nest Workflow steps inside a handler.

Version 1 assigns `v1-0` through `v1-499` by loop iteration. Suffixes identify sleeps and waits. Names, loop order, payload shape and retry behavior are a protocol. Follow the [replay rules](https://developers.cloudflare.com/workflows/build/rules-of-workflows/) and keep earlier code paths readable across deployments. Do not assume which binary a resumed instance will see. Drain old instances or keep the old binding and service alongside a new protocol. Route new work separately. Retain old action and transform versions, SQL readers and authorization checks through rollback. A provider restart can replay code and reset progress at the provider. It cannot roll back an application action. Prefer `redrive` after observing an inactive instance, using the original run and new provider generation.

Relative timers use `sleep` and absolute instants use `sleepUntil`. An event or approval wait uses `waitForEvent`. An [event](https://developers.cloudflare.com/workflows/build/events-and-parameters/) sent after instance creation can be buffered before the matching wait. The type is `resume-<sequence>` within the opaque instance. The payload contains only the generation. Each wake and timeout rechecks the signal row, current permissions and deadline. Duplicates do not release the next wait. An event that arrives before the application has created its wait must first be kept in the application's own intake ledger and correlated after creation.

Platform retries handle transient transport errors. A short application retry uses a step retry and larger retry delays sleep until the SQL deadline. Permanent failures and uncertain outcomes stop the interpreter. Use the [operations guide](https://github.com/makerkit/stack/blob/main/libraries/workflows/docs/operations.md) to investigate attempts and provider state. Inspect instance status through the binding or dashboard. Do not log arguments, payloads or credentials.

## Budget and limits

Checked 27 December 2026 against [Cloudflare limits](https://developers.cloudflare.com/workflows/reference/limits/). IDs must fit 100 characters. Keep instance IDs globally unique, including across tenants and retention windows. The SDK generates short UUID-based IDs. The normal non-stream step result and event payload limits are 1 MiB each. The state limits are 100 MB on Free and 1 GB on Paid. Workflows normally allow 1,024 steps on Free and 10,000 on Paid. The adapter caps each generation at 500 engine iterations with at most one additional sleep or wait per iteration. Plan for extra iterations at retries, approvals and lease recovery. A generation hitting this bound stops for operator review. Completed state generally lasts three days on Free and seven by default on Paid, configurable up to 30 on Paid. Older accounts may differ. Keep business history in SQL.

[Pricing](https://developers.cloudflare.com/workflows/reference/pricing/) on the same date lists monthly Paid allowances of 500,000 steps, 10 million requests, 30 million CPU milliseconds and 1 GB-month of storage. Additional usage costs $0.80 per 100,000 steps, $0.30 per million requests, $0.02 per million CPU milliseconds and $0.20 per GB-month respectively. For example, 100,000 runs taking eight billable steps each would add $2.40 in step charges if the full step allowance were available. Account for shared usage, database operations, retries, retained results, base plan and downstream providers separately. Recheck pricing before setting plan allowances.

[Dynamic Workflows](https://developers.cloudflare.com/dynamic-workers/usage/dynamic-workflows/) may suit a future product that isolates tenant-provided executable extensions. Here customers choose only registered operations and data. No code generation or per-customer deployment is needed.
