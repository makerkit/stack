import { migrations } from "@makerkit/booking-postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { runLoadRecovery } from "@makerkit/booking-testing/integration";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { drizzleAdapter } from "../../src/index.ts";

runLoadRecovery({
  name: "drizzle",
  create: (pool, schema) => drizzleAdapter(drizzle(pool), { schema }),
  migrate: (client, schema) => migrate({ executor: fromPg(client), migrations, schema }),
  query: (transaction, statement) => transaction.execute(sql.raw(statement)),
});
