import { PGlite } from "@electric-sql/pglite";
import { expect, expectTypeOf, test } from "vite-plus/test";
import type { SqlExecutor } from "../src/sql/index.ts";
import { sqlSession } from "../src/sql/index.ts";
import { fromPGlite } from "../src/sql/pglite.ts";

test("PGlite executors over one database share a session identity; two databases do not", async () => {
  const first = new PGlite();
  const second = new PGlite();
  try {
    const executor = fromPGlite(first);
    const identity = executor[sqlSession];
    // An opaque, frozen token: it compares, and grants nothing.
    expect(identity).not.toBe(first);
    expect(Object.isFrozen(identity)).toBe(true);
    expect(Object.keys(identity!)).toEqual([]);
    // A second adapter over the same database is still the same session.
    expect(fromPGlite(first)[sqlSession]).toBe(identity);
    const seen = await executor.transaction(async (tx) => {
      const inner = await tx.savepoint!(async (savepoint) => savepoint[sqlSession]);
      return [tx[sqlSession], inner];
    });
    expect(seen).toEqual([identity, identity]);
    expect(seen[0]).toBe(identity);
    expect(fromPGlite(second)[sqlSession]).not.toBe(identity);
  } finally {
    await first.close();
    await second.close();
  }
});

test("the session key is a string literal, so executors from any installed copy agree", () => {
  // A unique symbol declared by two copies of the package would be two unrelated types.
  expectTypeOf<typeof sqlSession>().toEqualTypeOf<"@makerkit/stack-kit/sql/session">();
  expectTypeOf<SqlExecutor["@makerkit/stack-kit/sql/session"]>().toEqualTypeOf<
    object | undefined
  >();
});
