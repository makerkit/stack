import { migrations as limitsMigrations } from "@makerkit/limits/postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { llmCredits } from "../../examples/llm-credit-drawdown.ts";
import { migrations } from "../../src/postgres.ts";
import { databaseUrl, describeWithDatabase, SchemaJanitor } from "./environment.ts";

describeWithDatabase("LLM credit drawdown example", () => {
  const janitor = new SchemaJanitor();
  let pool: pg.Pool;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
  });

  afterAll(async () => {
    await janitor.drop(fromPg(pool));
    await pool.end();
  });

  test("holds unknown provider usage and atomically settles an exact charge once", async () => {
    const executor = fromPg(pool);
    const limitsSchema = janitor.name("llm_limits");
    const usageSchema = janitor.name("llm_usage");
    await migrate({ executor, migrations: limitsMigrations, schema: limitsSchema });
    await migrate({ executor, migrations, schema: usageSchema });

    const app = llmCredits({ executor, monthlyCredits: () => 100, limitsSchema, usageSchema });
    expect(() => app.forTenant("")).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    const credits = app.forTenant("tenant");
    await expect(credits.reserve("x".repeat(256), 60)).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    expect((await credits.availability()).left).toBe(100);
    await expect(credits.reserve("request/1", 60)).resolves.toEqual({
      status: "held",
      key: "request/1",
    });
    await expect(credits.reserve("request/1", 60)).resolves.toMatchObject({
      status: "duplicate",
    });
    await expect(credits.reserve("request/2", 50)).rejects.toMatchObject({
      code: "LIMIT_REACHED",
    });
    expect((await credits.availability()).left).toBe(40);

    const receipt = { key: "request/1", maxCredits: 60, actualCredits: 35, occurredAt: new Date() };
    // A failing usage write rolls the settlement back with it.
    await pool.query(
      `ALTER TABLE "${usageSchema}".event ADD CONSTRAINT reject_test_charge CHECK (quantity < 30)`,
    );
    await expect(credits.settle(receipt)).rejects.toThrow();
    expect((await credits.availability()).left).toBe(40);
    await pool.query(`ALTER TABLE "${usageSchema}".event DROP CONSTRAINT reject_test_charge`);

    await expect(credits.settle(receipt)).resolves.toEqual({ status: "settled" });
    await expect(credits.settle(receipt)).resolves.toEqual({
      status: "already_settled",
      late: false,
    });
    await expect(credits.settle({ ...receipt, occurredAt: new Date(0) })).rejects.toMatchObject({
      code: "KEY_CONFLICT",
    });
    expect((await credits.availability()).left).toBe(65);
    await expect(credits.reserve("request/2", 50)).resolves.toMatchObject({ status: "held" });
    await expect(credits.releaseUncharged("request/2")).resolves.toEqual({ status: "released" });
    expect((await credits.availability()).left).toBe(65);
    const { rows } = await pool.query(`SELECT quantity FROM "${usageSchema}".event`);
    expect(rows).toEqual([{ quantity: "35" }]);
  });
});
