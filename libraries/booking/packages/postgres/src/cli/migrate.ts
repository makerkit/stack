import { BookingError } from "@makerkit/booking";
import { isStackError } from "@makerkit/stack-kit";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { migrations } from "../migrations.ts";

/** Runs migrations using one owned session, closing it even when connection or migration fails. */
export async function migrateCommand(input: {
  schema: string;
  connectionString?: string;
  databaseUrl?: string;
}): Promise<{ version: number; appliedCount: number }> {
  const connectionString = input.connectionString ?? input.databaseUrl;
  if (!connectionString) {
    throw new BookingError(
      "VALIDATION_FAILED",
      "Provide --connection-string <url> or set DATABASE_URL to run migrations.",
      { details: { reason: "connection_string_missing", value: "migrate" } },
    );
  }
  // Only the Node CLI loads the optional driver; SQL emission never needs it.
  const { Client } = await import("pg").catch(() => {
    throw new BookingError(
      "ADAPTER_ERROR",
      "The migrate command requires pg. Install pg in your application and retry.",
      { details: { reason: "pg_unavailable", value: "migrate" } },
    );
  });
  let client: InstanceType<typeof Client>;
  try {
    client = new Client({ connectionString });
  } catch {
    throw connectionFailure();
  }

  let result: Awaited<ReturnType<typeof migrate>>;
  let closeFailed = false;
  try {
    try {
      await client.connect();
    } catch {
      throw connectionFailure();
    }
    try {
      result = await migrate({ executor: fromPg(client), migrations, schema: input.schema });
    } catch (error) {
      if (isBtreeGistUnavailable(error)) throw btreeGistUnavailable();
      // Stack migration refusals carry stable codes and sanitized details; driver errors do not.
      if (isStackError(error)) throw error;
      throw new BookingError("ADAPTER_ERROR", "Booking schema migration failed.", {
        details: { reason: "migration_failed", value: "migrate" },
      });
    }
  } finally {
    try {
      await client.end();
    } catch {
      closeFailed = true;
    }
  }

  // A close failure after success must not suggest that the migrations were rolled back.
  if (closeFailed) {
    throw new BookingError(
      "ADAPTER_ERROR",
      "Migrations completed, but closing the database session failed.",
      { details: { reason: "connection_close_failed", value: "migrate" } },
    );
  }
  return { version: result.version, appliedCount: result.applied.length };
}

function connectionFailure(): BookingError {
  return new BookingError(
    "ADAPTER_ERROR",
    "Could not connect to PostgreSQL. Check the database URL, credentials, and connectivity.",
    { details: { reason: "connection_failed", value: "migrate" } },
  );
}

/** Migration 0001 raises this DETAIL when it cannot create the btree_gist extension. */
function isBtreeGistUnavailable(error: unknown): boolean {
  if (!isStackError(error, "MIGRATION_FAILED")) return false;
  const cause: unknown = error.cause;
  return (
    typeof cause === "object" &&
    cause !== null &&
    "detail" in cause &&
    cause.detail === "btree_gist_unavailable"
  );
}

function btreeGistUnavailable(): BookingError {
  return new BookingError(
    "ADAPTER_ERROR",
    "btree_gist is required; ask a database administrator to provision it.",
    { details: { reason: "btree_gist_unavailable", value: "btree_gist" } },
  );
}
