import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import {
  getWorkerDatabaseUrl,
  quoteIdent,
  withClient,
} from "@makerkit/booking-testing/integration";
import { expect, inject, it } from "vite-plus/test";
import { migrate } from "../helpers/session.ts";

async function insert(
  client: Client,
  schema: string,
  tenant: string,
  id: string,
  seq = 1,
  booking = id,
) {
  const result = await client.query(
    `INSERT INTO ${schema}.booking_events (tenant_id, id, booking_id, sequence, type, payload)
       VALUES ($1,$2,$3,$4,'created','{"v":1}') RETURNING outbox_position::text AS position`,
    [tenant, id, booking, seq],
  );
  return result.rows[0]?.position;
}

it.each(["COMMIT", "ROLLBACK"] as const)(
  "serializes a tenant's event positions across %s and lets other tenants proceed",
  async (finish) => {
    const url = await getWorkerDatabaseUrl(inject);
    const schema = `Outbox_${randomUUID().replaceAll("-", "")}`;
    const s = quoteIdent(schema);
    await withClient(url, async (owner) => {
      try {
        await migrate({ client: owner, schema });
        await withClient(url, async (writer) => {
          await withClient(url, async (waiter) => {
            const pid = (await waiter.query("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
            await writer.query("BEGIN");
            let pending: Promise<string> | undefined;
            try {
              expect(await insert(writer, s, "t", "a")).toBe("1");
              expect(await insert(writer, s, "t", "b")).toBe("2");
              pending = insert(waiter, s, "t", "c");
              void pending.catch(() => {});
              await expect
                .poll(
                  async () =>
                    (
                      await owner.query("SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked", [
                        pid,
                      ])
                    ).rows[0]?.blocked,
                )
                .toBe(true);
              expect(await insert(owner, s, "another", "z")).toBe("1");
              expect(
                (await owner.query(`SELECT id FROM ${s}.booking_events WHERE tenant_id='t'`)).rows,
              ).toEqual([]);
              await writer.query(finish);
              expect(await pending).toBe(finish === "COMMIT" ? "3" : "1");
              expect(
                (
                  await owner.query(
                    `SELECT id FROM ${s}.booking_events WHERE tenant_id='t' ORDER BY outbox_position`,
                  )
                ).rows.map((row) => row.id),
              ).toEqual(finish === "COMMIT" ? ["a", "b", "c"] : ["c"]);
            } finally {
              await writer.query("ROLLBACK");
              if (pending) await pending.catch(() => {});
            }
          });
        });
      } finally {
        await owner.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
      }
    });
  },
);

it("preserves event insert access while keeping cursor, head and trigger privileges private", async () => {
  const url = await getWorkerDatabaseUrl(inject);
  const id = randomUUID().replaceAll("-", "");
  const schema = `Grant_${id}`;
  const s = quoteIdent(schema);
  const role = quoteIdent(`writer_${id}`);
  await withClient(url, async (owner) => {
    await owner.query(`CREATE ROLE ${role}`);
    try {
      await owner.query(`ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO ${role}`);
      await owner.query(`ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO ${role}`);
      await migrate({ client: owner, schema });
      await owner.query(`GRANT USAGE ON SCHEMA ${s} TO ${role}`);
      await owner.query(`GRANT INSERT, SELECT ON ${s}.booking_events TO ${role}`);
      await owner.query(`SET ROLE ${role}`);
      expect(await insert(owner, s, "t", "first")).toBe("1");
      await expect(owner.query(`SELECT * FROM ${s}.booking_event_heads`)).rejects.toMatchObject({
        code: "42501",
      });
      await expect(owner.query(`SELECT * FROM ${s}.booking_webhook_cursors`)).rejects.toMatchObject(
        { code: "42501" },
      );
      expect(
        (
          await owner.query(`SELECT has_function_privilege(current_user,$1,'EXECUTE') AS allowed`, [
            s + ".assign_event_position()",
          ])
        ).rows,
      ).toEqual([{ allowed: false }]);
    } finally {
      await owner.query("RESET ROLE");
      await owner.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
      await owner.query(`ALTER DEFAULT PRIVILEGES REVOKE ALL ON TABLES FROM ${role}`);
      await owner.query(`ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM ${role}`);
      await owner.query(`DROP ROLE ${role}`);
    }
  });
});
