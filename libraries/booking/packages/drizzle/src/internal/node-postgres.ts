import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { BookingError } from "@makerkit/booking";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import type { PgDialect } from "drizzle-orm/pg-core";
import type { Pool, PoolClient } from "pg";
import type { DrizzleDatabase, DrizzleTransaction } from "../types.ts";
import type { Composition } from "./composition.ts";

/** Identifies node-postgres sources without loading its optional runtime driver. */
export function nodePostgresPool<Tx>(database: DrizzleDatabase<Tx>): Pool | undefined {
  let client: unknown;
  try {
    client = Reflect.get(database, "$client");
  } catch {
    throw new BookingError("VALIDATION_FAILED", "Invalid Drizzle adapter configuration.", {
      details: { reason: "invalid_source", value: "db" },
    });
  }
  if (typeof client !== "object" || client === null) return undefined;
  if (!("query" in client) || !("connect" in client)) return undefined;

  if (!("totalCount" in client) || typeof client.totalCount !== "number") {
    throw new BookingError("VALIDATION_FAILED", "Use a Pool for node-postgres databases.", {
      details: { reason: "invalid_source", value: "db" },
    });
  }

  return client as Pool;
}

function observeClientQueries(
  client: PoolClient,
  onFailure: (error: unknown) => void,
  assertActive?: () => void,
): PoolClient {
  const clientQuery = client.query.bind(client);
  return new Proxy(client, {
    get(target, key) {
      if (key === "query") {
        return async (...args: unknown[]) => {
          assertActive?.();
          try {
            return await Reflect.apply(clientQuery, undefined, args);
          } catch (error) {
            onFailure(error);
            throw error;
          }
        };
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function nativeTransaction<Tx>(
  database: DrizzleDatabase<Tx>,
  client: PoolClient,
  assertActive: (native: Tx) => void,
  onFailure: (error: unknown) => void,
  driver: typeof import("drizzle-orm/node-postgres"),
): Tx {
  const { NodePgSession, NodePgTransaction } = driver;
  // Drizzle 0.45.4 exposes these constructors, but keeps the configured dialect
  // and session metadata protected. Preserve them for casing, relations and logging.
  const configured = database as unknown as {
    dialect: PgDialect;
    session: {
      schema: ConstructorParameters<typeof NodePgSession>[2];
      options: ConstructorParameters<typeof NodePgSession>[3];
    };
  };
  const bound = observeClientQueries(client, onFailure, () => assertActive(native));
  const session = new NodePgSession(
    bound,
    configured.dialect,
    configured.session.schema,
    configured.session.options,
  );

  const native = new NodePgTransaction(
    configured.dialect,
    session,
    configured.session.schema,
  ) as Tx;
  return native;
}

/** Uses the public pool adapter to own checkout, error events, commit and release. */
export function createPoolExecutor<Tx extends DrizzleTransaction<Tx>>(
  database: DrizzleDatabase<Tx>,
  pool: Pool,
  composition: Composition<Tx>,
): TransactionalSqlExecutor {
  let native: Tx;
  let driver: typeof import("drizzle-orm/node-postgres");
  const bridge = new Proxy(pool, {
    get(target, key) {
      if (key === "connect") {
        return async () => {
          const client = await target.connect();
          try {
            native = nativeTransaction(
              database,
              client,
              composition.assertActive,
              composition.recordNativeFailure,
              driver,
            );
            // Joined reads go through fromPg, while native SQL goes through
            // Drizzle. Observe both on the same checkout. The pool still owns
            // BEGIN, COMMIT, ROLLBACK and release outside the native callback.
            return observeClientQueries(client, (error) => {
              if (composition.isActive()) composition.recordNativeFailure(error);
            });
          } catch (error) {
            client.release(true);
            throw error;
          }
        };
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  // The outer PostgreSQL adapter owns the one retry budget for native SQL
  // and Booking operations. The transport owns a single checkout per attempt.
  const transport = fromPg(bridge);

  return {
    async query<R>(text: string, parameters: unknown[]) {
      const result = await pool.query(text, parameters);
      return { rows: result.rows as R[] };
    },
    async transaction(fn) {
      // Load the optional driver before checkout: error events must be handled
      // immediately after the pool hands its client to the owning adapter.
      driver = await import("drizzle-orm/node-postgres");
      return transport.transaction((session) => composition.runSession(native, () => fn(session)));
    },
  };
}
