# @makerkit/workflows

Register typed triggers and actions, publish tenant-scoped definitions and run them locally or through a durable provider. The SDK uses Workflows Core for the graph and Stack Kit for errors, clocks, cursors and SQL contracts.

Start with [Route your first lead](https://github.com/makerkit/stack/blob/main/libraries/workflows/README.md#route-your-first-lead). Use `memoryWorkflowsStore()` for tests. Choose `@makerkit/workflows-postgres` for durable storage and `@makerkit/workflows-cloudflare` for persistent execution. Authorize every operation with current server context. Supply an execution key to external providers and reconcile ambiguous outcomes before repeating work.
