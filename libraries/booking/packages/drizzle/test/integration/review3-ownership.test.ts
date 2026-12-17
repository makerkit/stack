import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getWorkerDatabaseUrl } from "@makerkit/booking-testing/integration";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { describe, expect, inject, it, vi } from "vite-plus/test";
import { drizzleAdapter } from "../../src/drizzle-adapter.ts";
import { withPool } from "../helpers/pool.ts";

const execute = promisify(execFile);

// DEC013(1), ADR-0016/0020. Original application SQL fixtures.
describe("review3 real PostgreSQL ownership", () => {
  it.each(["duplicate key", "division by zero"])(
    "rejects a caught native %s and persists nothing",
    async (failure) => {
      const url = await getWorkerDatabaseUrl(inject);
      await withPool(url, async (pool, setup) => {
        await setup.query("CREATE TABLE public.review3_atomic (id integer PRIMARY KEY)");
        const adapter = drizzleAdapter(drizzle(pool));
        try {
          await expect(
            adapter.transaction!(async (tx) => {
              await tx.execute(sql`INSERT INTO public.review3_atomic VALUES (1)`);
              if (failure === "duplicate key") {
                await tx.execute(sql`INSERT INTO public.review3_atomic VALUES (1)`).catch(() => {});
              } else {
                await tx.execute(sql`SELECT 1/0`).catch(() => {});
              }
            }),
          ).rejects.toMatchObject({
            code: "ADAPTER_ERROR",
            details: { reason: "transaction_rolled_back" },
          });
          expect((await setup.query("SELECT * FROM public.review3_atomic")).rows).toEqual([]);
        } finally {
          await setup.query("DROP TABLE public.review3_atomic");
        }
      });
    },
  );

  it("rejects a bare real pg.Client", async () => {
    const client = new Client({ connectionString: await getWorkerDatabaseUrl(inject) });
    expect(() => drizzleAdapter(drizzle(client))).toThrow(/Use a Pool/);
  });

  it.each([true, false])("retries an app-query 40001, caught=%s", async (caught) => {
    const url = await getWorkerDatabaseUrl(inject);
    await withPool(url, async (pool) => {
      const adapter = drizzleAdapter(drizzle(pool));
      const callback = vi.fn(
        async (tx: Parameters<Parameters<NonNullable<typeof adapter.transaction>>[0]>[0]) => {
          if (callback.mock.calls.length === 1) {
            const failure = tx.execute(
              sql`DO $$ BEGIN RAISE EXCEPTION 'private' USING ERRCODE = '40001'; END $$`,
            );
            if (caught) await failure.catch(() => {});
            else await failure;
          }
          return "committed";
        },
      );
      await expect(adapter.transaction!(callback)).resolves.toBe("committed");
      expect(callback).toHaveBeenCalledTimes(2);
    });
  });

  it("survives backend termination with a sanitized rejection in a child process", async () => {
    const url = await getWorkerDatabaseUrl(inject);
    const child = fileURLToPath(new URL("../fixtures/terminated-composition.ts", import.meta.url));
    const result = await execute(process.execPath, ["--experimental-strip-types", child], {
      env: { ...process.env, REVIEW3_DATABASE_URL: url },
      timeout: 15_000,
    });
    expect(result.stdout.trim()).toBe("sanitized; process alive");
    expect(result.stderr).not.toContain("Unhandled 'error' event");
  });
});
