import { migrations } from "@makerkit/booking-postgres";
import { BookingError } from "@makerkit/booking";
import { drizzleAdapter as bundledAdapter } from "@makerkit/booking-drizzle";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { withPool } from "../helpers/pool.ts";
import type { BookingCommand } from "@makerkit/booking/adapter";
import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { drizzle as drizzleJs } from "drizzle-orm/postgres-js";
import type { Client, Pool } from "pg";
import postgres from "postgres";
import { describe, expect, inject, it } from "vite-plus/test";
import { drizzleAdapter } from "../../src/drizzle-adapter.ts";
import type { DrizzleDatabase, DrizzleTransaction } from "../../src/types.ts";

const schema = "us009_composition";
const identity = { tenantId: "tenant", id: "host" };
const instant = "2026-11-01T05:30:00.123Z";
type Scenario = "caught read" | "recovered savepoint" | "callback error";

function resource(id = "host"): BookingCommand {
  return {
    type: "resource.upsert",
    tenantId: "tenant",
    resource: {
      tenantId: "tenant",
      id,
      kind: "person",
      name: id,
      defaultScheduleId: null,
      metadata: {},
      archivedAt: null,
      createdAt: instant,
      updatedAt: instant,
    },
  };
}

function createAdapter(pool: Pool) {
  return drizzleAdapter(drizzle(pool), { schema });
}

async function withDriver(
  driver: string,
  run: <Tx extends DrizzleTransaction<Tx>>(
    db: DrizzleDatabase<Tx>,
    client: Client,
  ) => Promise<void>,
) {
  const url = await getWorkerDatabaseUrl(inject);
  await withPool(url, async (pool, client) => {
    await migrate({ executor: fromPg(client), migrations, schema });
    try {
      if (driver === "node-postgres") return await run(drizzle(pool), client);

      const connection = postgres(url, { max: 1 });
      try {
        await run(drizzleJs(connection), client);
      } finally {
        await connection.end();
      }
    } finally {
      await client.query(`DROP SCHEMA ${schema} CASCADE`);
    }
  });
}

async function failFirstInsert(client: Client) {
  await client.query(`
    CREATE SEQUENCE ${schema}.attempts;
    CREATE FUNCTION ${schema}.abort_once() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF nextval('${schema}.attempts') = 1 THEN
        RAISE serialization_failure;
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER abort_once BEFORE INSERT ON ${schema}.resources
      FOR EACH ROW EXECUTE FUNCTION ${schema}.abort_once();
  `);
}

async function failFirstRead(client: Client) {
  await client.query(`
    CREATE SEQUENCE ${schema}.attempts;
    CREATE FUNCTION ${schema}.abort_once() RETURNS boolean LANGUAGE plpgsql AS $$
    BEGIN
      IF nextval('${schema}.attempts') = 1 THEN
        RAISE deadlock_detected;
      END IF;
      RETURN true;
    END $$;
    ALTER TABLE ${schema}.resources RENAME TO hosts;
    CREATE VIEW ${schema}.resources AS SELECT * FROM ${schema}.hosts WHERE ${schema}.abort_once();
  `);
}

