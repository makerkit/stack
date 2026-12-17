import { EventEmitter } from "node:events";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { pgTable, text } from "drizzle-orm/pg-core";
import type { Pool, PoolClient } from "pg";
import { describe, expect, it, vi } from "vite-plus/test";
import { drizzleAdapter } from "../src/drizzle-adapter.ts";

function fixture(failures: string[] = []) {
  const clients: ReturnType<typeof makeClient>[] = [];
  const pool = {
    totalCount: 0,
    query: vi.fn(async () => ({ rows: [] })),
    connect: vi.fn(async () => {
      const client = makeClient(failures.shift());
      clients.push(client);
      return client as unknown as PoolClient;
    }),
  };
  const database = drizzle(pool as unknown as Pool);
  const adapter = drizzleAdapter(database);
  return { adapter, clients, pool, database };
}

function makeClient(failure?: string) {
  let aborted = false;
  const client = new EventEmitter();
  const query = vi.fn(async (statement: string | { text: string }) => {
    const text = typeof statement === "string" ? statement : statement.text;
    if (
      text.includes("private_failure") ||
      (text.includes("execute_command") && failure !== undefined)
    ) {
      aborted = true;
      throw Object.assign(new Error("private SQL and parameters"), { code: failure ?? "23505" });
    }
    const command = text === "COMMIT" && aborted ? "ROLLBACK" : text;
    const rows = text.includes("execute_command")
      ? [{ result: { ok: true, replayed: false, bookingId: null, affected: 0 } }]
      : [];
    return { command, rows };
  });
  return Object.assign(client, { query, release: vi.fn() });
}

describe("DEC013 node-postgres ownership regressions", () => {
  it("uses the request pool behind a get-only database proxy", async () => {
    const f = fixture();
    // Void exposes an empty proxy target and forwards only property reads.
    const proxy = new Proxy({} as typeof f.database, {
      get: (_target, key) => Reflect.get(f.database, key),
    });
    const adapter = drizzleAdapter(() => proxy);
    await adapter.transaction!(async (tx) => {
      await tx.execute(sql`SELECT 1`);
      const nativeProxy = new Proxy({} as typeof tx, {
        get: (_target, key) => Reflect.get(tx, key),
      });
      expect(() => drizzleAdapter(nativeProxy)).toThrow(
        expect.objectContaining({ details: { reason: "invalid_source", value: "db" } }),
      );
    });
    expect(f.pool.connect).toHaveBeenCalledOnce();
    expect(f.clients[0]?.query).toHaveBeenLastCalledWith("COMMIT");
  });

  it.each(["execute", "$client"])("sanitizes errors resolving a proxied %s", (property) => {
    const { database } = fixture();
    const proxy = new Proxy(database, {
      get(target, key) {
        if (key === property) throw new Error("private connection details");
        return Reflect.get(target, key);
      },
    });
    expect(() => drizzleAdapter(proxy)).toThrow(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "invalid_source", value: "db" },
      }),
    );
  });

  it("rejects a single Client with invalid_source and use a Pool guidance", () => {
    const client = { query: vi.fn(), connect: vi.fn() };
    expect(() => drizzleAdapter(drizzle(client as unknown as Pool))).toThrow(/Use a Pool/);
    expect(() => drizzleAdapter(drizzle(client as unknown as Pool))).toThrow(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "invalid_source", value: "db" },
      }),
    );
  });

  it("checks the COMMIT tag after a caught native failure and discards the client", async () => {
    const f = fixture();
    await expect(
      f.adapter.transaction!(async (tx) => {
        await tx.execute(sql`SELECT private_failure`).catch(() => {});
      }),
    ).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
      details: { reason: "transaction_rolled_back" },
    });
    expect(f.pool.connect).toHaveBeenCalledOnce();
    expect(f.clients[0]!.release).toHaveBeenCalledWith(true);
    expect(f.clients[0]!.listenerCount("error")).toBe(0);
  });

  it.each(["40001", "40P01"])(
    "retries native %s failures with at most three callbacks",
    async (code) => {
      const f = fixture([code, code, code]);
      const callback = vi.fn(
        async (tx: Parameters<Parameters<NonNullable<typeof f.adapter.transaction>>[0]>[0]) => {
          await tx.execute(sql`SELECT private_failure`);
        },
      );
      await expect(f.adapter.transaction!(callback)).rejects.toMatchObject({
        code: "CONCURRENCY_RETRY_EXHAUSTED",
      });
      expect(callback).toHaveBeenCalledTimes(3);
      expect(f.pool.connect).toHaveBeenCalledTimes(3);
    },
  );

  it("retries caught native serialization failures", async () => {
    const f = fixture(["40001"]);
    const callback = vi.fn(
      async (tx: Parameters<Parameters<NonNullable<typeof f.adapter.transaction>>[0]>[0]) => {
        if (f.clients.length === 1) await tx.execute(sql`SELECT private_failure`).catch(() => {});
        return "committed";
      },
    );
    await expect(f.adapter.transaction!(callback)).resolves.toBe("committed");
    expect(callback).toHaveBeenCalledTimes(2);
  });

  it("sanitizes native DrizzleQueryError without SQL, parameters or cause", async () => {
    const f = fixture();
    const result = f.adapter.transaction!(async (tx) => tx.execute(sql`SELECT private_failure`));
    await expect(result).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
    await result.catch((error: unknown) => {
      expect(String(error)).not.toContain("private");
      expect(error).not.toHaveProperty("cause");
      expect(error).not.toHaveProperty("query");
    });
  });

  it("handles checked-out client error events and discards the client", async () => {
    const f = fixture();
    await expect(
      f.adapter.transaction!(async () => {
        const client = f.clients[0]!;
        expect(client.listenerCount("error")).toBeGreaterThan(0);
        client.emit("error", new Error("terminated"));
      }),
    ).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
    expect(f.clients[0]!.release).toHaveBeenCalledWith(true);
  });

  it("uses pool ownership and its retry budget for standalone root commands", async () => {
    const f = fixture(["40001", "40P01"]);
    await expect(
      f.adapter.execute({
        type: "idempotency.purgeExpired",
        tenantId: "tenant",
        before: "2026-11-01T00:00:00.000Z",
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(f.pool.connect).toHaveBeenCalledTimes(3);
    expect(f.pool.query).not.toHaveBeenCalled();
    for (const client of f.clients) {
      expect(client.query.mock.calls[0]?.[0]).toBe("BEGIN");
      expect(client.release).toHaveBeenCalledOnce();
    }
  });

  it("retries native typed select failures on the checked-out client", async () => {
    const f = fixture(["40001"]);
    const table = pgTable("private_failure", { id: text("id") });
    let runs = 0;
    await expect(
      f.adapter.transaction!(async (tx) => {
        runs++;
        if (runs === 1) await tx.select().from(table);
        return "committed";
      }),
    ).resolves.toBe("committed");
    expect(runs).toBe(2);
    expect(f.pool.query).not.toHaveBeenCalled();
  });

  it("expires nested native handles when the composition finishes", async () => {
    const f = fixture();
    let saved: unknown;
    await f.adapter.transaction!(async (tx) => {
      await tx.transaction(async (nested) => {
        saved = nested;
      });
    });
    await expect(
      f.adapter.read.resources.get(
        { tenantId: "tenant", id: "host" },
        {
          transaction: saved as Parameters<
            Parameters<NonNullable<typeof f.adapter.transaction>>[0]
          >[0],
        },
      ),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "invalid_transaction" },
    });
  });
});
