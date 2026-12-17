import { once } from "node:events";

import { createImports, type ImportDefinition } from "@makerkit/imports";
import pg from "pg";
import { recordsTable, setup } from "./database.ts";
import { demoHost } from "./host.ts";
import { dispatch, seedSupport, sources, support } from "./workflows.ts";

const [workflow, command, runId = "demo", argument, sourceRow] = process.argv.slice(2);
if (workflow !== "dispatch" && workflow !== "support") {
  throw new Error(
    "Usage: pnpm demo <dispatch|support> <setup|stage|preview|run|report|row> [run-id]",
  );
}
const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL to a disposable local PostgreSQL database");

// The demo keeps its tables in the default `imports` schema.
const schema = "imports";
const tenantId = workflow;
const pool = new pg.Pool({ connectionString: url });
// The demo host handles both workflows, so the client takes the wide definition type.
const definition: ImportDefinition = workflow === "dispatch" ? dispatch : support;

async function print(value: unknown) {
  if (!process.stdout.write(`${JSON.stringify(value)}\n`)) await once(process.stdout, "drain");
}

try {
  const { store } = await setup(pool, schema);
  const host = demoHost({ tenantId, table: recordsTable(schema) });
  // A real host takes the actor from its authenticated session.
  const imports = createImports({ store, definition, host }).forTenant(tenantId, {
    actorId: "demo-operator",
  });
  switch (command) {
    case "setup":
      if (workflow === "support") await seedSupport(pool, recordsTable(schema), tenantId);
      await print({ status: "ready" });
      break;
    case "stage":
      await print(await imports.stage(runId, sources(workflow)));
      break;
    case "preview":
      await print(await imports.preview(runId));
      break;
    case "run": {
      const limit = argument === undefined ? 1 : Number(argument);
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new Error("Batch count must be a positive integer");
      let { checkpoint } = await imports.report(runId);
      for (let batch = 0; batch < limit; batch++) {
        const next = await imports.runBatch({ runId, checkpoint, size: 2 });
        await print(next);
        if (next.status === "failed") process.exitCode = 1;
        if (next.status !== "running") break;
        checkpoint = next.checkpoint;
      }
      break;
    }
    case "report": {
      await print(await imports.report(runId));
      let cursor: string | null = null;
      do {
        const page = await imports.rows({ runId, cursor, limit: 100 });
        for (const row of page.items) await print(row);
        cursor = page.nextCursor;
      } while (cursor);
      break;
    }
    case "row":
      if (!argument || !sourceRow)
        throw new Error("Supply the source filename and CSV record number");
      await print(await imports.row({ runId, file: argument, row: Number(sourceRow) }));
      break;
    default:
      throw new Error("Choose setup, stage, preview, run, report or row");
  }
} finally {
  await pool.end();
}
