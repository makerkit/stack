import { BookingError } from "@makerkit/booking";
import { isStackError } from "@makerkit/stack-kit";
import { checkSchema as checkLedger } from "@makerkit/stack-kit/sql";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { migrations } from "../migrations.ts";

/** Both exclusions must use the exact tenant, resource, bounds and active predicate. */
function exclusion(table: "allocations" | "resource_blocks") {
  const prefix = table === "allocations" ? "blocked_" : "";
  const predicate = table === "allocations" ? "blocking" : "(cancelled_at IS NULL)";
  return `EXISTS (SELECT 1 FROM pg_catalog.pg_constraint con
           JOIN pg_catalog.pg_class t ON t.oid = con.conrelid
           JOIN pg_catalog.pg_index i ON i.indexrelid = con.conindid
           JOIN pg_catalog.pg_class index_class ON index_class.oid = i.indexrelid
           JOIN pg_catalog.pg_am am ON am.oid = index_class.relam
           WHERE t.relnamespace = n.oid AND t.relname = '${table}'
             AND con.conname = '${table}_no_overlap'
             AND con.contype = 'x' AND con.convalidated AND NOT con.condeferrable
             AND i.indisvalid AND i.indisready AND i.indimmediate
             AND am.amname = 'gist' AND i.indnkeyatts = 3
             AND pg_catalog.pg_get_indexdef(i.indexrelid, 1, true) = 'tenant_id'
             AND pg_catalog.pg_get_indexdef(i.indexrelid, 2, true) = 'resource_id'
             AND pg_catalog.pg_get_indexdef(i.indexrelid, 3, true)
               = 'tstzrange(${prefix}starts_at, ${prefix}ends_at, ''[)''::text)'
             AND pg_catalog.pg_get_expr(i.indpred, i.indrelid) = '${predicate}'
             AND ARRAY(SELECT o.oprname FROM unnest(con.conexclop) WITH ORDINALITY spec(op, pos)
                      JOIN pg_catalog.pg_operator o ON o.oid = spec.op ORDER BY spec.pos)
               = ARRAY['=', '=', '&&']::name[])`;
}

function outdated(
  schema: string,
  reason: string,
  details: { readonly requiredVersion: number; readonly actualVersion: number },
): BookingError<"SCHEMA_OUTDATED"> {
  let message = `Booking schema requires migration. Run makerkit-booking migrate --schema ${schema} before starting the application.`;
  if (reason === "allocation_exclusion_missing") {
    message = `Booking schema ${schema} has drifted. Keep booking writes disabled and restore the allocations_no_overlap exclusion constraint using the migration definition, then rerun checkSchema().`;
  }
  if (reason === "block_exclusion_missing") {
    message = `Booking schema ${schema} has drifted. Restore resource_blocks_no_overlap before accepting writes.`;
  }
  if (reason === "event_position_trigger_missing") {
    message = `Booking schema ${schema} has drifted. Restore the event position triggers using the migration definition, then rerun checkSchema().`;
  }
  return new BookingError("SCHEMA_OUTDATED", message, {
    details: { reason, value: schema, namespace: migrations.namespace, ...details },
  });
}

function schemaCheckFailed(reason: string, value = "checkSchema"): BookingError<"ADAPTER_ERROR"> {
  return new BookingError("ADAPTER_ERROR", "Booking schema check failed.", {
    details: { reason, value },
  });
}

