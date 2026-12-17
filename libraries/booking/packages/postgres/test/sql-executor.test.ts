import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import type { BookingAdapter } from "@makerkit/booking/adapter";
import type { PostgresAdapterOptions } from "../src/index.ts";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";

describe("SQL executor transport (ADR-0016)", () => {
  it("supports query-only transports and requires transactions explicitly", async () => {
    const executor: SqlExecutor = { query: async <R>() => ({ rows: [] as R[] }) };
    expectTypeOf(executor).toExtend<SqlExecutor>();
    // @ts-expect-error Query-only transports cannot promise transaction support.
    const transactional: TransactionalSqlExecutor = executor;
    expect(transactional).not.toHaveProperty("transaction");
    expectTypeOf<Parameters<BookingAdapter<never>["execute"]>[1]>().toEqualTypeOf<
      { transaction?: never } | undefined
    >();
    expectTypeOf<Parameters<BookingAdapter<SqlExecutor>["execute"]>[1]>().toEqualTypeOf<
      { transaction?: SqlExecutor } | undefined
    >();
    const options: PostgresAdapterOptions = { schema: "custom_booking" };
    expect(options.schema).toBe("custom_booking");
    expect(await executor.query("SELECT 1", [])).toEqual({ rows: [] });
  });
});
