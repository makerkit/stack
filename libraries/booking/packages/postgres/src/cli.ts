#!/usr/bin/env node
import { isStackError } from "@makerkit/stack-kit";
import { renderSql } from "@makerkit/stack-kit/sql";
import { parseArgs } from "./cli/args.ts";
import { exportDrizzleKit } from "./cli/export-drizzle-kit.ts";
import { migrateCommand } from "./cli/migrate.ts";
import { migrations } from "./migrations.ts";

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === "sql") {
    process.stdout.write(await renderSql({ migrations, schema: args.schema }));
  } else if (args.command === "export") {
    const result = await exportDrizzleKit(args);
    for (const path of result.paths) process.stderr.write(`Generated ${JSON.stringify(path)}\n`);
  } else {
    const result = await migrateCommand({
      ...args,
      ...(process.env.DATABASE_URL === undefined ? {} : { databaseUrl: process.env.DATABASE_URL }),
    });
    process.stderr.write(
      `Booking schema is at version ${result.version}; applied ${result.appliedCount} migration(s).\n`,
    );
  }
} catch (error) {
  // Only library-owned messages escape; driver errors, SQL and argument values do not.
  // BookingError and the kit's migration errors both extend StackError.
  const diagnosticError = isStackError(error) ? error : undefined;
  const message = diagnosticError?.message ?? "Booking installation command failed.";
  const { reason, value, namespace, version } = diagnosticError?.details ?? {};
  // Booking errors name a ledger row as `value`; the kit's migration errors use namespace/version.
  const row =
    typeof namespace === "string" && typeof version === "number"
      ? `${namespace}/${version}`
      : value;
  const descriptor = typeof row === "string" && /^core\/[1-9]\d{0,9}$/.test(row) ? ` (${row})` : "";
  const diagnostic =
    typeof reason === "string" && /^[a-z][a-z_]{0,63}$/.test(reason)
      ? ` [${reason}]${descriptor}`
      : "";
  process.stderr.write(`${message}${diagnostic}\n`);
  process.exitCode = 1;
}
