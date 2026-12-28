import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { BookingError } from "@makerkit/booking";
import type { BookingAdapter } from "@makerkit/booking/adapter";
import { postgresAdapter } from "@makerkit/booking-postgres";
import {
  sqlSession,
  type SqlExecutor,
  type TransactionalSqlExecutor,
} from "@makerkit/stack-kit/sql";
import { createComposition } from "./internal/composition.ts";
import type { Composition } from "./internal/composition.ts";
import { query } from "./internal/query.ts";
import { createPoolExecutor, nodePostgresPool } from "./internal/node-postgres.ts";
import { unwrapQueryError } from "./internal/query-errors.ts";
import { createReads } from "./internal/reads.ts";
import {
  createTransactionExecutor,
  nativeSession,
  observeJoined,
} from "./internal/transaction-executor.ts";
import type { DrizzleAdapterOptions, DrizzleDatabase, DrizzleTransaction } from "./types.ts";

function invalidConfiguration(reason: "invalid_source" | "invalid_transaction"): BookingError {
  return new BookingError("VALIDATION_FAILED", "Invalid Drizzle adapter configuration.", {
    details: { reason, value: reason === "invalid_source" ? "db" : "transaction" },
  });
}

function isDatabase<Tx>(
  value: unknown,
  scope: "root" | "transaction",
): value is DrizzleDatabase<Tx> {
  if (typeof value !== "object" || value === null) return false;

  try {
    // A request-local proxy can forward methods without exposing them to `in`.
    if (typeof Reflect.get(value, "execute") !== "function") return false;
    if (typeof Reflect.get(value, "transaction") !== "function") return false;

    const rollback: unknown = Reflect.get(value, "rollback");
    return scope === "transaction"
      ? typeof rollback === "function"
      : rollback === undefined && !("rollback" in value);
  } catch {
    return false;
  }
}

function requireRoot<Tx>(value: unknown): DrizzleDatabase<Tx> {
  if (!isDatabase<Tx>(value, "root")) {
    throw invalidConfiguration("invalid_source");
  }

  nodePostgresPool(value);

  return value;
}

/** Keep reads outside an in-flight command's savepoint, including concurrent calls. */
function serializeSession(executor: SqlExecutor, isActive: () => boolean): SqlExecutor {
  let pending = Promise.resolve();

  function run<T>(fn: () => Promise<T>): Promise<T> {
    const result = pending.then(() => {
      if (!isActive()) throw invalidConfiguration("invalid_transaction");

      return fn();
    });
    pending = result.then(
      () => {},
      () => {},
    );

    return result;
  }

  return {
    [sqlSession]: executor[sqlSession],
    query: <R>(text: string, parameters: unknown[]) =>
      run(() => executor.query<R>(text, parameters)),
    savepoint: <T>(fn: (inner: SqlExecutor) => Promise<T>) => run(() => executor.savepoint!(fn)),
  };
}

function createRootExecutor<Tx extends DrizzleTransaction<Tx>>(
  database: DrizzleDatabase<Tx>,
  composition?: Composition<Tx>,
): TransactionalSqlExecutor {
  return {
    query: <R>(text: string, parameters: unknown[]) => query<R>(database, text, parameters),
    async transaction<T>(fn: (transaction: SqlExecutor) => Promise<T>): Promise<T> {
      let callbackFailure: { error: unknown } | undefined;

      try {
        // Box results because postgres.js can transform returned arrays.
        const result = await database.transaction(async (native) => {
          let active = true;
          const executor = serializeSession(
            createTransactionExecutor(native),
            () => active && (composition?.isActive() ?? true),
          );

          try {
            const run = () => fn(executor);
            const value =
              composition === undefined ? await run() : await composition.runSession(native, run);

            return { value };
          } catch (error) {
            callbackFailure = { error };
            throw error;
          } finally {
            active = false;
          }
        });

        return result.value;
      } catch (error) {
        if (callbackFailure?.error === error) throw error;

        throw unwrapQueryError(error);
      }
    },
  };
}