describe.each(["node-postgres", "postgres.js"])("nested composition on %s", (driver) => {
  it.each(["same adapter", "separate bundle"])(
    "retries a nested command's serialization failure through the %s",
    async (join) => {
      await withDriver(driver, async (db, client) => {
        await failFirstInsert(client);
        await client.query(`CREATE TABLE ${schema}.app_rows (id integer PRIMARY KEY)`);
        const owner = drizzleAdapter(db, { schema });
        const writer = join === "same adapter" ? owner : bundledAdapter(db, { schema });
        let attempts = 0;

        const result = await owner.transaction!(async (tx) => {
          attempts++;
          await tx.execute(sql`INSERT INTO us009_composition.app_rows VALUES (${attempts})`);
          return tx.transaction((transaction) => writer.execute(resource(), { transaction }));
        });

        expect(result).toMatchObject({ ok: true });
        expect(attempts).toBe(2);
        expect((await client.query(`SELECT id FROM ${schema}.app_rows`)).rows).toEqual([{ id: 2 }]);
        expect(await owner.read.resources.get(identity)).toMatchObject({ version: 1 });
      });
    },
  );

  it.each([1, 2, 3])(
    "shares a three-attempt budget when attempt %i is a joined abort",
    async (joinedAttempt) => {
      await withDriver(driver, async (db, client) => {
        const owner = drizzleAdapter(db, { schema });
        await owner.execute(resource());
        await failFirstRead(client);
        await client.query(`CREATE TABLE ${schema}.app_rows (id integer PRIMARY KEY)`);
        let attempts = 0;
        const work = owner.transaction!(async (tx) => {
          attempts++;
          await tx.execute(sql`INSERT INTO us009_composition.app_rows VALUES (${attempts})`);
          if (attempts > 3) return;
          if (attempts === joinedAttempt) {
            await expect(
              owner.read.resources.get(identity, { transaction: tx }),
            ).rejects.toMatchObject({
              code: "CONCURRENCY_RETRY_EXHAUSTED",
            });
          } else {
            await expect(
              Promise.resolve(tx.execute(sql`DO $$ BEGIN RAISE serialization_failure; END $$`)),
            ).rejects.toThrow();
          }
        });
        await expect(work).rejects.toMatchObject({ code: "CONCURRENCY_RETRY_EXHAUSTED" });
        expect(attempts).toBe(3);
        expect((await client.query(`SELECT id FROM ${schema}.app_rows`)).rows).toEqual([]);
      });
    },
  );

  it.each([
    ["child", "release"],
    ["child", "query"],
    ["child", "joined read"],
    ["child", "joined command"],
    ["root", "query"],
    ["root", "joined read"],
    ["root", "joined command"],
  ])(
    "retries a caught serialization failure when the next %s %s sees 25P02",
    async (scope, followUp) => {
      await withDriver(driver, async (db, client) => {
        await client.query(`CREATE TABLE ${schema}.app_rows (id integer PRIMARY KEY)`);
        const owner = drizzleAdapter(db, { schema });
        const reader = bundledAdapter(db, { schema });
        let attempts = 0;

        await owner.transaction!(async (tx) => {
          attempts++;
          await tx.execute(sql`INSERT INTO us009_composition.app_rows VALUES (${attempts})`);
          if (attempts !== 1) return;
          const run = async (transaction: typeof tx) => {
            try {
              await transaction.execute(sql`DO $$ BEGIN RAISE serialization_failure; END $$`);
            } catch {
              // The next statement, including an automatic RELEASE, now sees 25P02.
            }
            if (followUp === "query") await transaction.execute(sql`SELECT 1`);
            if (followUp === "joined read")
              await reader.read.resources.get(identity, { transaction });
            if (followUp === "joined command") await reader.execute(resource(), { transaction });
          };
          if (scope === "root") await run(tx);
          else await tx.transaction(run);
        });

        expect(attempts).toBe(2);
        expect((await client.query(`SELECT id FROM ${schema}.app_rows`)).rows).toEqual([{ id: 2 }]);
      });
    },
  );

  it.each(["read", "command"])(
    "keeps the native retry cause when an already queued joined %s also fails",
    async (operation) => {
      await withDriver(driver, async (db, client) => {
        const owner = drizzleAdapter(db, { schema });
        const reader = bundledAdapter(db, { schema });
        await client.query(`CREATE TABLE ${schema}.app_rows (id integer PRIMARY KEY)`);
        let attempts = 0;
        await owner.transaction!(async (tx) => {
          attempts++;
          await tx.execute(sql`INSERT INTO us009_composition.app_rows VALUES (${attempts})`);
          if (attempts === 1) {
            await Promise.allSettled([
              tx.execute(sql`DO $$ BEGIN RAISE serialization_failure; END $$`),
              operation === "read"
                ? reader.read.resources.get(identity, { transaction: tx })
                : reader.execute(resource(), { transaction: tx }),
            ]);
          }
        });
        expect(attempts).toBe(2);
        expect((await client.query(`SELECT id FROM ${schema}.app_rows`)).rows).toEqual([{ id: 2 }]);
      });
    },
  );

  it("never retries 25P02 without an observed serialization or deadlock abort", async () => {
    await withDriver(driver, async (db) => {
      const owner = drizzleAdapter(db, { schema });
      let attempts = 0;
      const result = owner.transaction!(async (tx) => {
        attempts++;
        await expect(Promise.resolve(tx.execute(sql`SELECT 1 / 0`))).rejects.toThrow();
        await tx.execute(sql`SELECT 1`);
      });
      await expect(result).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
      expect(attempts).toBe(1);
    });
  });

  it("does not retry an application's lookalike error after a caught abort", async () => {
    await withDriver(driver, async (db) => {
      const owner = drizzleAdapter(db, { schema });
      const failure = Object.assign(new Error("Application error"), { code: "25P02" });
      let attempts = 0;
      const result = owner.transaction!(async (tx) => {
        attempts++;
        await expect(
          Promise.resolve(tx.execute(sql`DO $$ BEGIN RAISE serialization_failure; END $$`)),
        ).rejects.toThrow();
        await expect(Promise.resolve(tx.execute(sql`SELECT 1`))).rejects.toThrow();
        throw failure;
      });
      await expect(result).rejects.toBe(failure);
      expect(attempts).toBe(1);
    });
  });

  it("preserves a callback error replacing a nested abort", async () => {
    await withDriver(driver, async (db, client) => {
      await failFirstInsert(client);
      const owner = drizzleAdapter(db, { schema });
      const failure = new BookingError("CONCURRENCY_RETRY_EXHAUSTED", "Application error", {
        retryable: true,
      });
      let attempts = 0;
      const result = owner.transaction!(async (tx) => {
        attempts++;
        const command = tx.transaction((transaction) => owner.execute(resource(), { transaction }));
        await expect(command).rejects.toMatchObject({ code: "CONCURRENCY_RETRY_EXHAUSTED" });
        throw failure;
      });
      await expect(result).rejects.toBe(failure);
      expect(attempts).toBe(1);
      expect(await owner.read.resources.get(identity)).toBeNull();
    });
  });

  it.each(["uncaught child", "caught child", "root then query", "root then savepoint"])(
    "retries a joined read after a deadlock (%s)",
    async (scenario) => {
      await withDriver(driver, async (db, client) => {
        const owner = drizzleAdapter(db, { schema });
        const reader = bundledAdapter(db, { schema });
        await owner.execute(resource());
        await failFirstRead(client);
        let attempts = 0;
        const result = await owner.transaction!(async (tx) => {
          attempts++;
          if (scenario === "caught child" || scenario === "uncaught child") {
            return tx.transaction(async (transaction) => {
              const read = reader.read.resources.get(identity, { transaction });
              return scenario === "caught child" ? read.catch(() => null) : read;
            });
          }

          // The root joined reader uses the pool executor. The next native
          // statement must retain the retry cause from that same connection.
          const read = reader.read.resources.get(identity, { transaction: tx });
          if (attempts > 1) return read;
          await expect(read).rejects.toMatchObject({ code: "CONCURRENCY_RETRY_EXHAUSTED" });
          if (scenario === "root then query") await tx.execute(sql`SELECT 1`);
          else
            await tx.transaction(async (child) => {
              await child.execute(sql`SELECT 1`);
            });
          return null;
        });
        expect(result).toMatchObject({ id: "host" });
        expect(attempts).toBe(2);
      });
    },
  );

  it("expires the nested handle while the parent still accepts work", async () => {
    await withDriver(driver, async (db) => {
      const owner = drizzleAdapter(db, { schema });
      const other = bundledAdapter(db, { schema });
      const expired = { code: "VALIDATION_FAILED", details: { reason: "invalid_transaction" } };
      await owner.transaction!(async (tx) => {
        const nested = await tx.transaction(async (child) => child);
        await expect(
          other.read.resources.get(identity, { transaction: nested }),
        ).rejects.toMatchObject(expired);
        await expect(nested.execute(sql`SELECT 1`)).rejects.toMatchObject(expired);
        await expect(owner.execute(resource(), { transaction: tx })).resolves.toMatchObject({
          ok: true,
        });
      });
      expect(await owner.read.resources.get(identity)).toMatchObject({ version: 1 });
    });
  });
});

