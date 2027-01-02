import { PGlite } from "@electric-sql/pglite";
import { createPostgresReport, createPostgresRollups } from "@makerkit/reporting";
import { sql } from "@makerkit/stack-kit/sql";
import { fromPGlite } from "@makerkit/stack-kit/sql/pglite";

const db = new PGlite();
const executor = fromPGlite(db);
try {
  await executor.query(
    `
    CREATE TABLE trials(tenant text, id text, actor text, started timestamptz, source text, converted int, trials int);
    INSERT INTO trials VALUES
      ('north','one','analyst','2026-02-01','referral',1,1),
      ('north','two','analyst','2026-02-10','referral',0,1),
      ('south','three','analyst','2026-02-11','referral',1,1);
  `,
    [],
  );
  const actorId = "analyst";
  const tenantId = "north";
  const options = {
    tenantId,
    source: sql`SELECT * FROM trials WHERE actor=${actorId}`,
    columns: { tenantId: "tenant", id: "id", time: "started" },
    dimensions: { acquisition: "source" },
    metrics: {
      conversion: {
        kind: "ratio",
        numerator: "converted",
        denominator: "trials",
        missing: "null",
        precision: "decimal",
        scale: 3,
      },
    },
  } as const;
  const window = {
    metric: "conversion",
    start: new Date("2026-02-01"),
    end: new Date("2026-03-01"),
  };
  const report = createPostgresReport({ ...options, executor });
  const [cell] = await report.query({ ...window, dimension: "acquisition" });
  if (cell) console.log(cell.group, cell.value, await cell.drillDown());

  const store = createPostgresRollups({ executor });
  await store.migrate();
  const owner = { tenantId, reportId: "analyst/trial-conversion/v1" };
  // This fixture contains only the two February source rows through position 2.
  await store.refresh(
    {
      ...owner,
      expectedCheckpoint: 0,
      changes: [
        { position: 1, before: null, after: "2026-02" },
        { position: 2, before: null, after: "2026-02" },
      ],
    },
    async ({ tx }) => {
      const [row] = await createPostgresReport({ ...options, executor: tx }).query(window);
      return typeof row?.value === "string" ? row.value : null;
    },
  );
  console.log(await store.read({ ...owner, labels: ["2026-02"] }));
} finally {
  await db.close();
}
