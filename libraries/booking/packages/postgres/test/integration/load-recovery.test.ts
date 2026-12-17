import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { runLoadRecovery } from "@makerkit/booking-testing/integration";
import { postgresAdapter } from "../../src/index.ts";
import { migrate } from "../helpers/session.ts";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";

runLoadRecovery<SqlExecutor>({
  name: "postgres",
  create: (pool, schema) => postgresAdapter(fromPg(pool), { schema }),
  migrate: (client, schema) => migrate({ client, schema }),
  query: (transaction, statement) => transaction.query(statement, []),
});
