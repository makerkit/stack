import { PGlite } from "@electric-sql/pglite";
import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist";
import { runConformance } from "@makerkit/booking-testing";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { migrations, postgresAdapter } from "../src/index.ts";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPGlite } from "@makerkit/stack-kit/sql/pglite";

let counter = 0;
let database: PGlite | undefined;

// PGlite runs one transaction at a time, so it gets the sequential profile only: race suites
// are registered as skipped (concurrency: false) and never counted as race evidence.
runConformance<SqlExecutor>(
  async () => {
    database ??= new PGlite({ extensions: { btree_gist } });
    const instance = database;
    const schema = `confpg_${counter++}`;

    await migrate({ executor: fromPGlite(instance), migrations, schema });

    return {
      adapter: postgresAdapter(fromPGlite(instance), { schema }),
      async dispose() {
        await instance.exec(`DROP SCHEMA "${schema}" CASCADE`);
      },
    };
  },
  { name: "postgres (PGlite, sequential)", concurrency: false, rounds: 10 },
);
