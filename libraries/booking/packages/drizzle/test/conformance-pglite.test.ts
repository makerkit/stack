import { migrations } from "@makerkit/booking-postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPGlite } from "@makerkit/stack-kit/sql/pglite";
import { PGlite } from "@electric-sql/pglite";
import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist";
import { runConformance } from "@makerkit/booking-testing";
import { drizzle } from "drizzle-orm/pglite";
import { drizzleAdapter } from "../src/index.ts";

let counter = 0;
let client: PGlite | undefined;

// Sequential profile only: PGlite runs one transaction at a time (never race evidence).
runConformance(
  async () => {
    client ??= new PGlite({ extensions: { btree_gist } });
    const instance = client;
    const schema = `confdp_${counter++}`;

    await migrate({ executor: fromPGlite(instance), migrations, schema });

    return {
      adapter: drizzleAdapter(drizzle(instance), { schema }),
      async dispose() {
        await instance.exec(`DROP SCHEMA "${schema}" CASCADE`);
      },
    };
  },
  { name: "drizzle (PGlite, sequential)", concurrency: false, rounds: 10 },
);