/** Validates the migration ledger with the shared Stack rules, mapped to Booking's errors. */
async function checkMigrationLedger(executor: SqlExecutor, schema: string): Promise<number> {
  try {
    return (await checkLedger({ executor, migrations, schema })).version;
  } catch (error) {
    if (isStackError(error, "SCHEMA_OUTDATED")) {
      const { reason, requiredVersion, actualVersion } = error.details;
      throw outdated(schema, typeof reason === "string" ? reason : "migrations_pending", {
        requiredVersion: typeof requiredVersion === "number" ? requiredVersion : 0,
        actualVersion: typeof actualVersion === "number" ? actualVersion : 0,
      });
    }
    if (
      isStackError(error, "MIGRATION_CHECKSUM_MISMATCH") ||
      isStackError(error, "MIGRATION_HISTORY_INVALID")
    ) {
      // The value names the offending ledger row, e.g. "core/1", for operators.
      const { namespace, version } = error.details;
      throw schemaCheckFailed(
        error.code.toLowerCase(),
        typeof namespace === "string" && typeof version === "number"
          ? `${namespace}/${version}`
          : "checkSchema",
      );
    }
    throw schemaCheckFailed("schema_check_failed");
  }
}

/**
 * Checks installation compatibility at startup without writes, locks or migration.
 * Validates the migration ledger (newer well-formed history is accepted during rolling
 * deploys), then verifies the allocation exclusion constraint and event triggers that the
 * write path relies on. Missing, outdated or drifted installations raise SCHEMA_OUTDATED;
 * malformed history and inaccessible metadata raise sanitized ADAPTER_ERROR failures.
 */
export async function checkSchema(input: {
  executor: SqlExecutor;
  schema: string;
}): Promise<{ version: number }> {
  const { executor, schema } = input;
  const version = await checkMigrationLedger(executor, schema);
  const latest = { requiredVersion: migrations.migrations.length, actualVersion: version };

  let state:
    | {
        exclusion_exists?: unknown;
        block_exclusion_exists?: unknown;
        event_trigger_exists?: unknown;
      }
    | undefined;
  try {
    const result = await executor.query<{
      exclusion_exists: unknown;
      block_exclusion_exists: unknown;
      event_trigger_exists: unknown;
    }>(
      `SELECT ${exclusion("allocations")} AS exclusion_exists,
         ${exclusion("resource_blocks")} AS block_exclusion_exists,
         EXISTS (SELECT 1 FROM pg_catalog.pg_trigger trigger
           JOIN pg_catalog.pg_class t ON t.oid = trigger.tgrelid
           JOIN pg_catalog.pg_proc fn ON fn.oid = trigger.tgfoid
           WHERE t.relnamespace = n.oid AND t.relname = 'booking_events'
             AND trigger.tgname = 'assign_event_position' AND trigger.tgenabled IN ('O','A')
             AND trigger.tgtype = 7 AND trigger.tgqual IS NULL
             AND fn.pronamespace = n.oid AND fn.proname = 'assign_event_position'
             AND fn.pronargs = 0 AND fn.prosecdef)
         AND EXISTS (SELECT 1 FROM pg_catalog.pg_trigger trigger
           JOIN pg_catalog.pg_class t ON t.oid = trigger.tgrelid
           JOIN pg_catalog.pg_proc fn ON fn.oid = trigger.tgfoid
           WHERE t.relnamespace = n.oid AND t.relname = 'booking_events_pending'
             AND trigger.tgname = 'flush_booking_event' AND trigger.tgenabled IN ('O','A')
             AND trigger.tgtype = 5 AND trigger.tgqual IS NULL AND trigger.tgdeferrable AND trigger.tginitdeferred
             AND fn.pronamespace = n.oid AND fn.proname = 'flush_booking_event'
             AND fn.pronargs = 0 AND fn.prosecdef) AS event_trigger_exists
       FROM (SELECT 1) seed
       LEFT JOIN pg_catalog.pg_namespace n ON n.nspname = $1`,
      [schema],
    );
    state = result.rows[0];
  } catch {
    throw schemaCheckFailed("schema_check_failed");
  }

  if (state?.exclusion_exists !== true) {
    throw outdated(schema, "allocation_exclusion_missing", latest);
  }
  if (state.block_exclusion_exists !== true) {
    throw outdated(schema, "block_exclusion_missing", latest);
  }
  if (state.event_trigger_exists !== true) {
    throw outdated(schema, "event_position_trigger_missing", latest);
  }
  return { version };
}
