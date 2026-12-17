import { FormsError, isWellFormedText } from "@makerkit/forms";
import type { FormsStore } from "@makerkit/forms";
import {
  checkSchema as checkMigrations,
  ident,
  sql,
  sqlSession,
  validateSchemaName,
} from "@makerkit/stack-kit/sql";
import type { SqlExecutor, SqlFragment, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { installationCheck } from "./installation-check.ts";
import type { InstallationCheckRow } from "./installation-check.ts";
import { assertTenantIdType, formsMigrations } from "./schema.ts";
import type { TenantIdType } from "./schema.ts";
import { sessionFor } from "./session.ts";
import type { Execute } from "./sql.ts";
import { storageError } from "./storage-error.ts";

export { isPostgresStorageError, PostgresStorageError } from "./storage-error.ts";
export type { PostgresStorageErrorCode } from "./storage-error.ts";
export { formsMigrations } from "./schema.ts";
export { migrateForms } from "./migrate.ts";
export type { MigrateFormsOptions } from "./migrate.ts";
export type { TenantIdType } from "./schema.ts";

/** Options shared by the Forms PostgreSQL stores. */
export interface PostgresFormsStoreOptions {
  /** The tenant column type chosen at installation. */
  readonly tenantIdType: TenantIdType;
  /** The schema the migrations were applied to. Defaults to `forms`. */
  readonly schema?: string;
}

/** A Forms store backed by PostgreSQL. */
export interface PostgresFormsStore<Tx> extends FormsStore<Tx> {
  /**
   * Fails fast when the installed schema is behind this release, was installed for another
   * tenant type, or lacks a critical table, column, index or trigger.
   *
   * @throws `FormsError` `SCHEMA_MISMATCH` with `details.reason`: `installation_missing`
   *   when the schema or its installation table or row is absent (an unmigrated database),
   *   `tenant_id_type`, or `release_baseline`. The kit's `SCHEMA_OUTDATED` when migrations
   *   are pending, and its `MIGRATION_CHECKSUM_MISMATCH` or `MIGRATION_HISTORY_INVALID` when
   *   the ledger differs from this release's migrations.
   */
  checkSchema(): Promise<void>;
}

/**
 * How a store reaches a database: opens root transactions and turns a host transaction
 * into a {@link SqlExecutor}. Adapter packages such as `@makerkit/forms-drizzle` implement it
 * so `inTransaction(tx)` accepts their native transaction type.
 */
export interface PostgresStoreAdapter<Tx> {
  transaction<R>(work: (tx: Tx) => Promise<R>): Promise<R>;
  executor(tx: Tx): SqlExecutor;
  /** Return the driver's bound savepoint method when it creates a nested handle. */
  savepoint?(tx: Tx): PostgresStoreAdapter<Tx>["transaction"] | undefined;
}

function normalizeTenant(type: TenantIdType, input: string): string {
  if (
    typeof input !== "string" ||
    input.length < 1 ||
    input.length > 200 ||
    !isWellFormedText(input)
  ) {
    throw new FormsError("INVALID_REQUEST", "Invalid tenant ID.");
  }

  if (type === "text") return input;
  if (type === "uuid" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input)) {
    return input.toLowerCase();
  }
  if (type === "bigint" && /^-?[0-9]{1,19}$/.test(input)) {
    const value = BigInt(input);
    if (value >= -(2n ** 63n) && value < 2n ** 63n) return value.toString();
  }

  throw new FormsError("INVALID_REQUEST", "Tenant ID does not match the configured storage type.");
}

function schemaMismatch(reason: string, message: string): FormsError {
  return new FormsError("SCHEMA_MISMATCH", message, [], { details: { reason } });
}

async function withSavepoint<R>(execute: Execute, work: () => Promise<R>): Promise<R> {
  // Adapters without a native savepoint callback continue on the original session.
  const name = ident(`forms_${crypto.randomUUID().replaceAll("-", "")}`);
  await execute(sql`SAVEPOINT ${name}`);

  let result: R;
  try {
    result = await work();
  } catch (error) {
    await execute(sql`ROLLBACK TO SAVEPOINT ${name}`);
    await execute(sql`RELEASE SAVEPOINT ${name}`);
    throw error;
  }

  await execute(sql`RELEASE SAVEPOINT ${name}`);
  return result;
}

async function runTransaction<Tx, R>(
  begin: (callback: (tx: Tx) => Promise<R>) => Promise<R>,
  work: (tx: Tx) => Promise<R>,
): Promise<R> {
  let callbackFailure: { error: unknown } | undefined;
  try {
    return await begin(async (tx) => {
      try {
        return await work(tx);
      } catch (error) {
        callbackFailure = { error };
        throw error;
      }
    });
  } catch (error) {
    // Preserve domain and application callback errors when the driver rethrows them.
    if (callbackFailure && Object.is(callbackFailure.error, error)) throw error;
    throw storageError("transaction", error);
  }
}

/**
 * Builds a Forms store over any adapter. Most applications use {@link postgresFormsStore}
 * or `drizzleFormsStore` from `@makerkit/forms-drizzle` instead.
 */
