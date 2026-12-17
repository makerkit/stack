import { PGlite } from "@electric-sql/pglite";
import { fromPGlite } from "../src/sql/pglite.ts";
import { executorSuite } from "./support/executor-suite.ts";
import { migrationSuite } from "./support/migration-suite.ts";

async function openPGlite() {
  const database = new PGlite();
  return { executor: fromPGlite(database), close: () => database.close() };
}

executorSuite("PGlite", openPGlite);
migrationSuite("PGlite", openPGlite);
