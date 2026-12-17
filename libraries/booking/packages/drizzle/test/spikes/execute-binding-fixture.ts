import { sql } from "drizzle-orm";

const metadata = {
  label: "O'Reilly \\ 東京 $1; SELECT pg_sleep(10); --",
  nested: { enabled: true, values: [1, null, "two"] },
};

/** Fixed compiler-output fixture; production tokenization belongs to PRD 10 US003. */
export const compiledQuery = {
  sql: "SELECT $1::text::jsonb AS payload, $2::timestamptz AS instant",
  parameters: [JSON.stringify(metadata), "2026-11-01T05:30:00.123Z"],
};

/** Reconstructs this fixed fixture with compiler-owned fragments and bound values. */
export function boundQuery() {
  return sql.join([
    sql.raw("SELECT "),
    sql.param(compiledQuery.parameters[0]),
    sql.raw("::text::jsonb AS payload, "),
    sql.param(compiledQuery.parameters[1]),
    sql.raw("::timestamptz AS instant"),
  ]);
}

/** Expected execute rows retain JSON objects and exact timestamp milliseconds. */
export const expectedRows = [{ payload: metadata, instant: "2026-11-01 05:30:00.123+00" }];