export function createPostgresStore<Tx>(
  adapter: PostgresStoreAdapter<Tx>,
  options: PostgresFormsStoreOptions,
): PostgresFormsStore<Tx> {
  const { tenantIdType } = options;
  assertTenantIdType(tenantIdType);
  const schemaName = validateSchemaName(options.schema, "forms");
  const schema: SqlFragment = ident(schemaName);

  function executeStatement(tx: Tx): Execute {
    const executor = adapter.executor(tx);
    return async (statement) => {
      try {
        return (await executor.query(statement.text, statement.values)).rows;
      } catch (error) {
        throw storageError("statement", error);
      }
    };
  }

  function transaction<R>(work: (tx: Tx) => Promise<R>): Promise<R> {
    return runTransaction((callback) => adapter.transaction(callback), work);
  }

  function bind(tx: Tx) {
    return sessionFor(tx, executeStatement(tx), schema);
  }

  async function installationTableExists(execute: Execute): Promise<boolean> {
    // to_regclass returns NULL, rather than failing, when the schema or table is absent.
    const [row] = (await execute(sql`
      SELECT pg_catalog.to_regclass(${`"${schemaName}".installation`}) IS NOT NULL AS present
    `)) as [{ present: boolean }] | [];
    return row?.present === true;
  }

  async function checkInstallation(execute: Execute): Promise<InstallationCheckRow> {
    if (!(await installationTableExists(execute))) {
      throw schemaMismatch(
        "installation_missing",
        `Forms is not installed in schema ${schemaName}. Run migrate() with formsMigrations() first.`,
      );
    }

    const [row] = (await execute(installationCheck(schema, `"${schemaName}".`))) as
      | InstallationCheckRow[]
      | [];
    if (!row) {
      throw schemaMismatch("installation_missing", "The Forms installation row is missing.");
    }
    if (row.tenant_id_type !== tenantIdType) {
      throw schemaMismatch(
        "tenant_id_type",
        `Forms tenant ID type mismatch. Expected ${tenantIdType}, found ${row.tenant_id_type}.`,
      );
    }
    return row;
  }

  return {
    tenantId: (value) => normalizeTenant(tenantIdType, value),
    bind,
    transactionKey: (tx) => adapter.executor(tx)[sqlSession],
    savepoint(tx, work) {
      // Binding rejects a root database before its transaction method can be
      // mistaken for a nested transaction.
      const execute = executeStatement(tx);
      const begin = adapter.savepoint?.(tx);
      if (!begin) return withSavepoint(execute, work);

      // postgres.js remembers failed queries in the scope that issued them.
      // Both Forms and the policy must use the driver's inner handle.
      return runTransaction(begin, (inner: Tx) => work(bind(inner)));
    },
    transaction: (work) => transaction((tx) => work(bind(tx))),
    readSnapshot: (work) =>
      transaction(async (tx) => {
        await executeStatement(tx)(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`);
        return work(bind(tx));
      }),
    async checkSchema() {
      await transaction(async (tx) => {
        // The tenant type comes first: another type's migrations have other checksums,
        // and the mismatch is the more useful message.
        const row = await checkInstallation(executeStatement(tx));
        await checkMigrations({
          executor: adapter.executor(tx),
          migrations: formsMigrations(tenantIdType),
          schema: schemaName,
        });
        if (!row.has_release_baseline) {
          throw schemaMismatch(
            "release_baseline",
            "Forms release baseline is missing. Use a fresh schema or run the preview upgrade.",
          );
        }
      });
    },
  };
}

/**
 * Refuses a root executor passed to `inTransaction(tx)`. It would run each statement in its
 * own autocommit transaction: a failed write would leave earlier statements committed, and
 * a read would mix snapshots. Root executors carry `transaction`; the executor a
 * `transaction` callback receives does not.
 */
function transactionExecutor(tx: SqlExecutor): SqlExecutor {
  if (typeof tx.transaction === "function") {
    throw new FormsError("INVALID_REQUEST", "Forms requires a transaction-bound executor.", [], {
      details: { path: "tx", reason: "not_a_transaction" },
    });
  }
  return tx;
}

/**
 * The Forms store over a {@link TransactionalSqlExecutor}, such as `fromPg(pool)` from
 * `@makerkit/stack-kit/sql/pg`. Join a host transaction with
 * `forms.forTenant(id).inTransaction(tx)`, passing the executor the host's
 * `executor.transaction` callback received.
 *
 * @example
 * ```ts
 * const store = postgresFormsStore(fromPg(pool), { tenantIdType: "uuid" });
 * ```
 */
export function postgresFormsStore(
  executor: TransactionalSqlExecutor,
  options: PostgresFormsStoreOptions,
): PostgresFormsStore<SqlExecutor> {
  return createPostgresStore<SqlExecutor>(
    {
      transaction: (work) => executor.transaction(work),
      executor: transactionExecutor,
      savepoint: (tx) => tx.savepoint?.bind(tx),
    },
    options,
  );
}
