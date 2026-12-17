import { FormsError } from "@makerkit/forms";
import { isStackError, StackError } from "@makerkit/stack-kit";
import { ident, migrate, validateSchemaName } from "@makerkit/stack-kit/sql";
import type { MigrateResult, SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { installationCheck } from "./installation-check.ts";
import type { InstallationCheckRow } from "./installation-check.ts";
import { assertTenantIdType, formsMigrations, previewToV1Sql } from "./schema.ts";
import type { TenantIdType } from "./schema.ts";

/** Options for {@link migrateForms}. */
export interface MigrateFormsOptions {
  /** A root executor; the kit's `migrate` opens its own transaction. */
  readonly executor: TransactionalSqlExecutor;
  /** The tenant column type. It is fixed for the lifetime of an installation. */
  readonly tenantIdType: TenantIdType;
  /** The schema to install into. Defaults to `forms`. */
  readonly schema?: string;
  /**
   * Use `1` only to upgrade an untracked preview installation. Forms adds the
   * missing v1 objects and records the baseline in one transaction.
   */
  readonly baseline?: number;
}

/**
 * The tenant type recorded by an existing installation, or `null` when the schema holds
 * none. Two statements, because naming a missing table fails the whole statement.
 */
async function installedTenantIdType(
  executor: TransactionalSqlExecutor,
  schema: string,
): Promise<string | null> {
  const table = `"${schema}".installation`;
  const { rows } = await executor.query(
    "SELECT pg_catalog.to_regclass($1) IS NOT NULL AS present",
    [table],
  );
  if ((rows[0] as { present?: boolean } | undefined)?.present !== true) return null;

  const installed = await executor.query(`SELECT tenant_id_type FROM ${table} WHERE singleton`, []);
  const row = installed.rows[0] as { tenant_id_type?: unknown } | undefined;
  return typeof row?.tenant_id_type === "string" ? row.tenant_id_type : null;
}

function tenantTypeChanged(
  installed: string,
  requested: TenantIdType,
  cause?: unknown,
): FormsError {
  return new FormsError(
    "SCHEMA_MISMATCH",
    `Forms was installed with tenant ID type ${installed} and cannot change to ${requested}. ` +
      `Pass tenantIdType "${installed}", or install into a new schema.`,
    [],
    {
      details: { reason: "tenant_id_type", installed, requested },
      ...(cause === undefined ? {} : { cause }),
    },
  );
}

/** The kit skips the installation SQL for a baseline. Keep its lock and ledger
 * write in the same transaction as the remaining preview DDL and shape check. */
async function upgradePreview(
  executor: TransactionalSqlExecutor,
  schema: string,
  tenantIdType: TenantIdType,
): Promise<MigrateResult> {
  return executor.transaction(async (tx) => {
    const result = await migrate({
      executor: { query: tx.query.bind(tx), transaction: (work) => work(tx) },
      migrations: formsMigrations(tenantIdType),
      schema,
      baseline: 1,
    });
    if (!result.baselined.length) return result;

    const quoted = ident(schema);
    const check = installationCheck(quoted, quoted.text + ".");
    const readShape = async () =>
      (await tx.query<InstallationCheckRow>(check.text, check.values)).rows[0];
    const before = await readShape();
    if (!before || before.tenant_id_type !== tenantIdType) throw invalidPreview();
    await tx.query(
      `ALTER TABLE ${quoted.text}.installation DROP COLUMN IF EXISTS schema_version`,
      [],
    );
    if (!before.has_release_baseline) {
      await installPreviewObjects(tx, quoted.text, tenantIdType);
      if (!(await readShape())?.has_release_baseline) throw invalidPreview();
    }
    return result;
  });
}

function invalidPreview() {
  return new FormsError(
    "SCHEMA_MISMATCH",
    "Expected an untracked Forms preview installation.",
    [],
    { details: { reason: "release_baseline" } },
  );
}

async function installPreviewObjects(
  tx: SqlExecutor,
  quotedSchema: string,
  tenantIdType: TenantIdType,
) {
  try {
    await tx.query(previewToV1Sql(tenantIdType).replaceAll("__SCHEMA__", quotedSchema), []);
  } catch (error) {
    throw new StackError(
      "MIGRATION_FAILED",
      "The Forms preview installation could not be upgraded.",
      {
        details: { namespace: "forms", version: 1 },
        cause: error,
      },
    );
  }
}

/**
 * Applies the Forms migrations for `tenantIdType` with the kit's `migrate`, after checking
 * that an existing installation uses the same tenant type.
 *
 * Each tenant type has its own migration SQL, so the kit alone reports a type change as a
 * checksum mismatch that suggests adding a migration. A baseline would even record another
 * type's version over the existing tables. This refuses both with `SCHEMA_MISMATCH`.
 *
 * @throws `FormsError` `SCHEMA_MISMATCH` with `details.reason: "tenant_id_type"`, and
 *   every error of the kit's `migrate`.
 */
export async function migrateForms(options: MigrateFormsOptions): Promise<MigrateResult> {
  const { executor, tenantIdType, baseline } = options;
  assertTenantIdType(tenantIdType);
  const schema = validateSchemaName(options.schema, "forms");

  const before = await installedTenantIdType(executor, schema);
  if (before !== null && before !== tenantIdType) throw tenantTypeChanged(before, tenantIdType);

  try {
    if (baseline === 1) {
      if (before === null) throw invalidPreview();
      return await upgradePreview(executor, schema, tenantIdType);
    }

    return await migrate({
      executor,
      migrations: formsMigrations(tenantIdType),
      schema,
      ...(baseline === undefined ? {} : { baseline }),
    });
  } catch (error) {
    // Another process may have installed a different type after the check above; the
    // kit then reports a checksum mismatch, which this names correctly.
    if (!isStackError(error, "MIGRATION_CHECKSUM_MISMATCH")) throw error;

    const after = await installedTenantIdType(executor, schema);
    if (after !== null && after !== tenantIdType)
      throw tenantTypeChanged(after, tenantIdType, error);
    throw error;
  }
}
