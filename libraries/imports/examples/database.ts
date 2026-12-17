import { randomBytes } from "node:crypto";
import { postgresImportsStore, migrations } from "@makerkit/imports/postgres";
import { ident, migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";

/** The host's own record table, next to the import tables in `schema`. */
export function recordsTable(schema: string) {
  return ident(schema, "demo_records").text;
}

/** Applies the import migrations and creates the demo record table in `schema`. */
export async function setup(pool: pg.Pool, schema: string) {
  const executor = fromPg(pool);
  await migrate({ executor, migrations, schema });
  await pool.query(`
    create table if not exists ${recordsTable(schema)} (
      tenant_id text not null,
      entity text not null,
      external_key text not null,
      id bigint generated always as identity,
      revision bigint not null default 1,
      label text not null,
      parent_id bigint,
      primary key (tenant_id, entity, external_key),
      unique (tenant_id, id),
      foreign key (tenant_id, parent_id) references ${recordsTable(schema)} (tenant_id, id)
    )
  `);
  return { executor, store: postgresImportsStore(executor, { schema }) };
}

/** Connects and installs everything in a uniquely named schema that `close` drops. */
export async function connect(connectionString: string) {
  const pool = new pg.Pool({ connectionString });
  const schema = `imports_test_${randomBytes(6).toString("hex")}`;
  const { executor, store } = await setup(pool, schema);
  return {
    pool,
    executor,
    store,
    schema,
    records: recordsTable(schema),
    async close() {
      try {
        await pool.query(`drop schema ${ident(schema).text} cascade`);
      } finally {
        await pool.end();
      }
    },
  };
}
