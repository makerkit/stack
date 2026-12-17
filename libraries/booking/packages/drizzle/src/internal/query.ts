import type { SQL } from "drizzle-orm";
import { bindCompiledSql } from "./bind-sql.ts";
import { unwrapQueryError } from "./query-errors.ts";
import { normalizeRows } from "./results.ts";

/** Executes compiler-owned SQL on the supplied database or native transaction. */
export async function query<R>(
  database: { execute(query: SQL): PromiseLike<unknown> },
  text: string,
  parameters: unknown[],
): Promise<{ rows: R[] }> {
  const bound = bindCompiledSql(text, parameters);
  let result: unknown;

  try {
    result = await database.execute(bound);
  } catch (error) {
    throw unwrapQueryError(error);
  }

  return normalizeRows<R>(result);
}
