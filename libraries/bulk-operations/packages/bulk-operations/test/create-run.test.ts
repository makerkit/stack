import { expect, test } from "vite-plus/test";
import { sql } from "@makerkit/stack-kit/sql";
import { postgresBulkOperationsStore } from "../src/postgres.ts";

// A driver configured to return int4 as text (e.g. a global pg type parser) answers the
// create statement with total "3".
test("createRun reports a created run when the driver returns total as text", async () => {
  let call = 0;
  const executor = {
    async query<R>() {
      call += 1;
      return { rows: (call === 1 ? [] : [{ total: "3", over_cap: false }]) as R[] };
    },
  };
  const store = postgresBulkOperationsStore(executor);
  const result = await store.createRun({
    tenantId: "t",
    runId: "r",
    actorId: "a",
    action: "x",
    version: "1",
    mode: "queue",
    selection: sql`select 1`,
    maxItems: 10,
    now: null,
  });
  expect(result).toEqual({ status: "created", total: 3 });
});