async function expectPersistedRows(url: string, committed: boolean) {
  await withClient(url, async (observer) => {
    const resources = (await observer.query(`SELECT id FROM ${schema}.resources`)).rows;
    const appRows = (await observer.query(`SELECT * FROM ${schema}.app_rows`)).rows;

    expect(resources).toEqual(committed ? [{ id: "host" }] : []);
    expect(appRows).toEqual(committed ? [{ id: 1 }] : []);
  });
}

async function composeWrites(
  adapter: ReturnType<typeof createAdapter>,
  url: string,
  scenario: Scenario,
  failure: Error,
) {
  return adapter.transaction!(async (transaction) => {
    await adapter.execute(resource(), { transaction });
    await transaction.execute(sql`INSERT INTO us009_composition.app_rows VALUES (1)`);

    if (scenario === "caught read") {
      // This error poisons the session. Drizzle would otherwise report callback
      // success after PostgreSQL silently rolled back on COMMIT.
      await transaction.execute(
        sql`ALTER TABLE us009_composition.resources RENAME TO hidden_resources`,
      );
      await expect(adapter.read.resources.get(identity, { transaction })).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
      });
    } else if (scenario === "callback error") {
      throw failure;
    } else {
      await expect(adapter.execute(resource("bad"), { transaction })).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
      });
      await expect(adapter.read.resources.get(identity, { transaction })).resolves.toMatchObject({
        id: "host",
      });
      await expectPersistedRows(url, false);
    }

    return ["preserved", "array"];
  });
}

async function expectCompositionOutcome(
  result: Promise<string[]>,
  scenario: Scenario,
  failure: Error,
) {
  if (scenario === "caught read") {
    await expect(result).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
  } else if (scenario === "callback error") {
    await expect(result).rejects.toBe(failure);
  } else {
    await expect(result).resolves.toEqual(["preserved", "array"]);
  }
}

// ADR-0016/0020; R3/R5/R6, EC010/012/013; original fixtures.
describe("US009 owned composition on real PostgreSQL", () => {
  it.each<Scenario>(["caught read", "recovered savepoint", "callback error"])(
    "preserves atomicity: %s",
    async (scenario) => {
      const url = await getWorkerDatabaseUrl(inject);
      await withPool(url, async (pool, client) => {
        await migrate({ executor: fromPg(client), migrations, schema });
        await client.query(`CREATE TABLE ${schema}.app_rows (id integer PRIMARY KEY)`);
        await client.query(`ALTER TABLE ${schema}.resources ADD CHECK (id <> 'bad')`);

        const adapter = createAdapter(pool);
        const failure = new Error("application callback failure");

        try {
          const result = composeWrites(adapter, url, scenario, failure);
          await expectCompositionOutcome(result, scenario, failure);
          await expectPersistedRows(url, scenario === "recovered savepoint");
        } finally {
          await client.query(`DROP SCHEMA ${schema} CASCADE`);
        }
      });
    },
  );
});
