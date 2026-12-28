# Operation and recovery

## Choose the execution boundary

Use `transactional: true` only for handlers that do local work with the supplied `tx`. The action write, step attempt, outputs and next cursor commit together. Claims use a separate transaction. PostgreSQL recovery checks the lease token before committing. Never hold a transaction during a timer, approval wait or remote call.

For a remote provider use `executionKey` as its idempotency key or write a local outbox with a unique key. The key includes tenant, logical run and stable node ID. The run already pins a workflow and revision. A retry or new provider generation keeps the same key. A new logical start needs a new key. Never set `replaySafe` unless the destination honors replay. A lost acknowledgement can leave an effect uncertain. Check the provider ledger before recording a correction. Cancellation cannot reverse work an external system already accepted.

The engine checks each possible outcome before storing a wait. A signal must fit both the 64 KiB merged step output and the 512 KiB aggregate values limit. A size error leaves the wait open for a smaller payload. Store references to larger records. Authorize the subject, revision and outcome in the application transaction.

A cancellation before the first dispatch skips remote termination. During a non-replayable external action, cancellation returns a conflict until its lease resolves. An expired lease with unknown effects requires reconciliation. The SDK scopes command listing and retries to the selected provider and tenant.

The local driver stops on waits. Resume it by calling `drive` again at the deadline or after a signal. A production local scheduler must periodically scan due work and recover abandoned runs. The [Cloudflare adapter](../packages/cloudflare/README.md) handles durable sleeps and event waits. Start a periodic dispatcher even if a post-commit notification normally triggers it.

## Recover one incident

| Symptom                                         | Operator action                                                                                                                                                                                                                                                                            |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Queued after commit                             | Inspect `commands("pending")`. Check provider and tenant, run `dispatch` again when due. Duplicate creates use the same instance ID. A crashed claim becomes eligible after its lease.                                                                                                     |
| Delivery exhausted                              | Check provider status, credentials, binding and correlation. After correcting the cause use `retryDispatch(command.id)`. There are at most six claims per delivery cycle with exponential backoff.                                                                                         |
| Missing callback or stuck wait                  | Compare `run`, `attempts` and `reconcile`. Verify the correct subject and revision, authorized signal and wake command. Redeliver the same envelope or retry delivery. A lost wake does not erase an accepted decision. Never synthesize approval from an event.                           |
| Deadline passed                                 | An accepted signal wins even when the worker checks later. A decision after the deadline is refused. The timeout port runs if configured. Otherwise execution fails. Resolve the domain request separately.                                                                                |
| Instance ended with application still active    | Confirm the old instance is terminal, resolve in-flight effects and call `redrive(runId, provider, instanceId)` under retry authority. This advances the generation and preserves the cursor. The old generation cannot advance it. Unknown provider status requires manual investigation. |
| Transient step failure                          | A `WorkflowsError` with code `RETRY` uses the registration's retry budget only for transactional or replay-safe work. Inspect `attempts`. After exhaustion use `retry(runId)` on an eligible failed step. A new logical run would repeat earlier actions.                                  |
| Unknown effect                                  | Stop on `uncertain`. Compare the stable key with downstream receipts. Resolve through application reconciliation or compensation. There is no automatic unsafe retry.                                                                                                                      |
| Access refused, step removed or version missing | Restore legitimate access, the exact implementation or the original immutable data from a trusted backup. Do not fall back to today's definition. A permanent terminal refusal requires a newly authorized, reviewed recovery. Preserve past history.                                      |
| Duplicate trigger or decision                   | Check the original key and body. A changed payload under that key conflicts. Never choose a new key only to evade a receipt conflict.                                                                                                                                                      |
| Cancellation                                    | Use `cancel`, dispatch termination, confirm the observed instance state and reconcile any pending domain approvals or external effect.                                                                                                                                                     |

Store the original schema, registration versions and runtime protocol through deployment, rollback and retention. See the [provider upgrade guide](../packages/cloudflare/README.md#replay-and-upgrades). Monitor command age, exhausted claims, unknown effects, time spent waiting and application/provider divergence. Use `observe` to append a local audit row through the same transaction. Make that write idempotent. Use `summarize` only for allowlisted short strings. The default attempt history excludes raw input and output. Scope database access and set retention for private payloads, receipts, attempts and archived definitions. Keep deduplication records throughout the source's replay window.

## Control resource usage

Set tenant limits for workflows, enabled definitions, steps, matching subscriptions, concurrent runs, delay and retry policy. Defaults include 250 steps and 32 candidate subscriptions per event. The service refuses a candidate set over the bound before partial acceptance. Definitions are limited to 1 MiB, layout to 256 KiB, individual inputs and outputs to 64 KiB, aggregate values to 512 KiB, and pages to 100 items. Prefer references to large records. Keep an execution under the [provider step budget](../packages/cloudflare/README.md#budget-and-limits).

In the [plan example](../test/unit/integrations.test.ts) Entitlements checks publication, Limits reserves monthly capacity through `quota` and Usage Metering records successful runs by logical run ID. Provider retries never start a new reservation. The quota hook receives the original reservation generation through settlement even when redrive replaces the provider instance. A manual retry after terminal failure begins a new reservation. Choose a hold duration appropriate to your workflow. For long human waits settle admission immediately or own a renewable reservation in SQL. Recheck the current plan under the billing lock. Release failed or cancelled holds according to policy. Avoid using a provider generation as a billing identity.

## Measured local overhead

One Node 24 sample on 27 December 2026, in milliseconds, with `node tools/benchmark.mjs`. Each graph has one conditional split, one skipped leaf and a simulated day-long wait. The first row includes cold costs. Parse, validation, graph index, resolution and page times are repeat means. Writes and execution are single observations. Execution includes PGlite commits, handler invocation, lease checks and history. Dispatch uses a no-op transport.

| Nodes | Parse | Validate | Index | 1,000 lookups | Publish | Start | Dispatch | Execute | First 50 attempts |
| ----: | ----: | -------: | ----: | ------------: | ------: | ----: | -------: | ------: | ----------------: |
|    10 | 0.069 |    0.068 | 0.004 |         0.047 |   10.92 |  3.59 |     2.36 |   15.99 |              0.64 |
|    50 | 0.186 |    0.254 | 0.009 |         0.022 |    3.11 |  1.83 |     1.28 |   63.30 |              0.71 |
|   100 | 0.252 |    0.304 | 0.020 |         0.012 |    3.60 |  1.92 |     1.05 |  119.56 |              0.70 |
|   250 | 0.630 |    0.696 | 0.028 |         0.012 |    7.38 |  3.20 |     1.12 |  344.27 |              0.67 |

A scoped client caches up to 16 committed plans. Growing outputs increase serialization costs. Hot tenants serialize SQL work and remote round trips add latency. Measure your own PostgreSQL contention, provider throughput and downstream limits before setting customer quotas.
