import type { BookingCommand, CommandResult } from "@makerkit/booking/adapter";
import type { Pool, PoolClient } from "pg";
import { encodeCommand } from "../../src/internal/command-codec.ts";
import { quoteSchemaName } from "../../src/internal/schema-name.ts";

/** A committed command result, or the unexpected driver failure and its SQLSTATE. */
export type CommandRaceOutcome =
  | { result: CommandResult; error: null }
  | { result: null; error: unknown; sqlstate: string | null };

/** Calls the candidate directly without adapter retries that could hide a deadlock. */
export async function executeRaceCommand(
  client: Pick<PoolClient, "query">,
  schema: string,
  command: BookingCommand,
): Promise<CommandResult> {
  const response = await client.query<{ result: CommandResult }>(
    `SELECT ${quoteSchemaName(schema)}.execute_command($1::jsonb) AS result`,
    [encodeCommand(command)],
  );
  const row = response.rows[0];

  if (!row) throw new Error("Command returned no row");

  return row.result;
}

async function attemptCommand(
  client: PoolClient,
  schema: string,
  command: BookingCommand,
  barrier: Promise<void>,
): Promise<CommandRaceOutcome> {
  await barrier;

  try {
    const result = await executeRaceCommand(client, schema, command);

    // Commit expected failures too: the SQL command must undo its own partial writes.
    await client.query("COMMIT");

    return { result, error: null };
  } catch (error) {
    await client.query("ROLLBACK");

    const sqlstate =
      error instanceof Error && "code" in error && typeof error.code === "string"
        ? error.code
        : null;

    return { result: null, error, sqlstate };
  }
}

async function beginRaceSessions(sessions: PoolClient[]): Promise<void> {
  const beginnings = await Promise.allSettled(
    sessions.map(async (client) => {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query("SET LOCAL statement_timeout = '15s'");

      const response = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");

      return response.rows[0]?.pid;
    }),
  );
  const pids = beginnings.map((beginning) => {
    if (beginning.status === "rejected") throw beginning.reason;

    return beginning.value;
  });

  if (pids.includes(undefined) || new Set(pids).size !== sessions.length) {
    throw new Error("Race requires one distinct PostgreSQL backend per command");
  }
}

async function releaseRaceSessions(clients: PoolClient[]): Promise<void> {
  const cleanups = await Promise.allSettled(
    clients.map(async (client) => {
      try {
        await client.query("ROLLBACK");
        client.release();
      } catch (error) {
        client.release(true);
        throw error;
      }
    }),
  );

  for (const cleanup of cleanups) {
    if (cleanup.status === "rejected") throw cleanup.reason;
  }
}

/** Runs commands on distinct borrowed sessions, releasing a barrier after all BEGINs. */
export async function runCommandRace(
  pool: Pool,
  schema: string,
  commands: BookingCommand[],
): Promise<CommandRaceOutcome[]> {
  const clients: PoolClient[] = [];

  try {
    // Settle every acquisition before cleanup, including a partially failed setup.
    const connections = await Promise.allSettled(
      commands.map(async () => {
        const client = await pool.connect();
        clients.push(client);

        return client;
      }),
    );
    const sessions = connections.map((connection) => {
      if (connection.status === "rejected") throw connection.reason;

      return connection.value;
    });
    await beginRaceSessions(sessions);

    let release = () => {};
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const attempts = sessions.map((client, index) =>
      attemptCommand(client, schema, commands[index]!, barrier),
    );

    release();

    // Drain every transaction before assertions or teardown, even if rollback fails.
    const settled = await Promise.allSettled(attempts);

    return settled.map((attempt) => {
      if (attempt.status === "rejected") throw attempt.reason;

      return attempt.value;
    });
  } finally {
    await releaseRaceSessions(clients);
  }
}