/**
 * Creates a lazy adapter from a root Drizzle database or synchronous database getter.
 * Each root operation pins one database, including any owned command retries.
 * Node-postgres databases must use a Pool; bare Clients are rejected.
 * Joined reads and commands use only the supplied native transaction. Pass only
 * active, compatible transactions and await calls within their native callback.
 * The application owns database shutdown. Call checkSchema() at startup to verify
 * the schema version; construction performs no I/O and never installs migrations.
 * transaction(fn) owns a transaction and may run the complete callback up to three
 * times on deadlock/serialization aborts. Keep external side effects retry-safe.
 * Pass { transaction } to every participating booking call and await all work;
 * composition handles expire when the callback settles.
 */
export function drizzleAdapter<Tx extends DrizzleTransaction<Tx>>(
  database: DrizzleDatabase<Tx> | (() => DrizzleDatabase<Tx>),
  options: DrizzleAdapterOptions = {},
): BookingAdapter<Tx> {
  if (typeof database !== "function") requireRoot<Tx>(database);

  // Let PostgreSQL validate the schema synchronously without resolving the getter.
  // Its root executor is unreachable on joined calls.
  const unavailable = async (): Promise<never> => {
    throw invalidConfiguration("invalid_source");
  };
  const postgresOptions = {
    ...(options.schema === undefined ? {} : { schema: options.schema }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  };
  const joined = postgresAdapter({ query: unavailable, transaction: unavailable }, postgresOptions);

  function adaptTransaction(transaction: Tx): SqlExecutor {
    if (!isDatabase<Tx>(transaction, "transaction")) {
      throw invalidConfiguration("invalid_transaction");
    }

    const session = nativeSession(transaction);
    if (session.executor === "expired") throw invalidConfiguration("invalid_transaction");

    if (session.executor === undefined) {
      session.executor = serializeSession(
        createTransactionExecutor(transaction),
        () => session.executor !== "expired",
      );
    }

    return session.executor;
  }

  function resolveDatabase(): DrizzleDatabase<Tx> {
    return typeof database === "function" ? database() : database;
  }

  function resolveRoot(): BookingAdapter<SqlExecutor> {
    const root = requireRoot<Tx>(resolveDatabase());
    const pool = nodePostgresPool(root);
    if (pool !== undefined) return postgresAdapter(fromPg(pool), postgresOptions);

    const executor = createRootExecutor(root);

    return postgresAdapter(executor, postgresOptions);
  }

  return {
    id: "drizzle-pg",
    contractVersion: 1,
    capabilities: {
      joinTransaction: true,
      roundRobin: true,
      ...(joined.capabilities.historicalRoundRobin ? { historicalRoundRobin: true } : {}),
      bookingTransfers: true,
      multiResourceList: true,
      capacity: true,
      holds: true,
      approvals: true,
      bookingLimits: true,
      bookingLimitTimeZones: true,
      recurringBookings: true,
    } as BookingAdapter<Tx>["capabilities"],
    read: createReads(() => resolveRoot().read, joined.read, adaptTransaction),
    ...(joined.blocks && {
      blocks: {
        async read(input, options) {
          const tx = options?.transaction;
          if (tx === undefined) return resolveRoot().blocks!.read(input);
          return observeJoined(
            tx,
            joined.blocks!.read(input, { transaction: adaptTransaction(tx) }),
          );
        },
        async write(command, options) {
          const tx = options?.transaction;
          if (tx === undefined) return resolveRoot().blocks!.write(command);
          return observeJoined(
            tx,
            joined.blocks!.write(command, { transaction: adaptTransaction(tx) }),
          );
        },
      },
    }),
    async execute(command, executionOptions) {
      if (executionOptions?.transaction === undefined) return resolveRoot().execute(command);

      const native = executionOptions.transaction;
      const transaction = adaptTransaction(native);
      return observeJoined(native, joined.execute(command, { transaction }));
    },
    async transaction<T>(
      fn: (transaction: Tx) => Promise<T>,
      options?: { readonly deferRecurringEvents?: true },
    ): Promise<T> {
      const resolved = resolveDatabase();
      const composition = createComposition<Tx>();
      const root = requireRoot<Tx>(resolved);
      const pool = nodePostgresPool(root);
      const executor =
        pool === undefined
          ? createRootExecutor(root, composition)
          : createPoolExecutor(root, pool, composition);
      const owner = postgresAdapter(executor, postgresOptions);

      return owner.transaction!((tracked) => composition.runCallback(tracked, fn), options);
    },
    async checkSchema() {
      return resolveRoot().checkSchema();
    },
  };
}
