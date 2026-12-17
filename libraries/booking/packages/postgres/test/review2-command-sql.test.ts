import { PGlite } from "@electric-sql/pglite";
import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist";
import { vi } from "vite-plus/test";
import type { MigrationClient } from "./helpers/session.ts";
import { installCommandCandidate } from "./helpers/install-command-candidate.ts";
import { review2CommandSuite } from "./helpers/review2-command-suite.ts";

vi.setConfig({ testTimeout: 30_000 });

review2CommandSuite(async (run) => {
  const db = new PGlite({ extensions: { btree_gist } });
  const client: MigrationClient = {
    async query(statement, values) {
      if (values !== undefined) return db.query<Record<string, unknown>>(statement, values);
      const results = await db.exec(statement);
      return { rows: (results.at(-1)?.rows ?? []) as Record<string, unknown>[] };
    },
  };
  try {
    await installCommandCandidate(client);
    await run(client);
  } finally {
    await db.close();
  }
});
