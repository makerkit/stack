import type { Client } from "pg";
import { expect } from "vite-plus/test";
import { quoteSchemaName } from "../../src/internal/schema-name.ts";

/** Verifies the precision constraint, then seeds a legacy row for defensive read tests. */
export async function seedLegacyTimestamp(
  client: Client,
  input: { schema: string; table: string; column: string; updateSql: string },
): Promise<void> {
  const constraint = `${input.table}_${input.column}_check`;

  await client.query("SAVEPOINT precision_constraint");
  await expect(client.query(input.updateSql)).rejects.toMatchObject({
    code: "23514",
    constraint,
  });
  await client.query("ROLLBACK TO SAVEPOINT precision_constraint");
  await client.query("RELEASE SAVEPOINT precision_constraint");

  // Only this test transaction admits legacy data; production keeps the check.
  await client.query(
    `ALTER TABLE ${quoteSchemaName(input.schema)}.${quoteSchemaName(input.table)}
      DROP CONSTRAINT ${quoteSchemaName(constraint)}`,
  );
  await client.query(input.updateSql);
}
