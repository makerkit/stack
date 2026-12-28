import {
  defineMigrations,
  assertReadCommitted,
  validateSchemaName,
  withSerializedSavepoint,
} from "@makerkit/stack-kit/sql";
import type { TransactionalSqlExecutor, SqlExecutor } from "@makerkit/stack-kit/sql";
import { bounded, fail, id, snapshot } from "@makerkit/workflows-core";
import type { WorkflowsStore, Entry, Session } from "@makerkit/workflows";

export const migrations = defineMigrations({
  namespace: "workflows",
  defaultSchema: "workflows",
  migrations: [
    {
      version: 1,
      name: "0001_workflows",
      sql: `
CREATE TABLE __SCHEMA__.records(
 tenant text NOT NULL, bucket text NOT NULL CHECK(bucket IN ('flow','version','run','attempt','command','receipt','signal','audit')),
 owner text NOT NULL, key text NOT NULL, position bigint GENERATED ALWAYS AS IDENTITY,
 status text, tag text, time bigint, body jsonb NOT NULL CHECK(jsonb_typeof(body)='object'),
 parent_kind text GENERATED ALWAYS AS (CASE WHEN bucket IN ('version','audit') THEN 'flow' WHEN bucket='run' THEN 'version' WHEN bucket IN ('attempt','signal','command') THEN 'run' END) STORED,
 parent_scope text GENERATED ALWAYS AS (CASE WHEN bucket='run' THEN tag ELSE '' END) STORED,
 parent_key text GENERATED ALWAYS AS (CASE WHEN bucket='run' THEN body->>'revision' WHEN bucket='command' THEN tag ELSE owner END) STORED,
 PRIMARY KEY(tenant,bucket,owner,key),
 FOREIGN KEY(tenant,parent_kind,parent_scope,parent_key) REFERENCES __SCHEMA__.records(tenant,bucket,owner,key)
);
CREATE UNIQUE INDEX record_order ON __SCHEMA__.records(tenant,bucket,position);
CREATE INDEX scoped_history ON __SCHEMA__.records(tenant,bucket,owner,position);
CREATE INDEX subscriptions ON __SCHEMA__.records(tenant,bucket,tag,status,position);
CREATE INDEX dispatch_due ON __SCHEMA__.records(tenant,bucket,status,time,position);
CREATE INDEX run_history ON __SCHEMA__.records(tenant,tag,(body->>'revision'),position) WHERE bucket='run';
`,
    },
  ],
});
export function postgresWorkflowsStore(
  executor: TransactionalSqlExecutor,
  options: { schema?: string } = {},
): WorkflowsStore {
  const table = '"' + validateSchemaName(options.schema, "workflows") + '".records';
  return {
    transaction<T>(tenant: string, tx: SqlExecutor | undefined, work: (s: Session) => Promise<T>) {
      async function execute(sql: SqlExecutor) {
        await assertReadCommitted(sql);
        // One short critical section per tenant. Never hold this lock across a provider call.
        await sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
          JSON.stringify([table, id(tenant)]),
        ]);
        const columns = "bucket,key,owner,body,tag,status,time::float8,position::text";
        return work({
          sql,
          async get(bucket, owner, key) {
            const result = await sql.query<Entry>(
              `SELECT ${columns} FROM ${table} WHERE tenant=$1 AND bucket=$2 AND owner=$3 AND key=$4`,
              [tenant, bucket, owner, key],
            );
            return result.rows[0];
          },
          async scan(q) {
            const args: unknown[] = [tenant, q.bucket];
            const terms = ["tenant=$1", "bucket=$2"];
            function filter(column: string, op: string, value: unknown) {
              if (value !== undefined) {
                args.push(value);
                terms.push(column + op + "$" + args.length);
              }
            }
            filter("owner", "=", q.owner);
            filter("(body->>'provider')", "=", q.provider);
            filter("status", "=", q.status);
            filter("tag", "=", q.tag);
            filter("(body->>'revision')", "=", q.revision);
            filter("time", ">=", q.from);
            filter("time", "<", q.to);
            filter("r.position", q.reverse ? "<" : ">", q.after);
            args.push(bounded(q.limit, 10001));
            return (
              await sql.query<Entry>(
                `SELECT ${columns} FROM ${table} r WHERE ${terms.join(" AND ")} ORDER BY r.position ${q.reverse ? "DESC" : "ASC"} LIMIT $${args.length}`,
                args,
              )
            ).rows;
          },
          async put(row, replace = false) {
            if (
              replace &&
              row.bucket !== "flow" &&
              row.bucket !== "command" &&
              row.bucket !== "run"
            )
              fail("CONFLICT");
            const conflict = replace
              ? "DO UPDATE SET status=excluded.status, tag=excluded.tag, time=excluded.time, body=excluded.body"
              : "DO NOTHING";
            const result = await sql.query(
              `INSERT INTO ${table}(tenant,bucket,owner,key,status,tag,time,body) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb) ON CONFLICT (tenant,bucket,owner,key) ${conflict} RETURNING position`,
              [
                tenant,
                row.bucket,
                row.owner,
                row.key,
                row.status ?? null,
                row.tag ?? null,
                row.time ?? null,
                JSON.stringify(snapshot(row.body, 4194304)),
              ],
            );
            if (!result.rows.length) fail("CONFLICT");
          },
        });
      }
      return tx ? withSerializedSavepoint(tx, execute) : executor.transaction(execute);
    },
  };
}
