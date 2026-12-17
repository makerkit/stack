import { describe, expect, test } from "vite-plus/test";
import { checkSchema, defineMigrations } from "../src/sql/index.ts";
import { createTestDatabase, fakeClock } from "../src/testing.ts";

const approvals = defineMigrations({
  namespace: "approvals",
  defaultSchema: "approvals",
  migrations: [
    {
      version: 1,
      name: "0001_init",
      sql: "CREATE TABLE __SCHEMA__.request (id text PRIMARY KEY);",
    },
  ],
});
const inbox = defineMigrations({
  namespace: "shared_inbox",
  defaultSchema: "shared_inbox",
  migrations: [
    {
      version: 1,
      name: "0001_init",
      sql: "CREATE TABLE __SCHEMA__.message (id text PRIMARY KEY);",
    },
  ],
});

describe("createTestDatabase", () => {
  test("applies every set in its default schema", async () => {
    const db = await createTestDatabase({ migrations: [approvals, inbox] });
    try {
      await db.executor.query("INSERT INTO approvals.request (id) VALUES ($1)", ["r1"]);
      const { rows } = await db.executor.query("SELECT id FROM approvals.request", []);
      expect(rows).toEqual([{ id: "r1" }]);
      await expect(
        checkSchema({ executor: db.executor, migrations: inbox }),
      ).resolves.toMatchObject({
        schema: "shared_inbox",
        version: 1,
      });
    } finally {
      await db.close();
    }
  });

  test("puts every set in a chosen schema", async () => {
    const db = await createTestDatabase({ migrations: approvals, schema: "Custom" });
    try {
      await expect(
        db.executor.query('SELECT count(*)::int AS n FROM "Custom".request', []),
      ).resolves.toEqual({ rows: [{ n: 0 }] });
    } finally {
      await db.close();
    }
  });

  test("a failing migration rejects", async () => {
    const broken = defineMigrations({
      namespace: "broken",
      defaultSchema: "broken",
      migrations: [{ version: 1, name: "0001", sql: "SELECT * FROM nowhere;" }],
    });
    await expect(createTestDatabase({ migrations: broken })).rejects.toMatchObject({
      code: "MIGRATION_FAILED",
    });
  });
});

describe("fakeClock", () => {
  test("starts at a fixed default and moves only when told", () => {
    const clock = fakeClock();
    expect(clock.now().toISOString()).toBe("2026-01-01T00:00:00.000Z");
    clock.advance(1_500);
    expect(clock.now().toISOString()).toBe("2026-01-01T00:00:01.500Z");
    clock.set("2027-06-01T12:00:00Z");
    expect(clock.now().toISOString()).toBe("2027-06-01T12:00:00.000Z");
  });

  test("returns fresh Date objects", () => {
    const clock = fakeClock(new Date("2026-03-01T00:00:00Z"));
    const first = clock.now();
    first.setFullYear(1999);
    expect(clock.now().toISOString()).toBe("2026-03-01T00:00:00.000Z");
  });

  test("rejects invalid instants and durations", () => {
    expect(() => fakeClock("not a date")).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
    const clock = fakeClock(0);
    expect(() => clock.set(Number.NaN)).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    expect(() => clock.advance(Number.POSITIVE_INFINITY)).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
  });
});
