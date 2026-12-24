import { StackError, validateId } from "../index.ts";
import type { SqlExecutor, TransactionalSqlExecutor } from "./executor.ts";
import { invalidInput } from "./invalid-input.ts";
import { assertReadCommitted } from "./isolation.ts";
import { quoteSchema, validateSchemaName, validateSchemaNameAt } from "./schema-name.ts";

/** The token in migration SQL that is replaced with the quoted schema name. */
export const schemaPlaceholder = "__SCHEMA__";

// No doubled or trailing underscores, so no token can contain another token. The placeholder
// follows the same grammar, so the undeclared-token scan reads it whole.
const referencePattern = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;
const placeholderPattern = /^__[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*__$/;
// Text shaped like a token, such as `__CONVERSATIONS_SCHEMA__`.
const tokenPattern = /__[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*__/g;

/** One immutable schema change. */
export interface Migration {
  /** Position in the set: 1 for the first migration, then contiguous. */
  readonly version: number;
  /** Stable label stored in the ledger, such as `"0001_init"`. */
  readonly name: string;
  /**
   * SQL text, qualifying the library's objects as `__SCHEMA__.table`. It may hold several
   * statements and runs with `search_path` set to the target schema, then `pg_catalog`.
   * Never edit it once released: add a new migration instead.
   */
  readonly sql: string;
}

/** A library's ordered migrations, built with {@link defineMigrations}. */
export interface MigrationSet {
  /**
   * Ledger partition owned by the library, such as `"approvals"`. Lowercase letters, digits,
   * `_` and `-`, starting with a letter. Libraries that share a schema keep separate
   * histories through it.
   */
  readonly namespace: string;
  /** Schema used when the consumer passes none, such as `"approvals"`. */
  readonly defaultSchema: string;
  /** Migrations in version order, starting at 1. */
  readonly migrations: readonly Migration[];
  /**
   * Token replaced by the quoted schema name; defaults to {@link schemaPlaceholder}. Only
   * for libraries whose applied migrations already use another token (Booking's
   * `__BOOKING_SCHEMA__`): checksums cover the unrendered text, so changing the token
   * would invalidate their ledgers. Must match `^__[A-Z][A-Z0-9]*(_[A-Z0-9]+)*__$`.
   */
  readonly placeholder?: string;
  /**
   * Schemas of other libraries the SQL refers to, keyed by name. `CONVERSATIONS_SCHEMA`
   * makes `__CONVERSATIONS_SCHEMA__` a token for the quoted schema the consumer passes to
   * {@link migrate} or {@link renderSql}, or `default`. Tokens are rendered after hashing,
   * so checksums do not depend on where the other library is installed. Keys match
   * `^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$`. SQL text shaped like a token that the set does not
   * declare is refused by {@link defineMigrations}. The scan does not parse SQL, so it
   * covers comments, string literals and quoted identifiers too.
   */
  readonly references?: Readonly<Record<string, MigrationReference>>;
}

/** Another library's schema that a {@link MigrationSet} refers to. */
export interface MigrationReference {
  /** The schema used when the consumer passes none, such as `"conversations"`. */
  readonly default: string;
}

/** The identity of a migration as recorded in the ledger. */
export interface MigrationInfo {
  readonly namespace: string;
  readonly version: number;
  readonly name: string;
  /** Lowercase hex SHA-256 of the unrendered SQL, so it is the same for every schema. */
  readonly checksum: string;
}

/** Inputs shared by the migration functions. */
export interface MigrationTarget {
  /** The library's migrations. */
  migrations: MigrationSet;
  /** Target schema; defaults to the set's `defaultSchema`. See `validateSchemaName`. */
  schema?: string;
  /**
   * Schemas for the set's `references`, by key; each defaults to its reference's `default`.
   * They change only the rendered SQL, never checksums.
   */
  references?: Readonly<Record<string, string>>;
}

/** Applied and pending migrations, as reported by {@link plan}. */
export interface MigrationPlan {
  readonly schema: string;
  readonly namespace: string;
  /** Highest applied version, or 0 for a fresh install. */
  readonly version: number;
  readonly applied: readonly MigrationInfo[];
  readonly pending: readonly MigrationInfo[];
}

/** Options for {@link migrate}. */
export interface MigrateOptions extends MigrationTarget {
  /** A root executor; `migrate` opens its own transaction. */
  executor: TransactionalSqlExecutor;
  /**
   * Records versions up to and including this one as applied without running them, for
   * databases that already hold those objects from before the ledger existed. Also lets
   * `migrate` adopt a schema that holds objects but no ledger. Refused with
   * `BASELINE_SCHEMA_EMPTY` when the schema is missing or holds nothing but a ledger, which
   * catches a mistyped schema name.
   *
   * It does not check that the objects are this library's: any object counts, so a schema
   * that holds only another library's tables (a shared schema, or another library's schema
   * passed by mistake) is baselined, and `checkSchema` then accepts it. Confirm that the
   * baselined versions' objects exist in the target schema before passing it.
   */
  baseline?: number;
}

/** The outcome of {@link migrate}. */
export interface MigrateResult {
  readonly schema: string;
  readonly namespace: string;
  /** Highest applied version after the run. */
  readonly version: number;
  /** Migrations this run executed, in order. Empty when the schema was current. */
  readonly applied: readonly MigrationInfo[];
  /** Migrations this run recorded without executing because of `baseline`. */
  readonly baselined: readonly MigrationInfo[];
}

/** The outcome of a successful {@link checkSchema}. */
export interface SchemaCheck {
  readonly schema: string;
  readonly namespace: string;
  /** Highest applied version; may exceed the code's latest during a rolling deploy. */
  readonly version: number;
}

const namespacePattern = /^[a-z][a-z0-9_-]{0,62}$/;

/**
 * Validates and freezes a library's migration set. Call it once at module level and export
 * the result as `migrations` from the library's Postgres entry point.
 *
 * @throws `StackError` `INVALID_INPUT` for a malformed namespace, name, SQL, version
 *   sequence or reference key, or SQL holding a `__TOKEN__` that is neither the
 *   placeholder nor a declared reference (reason `undeclared_token`), and `INVALID_SCHEMA`
 *   for a malformed default schema.
 * @example
 * ```ts
 * export const migrations = defineMigrations({
 *   namespace: "approvals",
 *   defaultSchema: "approvals",
 *   migrations: [{ version: 1, name: "0001_init", sql: "CREATE TABLE __SCHEMA__.request (id text PRIMARY KEY);" }],
 * });
 * ```
 */
export function defineMigrations(input: MigrationSet): MigrationSet {
  if (typeof input !== "object" || input === null) throw invalidInput("migrations", "not_object");
  const { namespace, defaultSchema, migrations, placeholder = schemaPlaceholder } = input;
  if (typeof placeholder !== "string" || !placeholderPattern.test(placeholder)) {
    throw invalidInput("migrations.placeholder", "malformed");
  }
  if (typeof namespace !== "string" || !namespacePattern.test(namespace)) {
    throw invalidInput("migrations.namespace", "malformed");
  }
  validateSchemaName(defaultSchema, "");
  if (!Array.isArray(migrations) || migrations.length === 0) {
    throw invalidInput("migrations.migrations", "empty");
  }
  const references = defineReferences(input.references, placeholder);
  const tokens = new Set([
    placeholder,
    ...Object.keys(references ?? {}).map((key) => `__${key}__`),
  ]);

  const copies = migrations.map((migration: Migration, index): Migration => {
    const path = `migrations.migrations[${index}]`;
    if (typeof migration !== "object" || migration === null) throw invalidInput(path, "not_object");
    if (migration.version !== index + 1) throw invalidInput(`${path}.version`, "not_contiguous");
    if (validateId(migration.name) !== null) throw invalidInput(`${path}.name`, "malformed");
    if (typeof migration.sql !== "string" || migration.sql.trim() === "") {
      throw invalidInput(`${path}.sql`, "empty");
    }
    // An undeclared token would render literally and fail only when the migration runs,
    // usually in a consumer's deploy. A typo in a reference key fails here instead.
    const undeclared = migration.sql.match(tokenPattern)?.find((token) => !tokens.has(token));
    if (undeclared !== undefined) {
      throw new StackError(
        "INVALID_INPUT",
        `Invalid ${path}.sql: ${undeclared} is neither the placeholder nor a declared reference.`,
        { details: { path: `${path}.sql`, reason: "undeclared_token", token: undeclared } },
      );
    }
    return Object.freeze({ version: migration.version, name: migration.name, sql: migration.sql });
  });

  return Object.freeze({
    namespace,
    defaultSchema,
    migrations: Object.freeze(copies),
    placeholder,
    ...(references === undefined ? {} : { references }),
  });
}

function defineReferences(
  input: unknown,
  placeholder: string,
): Readonly<Record<string, MigrationReference>> | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw invalidInput("migrations.references", "not_object");
  }
  const copies: Record<string, MigrationReference> = {};
  for (const [key, reference] of Object.entries(input)) {
    const path = `migrations.references.${key}`;
    if (!referencePattern.test(key) || `__${key}__` === placeholder) {
      throw invalidInput(path, "malformed");
    }
    if (typeof reference !== "object" || reference === null) throw invalidInput(path, "not_object");
    const fallback = validateSchemaNameAt(
      (reference as { default?: unknown }).default,
      "",
      `${path}.default`,
    );
    copies[key] = Object.freeze({ default: fallback });
  }
  return Object.freeze(copies);
}

interface ManifestEntry extends MigrationInfo {
  readonly sql: string;
}

interface Manifest {
  readonly namespace: string;
  readonly schema: string;
  /** Each token, such as `__SCHEMA__`, and the quoted schema it renders to. */
  readonly tokens: ReadonlyMap<string, string>;
  readonly entries: readonly ManifestEntry[];
}

async function sha256Hex(text: string): Promise<string> {
  // Web Crypto keeps this entry point free of Node-only APIs (Workers, browsers, Deno).
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function prepare(target: MigrationTarget): Promise<Manifest> {
  if (typeof target !== "object" || target === null) throw invalidInput("options", "not_object");
  const set = defineMigrations(target.migrations);
  const schema = validateSchemaName(target.schema, set.defaultSchema);
  const tokens = new Map([[set.placeholder ?? schemaPlaceholder, quoteSchema(schema)]]);
  const known = set.references ?? {};
  const chosen: unknown = target.references ?? {};
  if (typeof chosen !== "object" || chosen === null) throw invalidInput("references", "not_object");
  for (const key of Object.keys(chosen)) {
    if (!Object.hasOwn(known, key)) throw invalidInput(`references.${key}`, "unknown");
  }
  for (const [key, reference] of Object.entries(known)) {
    const value = (chosen as Record<string, unknown>)[key];
    const referenced = validateSchemaNameAt(value, reference.default, `references.${key}`);
    tokens.set(`__${key}__`, quoteSchema(referenced));
  }
  const entries = await Promise.all(
    set.migrations.map(async (migration) => ({
      namespace: set.namespace,
      version: migration.version,
      name: migration.name,
      checksum: await sha256Hex(migration.sql),
      sql: migration.sql,
    })),
  );
  return { namespace: set.namespace, schema, tokens, entries };
}

function info({ namespace, version, name, checksum }: MigrationInfo): MigrationInfo {
  return { namespace, version, name, checksum };
}

function render(sql: string, { tokens }: Manifest): string {
  // One pass, so a rendered schema name is never scanned for tokens again. Tokens match
  // `^__[A-Z][A-Z0-9_]*__$`, so they need no escaping.
  const pattern = new RegExp([...tokens.keys()].join("|"), "g");
  return sql.replace(pattern, (token) => tokens.get(token) ?? token);
}

function historyError(
  code: "MIGRATION_CHECKSUM_MISMATCH" | "MIGRATION_HISTORY_INVALID",
  reason: string,
  namespace: string,
  version: number,
): StackError {
  const message =
    code === "MIGRATION_CHECKSUM_MISMATCH"
      ? `Applied migration ${namespace}/${version} differs from the code. Applied migrations are immutable: add a new migration instead.`
      : `The migration history of ${namespace} is invalid at version ${version}.`;
  return new StackError(code, message, { details: { namespace, version, reason } });
}

function unmanaged(schema: string, reason: string): StackError {
  return new StackError(
    "SCHEMA_UNMANAGED",
    `Schema ${schema} holds objects without a compatible migration ledger; choose another schema or baseline it.`,
    { details: { schema, reason } },
  );
}

interface LedgerRow {
  readonly version: unknown;
  readonly name: unknown;
  readonly checksum: unknown;
}

interface Ledger {
  readonly schemaExists: boolean;
  readonly ledgerExists: boolean;
  /** The schema holds objects other than the ledger. */
  readonly populated: boolean;
  /** Objects exist in the schema but no ledger records them. */
  readonly unmanaged: boolean;
  /** This namespace's rows, ordered by version. */
  readonly rows: readonly LedgerRow[];
}

// The ledger columns Booking's ledger also has; readLedger and renderSql count how many exist.
const ledgerColumnCount = 4;

/**
 * SQL that is true when the schema with OID `schemaOid` holds an object other than the
 * ledger. Objects in a schema depend on it in `pg_depend`. Default privileges
 * (`ALTER DEFAULT PRIVILEGES IN SCHEMA`) and publications (`FOR TABLES IN SCHEMA`) also
 * depend on it without placing anything in it, so a pre-provisioned empty schema with
 * grants still counts as empty. The catalogs are matched by name because
 * `pg_publication_namespace` only exists from PostgreSQL 15.
 *
 * Only a table named `schema_migrations` can be the ledger, the same test as
 * `ledger_exists`. A view, sequence or other relation of that name belongs to another
 * tool: it makes the schema populated, so it is never treated as empty and written through.
 */
function holdsObjects(schemaOid: string): string {
  return `EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
    WHERE d.refclassid = 'pg_catalog.pg_namespace'::pg_catalog.regclass
      AND d.refobjid = ${schemaOid}
      AND d.classid NOT IN (SELECT k.oid FROM pg_catalog.pg_class k
        WHERE k.relnamespace = 'pg_catalog'::pg_catalog.regnamespace
          AND k.relname IN ('pg_default_acl', 'pg_publication_namespace'))
      AND NOT (d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass
        AND d.objid IN (SELECT l.oid FROM pg_catalog.pg_class l
          WHERE l.relnamespace = ${schemaOid} AND l.relname = 'schema_migrations'
            AND l.relkind IN ('r', 'p'))))`;
}

/** Inspects catalogs and this namespace's ledger rows without writing. */
async function readLedger(executor: SqlExecutor, manifest: Manifest): Promise<Ledger> {
  const { schema, namespace } = manifest;
  const { rows } = await executor.query<{
    schema_exists: boolean;
    ledger_exists: boolean;
    foreign_ledger: boolean;
    ledger_columns: number;
    populated: boolean;
  }>(
    `SELECT n.oid IS NOT NULL AS schema_exists,
       EXISTS (SELECT 1 FROM pg_catalog.pg_class c
         WHERE c.relnamespace = n.oid AND c.relname = 'schema_migrations'
           AND c.relkind IN ('r', 'p')) AS ledger_exists,
       EXISTS (SELECT 1 FROM pg_catalog.pg_class c
         WHERE c.relnamespace = n.oid AND c.relname = 'schema_migrations'
           AND c.relkind NOT IN ('r', 'p')) AS foreign_ledger,
       (SELECT count(*) FROM pg_catalog.pg_attribute a
         JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
         WHERE c.relnamespace = n.oid AND c.relname = 'schema_migrations'
           AND a.attnum > 0 AND NOT a.attisdropped
           AND a.attname IN ('namespace', 'version', 'name', 'checksum'))::int4 AS ledger_columns,
       ${holdsObjects("n.oid")} AS populated
     FROM (SELECT 1) seed
     LEFT JOIN pg_catalog.pg_namespace n ON n.nspname = $1`,
    [schema],
  );
  const state = rows[0];
  const schemaExists = state?.schema_exists === true;
  const ledgerExists = state?.ledger_exists === true;
  const populated = state?.populated === true;

  // A view, sequence or other non-table relation named schema_migrations belongs to another
  // tool. `CREATE TABLE IF NOT EXISTS` would skip it and the ledger inserts would go through
  // it (an updatable view writes into the tool's own table), even when baselining.
  if (state?.foreign_ledger === true) throw unmanaged(schema, "foreign_ledger");
  if (!ledgerExists) {
    return { schemaExists, ledgerExists, populated, unmanaged: populated, rows: [] };
  }
  // A schema_migrations table from another tool must never be written to or adopted.
  if (state?.ledger_columns !== ledgerColumnCount) throw unmanaged(schema, "foreign_ledger");

  const ledger = await executor.query<LedgerRow>(
    `SELECT version, name, checksum FROM ${quoteSchema(schema)}.schema_migrations
     WHERE namespace = $1 ORDER BY version`,
    [namespace],
  );
  return { schemaExists, ledgerExists, populated, unmanaged: false, rows: ledger.rows };
}

/**
 * Validates stored history against the code before any DDL. Returns the applied count.
 * With `allowNewer`, rows past the code's latest version are accepted if well-formed, so
 * older code can start against a schema that a newer deploy already migrated.
 */
function validateHistory(
  rows: readonly LedgerRow[],
  manifest: Manifest,
  allowNewer: boolean,
): number {
  const { namespace, entries } = manifest;
  for (const [index, row] of rows.entries()) {
    const version = index + 1;
    if (row.version !== version) {
      throw historyError("MIGRATION_HISTORY_INVALID", "version_gap", namespace, version);
    }
    const known = entries[index];
    if (!known) {
      const wellFormed =
        typeof row.name === "string" &&
        typeof row.checksum === "string" &&
        /^[0-9a-f]{64}$/.test(row.checksum);
      if (allowNewer && wellFormed) continue;
      throw historyError("MIGRATION_HISTORY_INVALID", "unknown_version", namespace, version);
    }
    if (row.name !== known.name) {
      throw historyError("MIGRATION_HISTORY_INVALID", "name_mismatch", namespace, version);
    }
    if (row.checksum !== known.checksum) {
      throw historyError("MIGRATION_CHECKSUM_MISMATCH", "checksum_mismatch", namespace, version);
    }
  }
  return rows.length;
}

/**
 * Reports applied and pending migrations without writing or locking. The answer is
 * advisory: {@link migrate} re-validates under its lock.
 *
 * @throws `MIGRATION_CHECKSUM_MISMATCH`, `MIGRATION_HISTORY_INVALID` or `SCHEMA_UNMANAGED`
 *   when {@link migrate} would refuse.
 */
export async function plan(
  options: MigrationTarget & { executor: SqlExecutor },
): Promise<MigrationPlan> {
  const manifest = await prepare(options);
  const ledger = await readLedger(options.executor, manifest);
  if (ledger.unmanaged) throw unmanaged(manifest.schema, "objects_without_ledger");
  const version = validateHistory(ledger.rows, manifest, false);
  return {
    schema: manifest.schema,
    namespace: manifest.namespace,
    version,
    applied: manifest.entries.slice(0, version).map(info),
    pending: manifest.entries.slice(version).map(info),
  };
}

const pinSearchPath = "SET LOCAL search_path = pg_catalog, pg_temp";
const lockSql = "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))";

/**
 * One database-wide advisory lock serializes every stack-kit migration run. Per-library or
 * per-schema keys would let two libraries race on shared objects such as extensions
 * (`CREATE EXTENSION IF NOT EXISTS` is not concurrency-safe), and migrations are rare.
 */
const lockKey = "@makerkit/stack-kit/migrations";

// Created after a run's migrations so that a migration which creates a compatible ledger
// itself (Booking's 0001) still applies.
function ledgerDdl(schema: string): string {
  return `CREATE TABLE IF NOT EXISTS ${quoteSchema(schema)}.schema_migrations (
  namespace text NOT NULL,
  version int4 NOT NULL CHECK (version > 0),
  name text NOT NULL,
  checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
  applied_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds', now())
    CHECK (date_trunc('milliseconds', applied_at) = applied_at),
  PRIMARY KEY (namespace, version)
)`;
}

const insertLedgerRow = (schema: string) =>
  `INSERT INTO ${quoteSchema(schema)}.schema_migrations (namespace, version, name, checksum)
   VALUES ($1, $2, $3, $4)`;

async function runMigration(
  tx: SqlExecutor,
  entry: ManifestEntry,
  manifest: Manifest,
): Promise<void> {
  const { schema } = manifest;
  await tx.query(`SET LOCAL search_path = ${quoteSchema(schema)}, pg_catalog, pg_temp`, []);
  try {
    await tx.query(render(entry.sql, manifest), []);
  } catch (error) {
    throw new StackError(
      "MIGRATION_FAILED",
      `Migration ${entry.namespace}/${entry.version} (${entry.name}) failed.`,
      { details: { namespace: entry.namespace, version: entry.version }, cause: error },
    );
  }
  await tx.query(pinSearchPath, []);
}

function assertBaseline(baseline: unknown, latest: number): void {
  if (baseline === undefined) return;
  if (typeof baseline !== "number" || !Number.isSafeInteger(baseline) || baseline < 1) {
    throw invalidInput("baseline", "not_positive_integer");
  }
  if (baseline > latest) throw invalidInput("baseline", "unknown_version");
}

function baselineEmpty(manifest: Manifest, baseline: number): StackError {
  const { schema, namespace } = manifest;
  return new StackError(
    "BASELINE_SCHEMA_EMPTY",
    `Schema ${schema} holds no objects, so there is nothing to baseline: check the schema name, or migrate without baseline to install.`,
    { details: { schema, namespace, baseline } },
  );
}

/**
 * Brings a schema up to date in one transaction:
 *
 * 1. Requires READ COMMITTED and takes one database-wide transaction-scoped advisory lock,
 *    so every stack-kit migration run, of any library into any schema, runs one after
 *    another.
 * 2. Re-reads and validates the namespace's history under the lock.
 * 3. Creates the schema if needed, runs each pending migration, creates the
 *    `schema_migrations` ledger if needed and records the new rows.
 *
 * Any failure rolls the whole run back. Rerunning is a no-op once current.
 *
 * @throws `UNSUPPORTED_ISOLATION`, `SCHEMA_UNMANAGED`, `BASELINE_SCHEMA_EMPTY`,
 *   `MIGRATION_CHECKSUM_MISMATCH`, `MIGRATION_HISTORY_INVALID`, `MIGRATION_FAILED` (with
 *   the driver error as `cause`), and `INVALID_SCHEMA` or `INVALID_INPUT` for bad options.
 */
export async function migrate(options: MigrateOptions): Promise<MigrateResult> {
  const manifest = await prepare(options);
  const { executor, baseline } = options;
  if (typeof executor?.transaction !== "function") {
    throw invalidInput("executor", "transaction_required");
  }
  assertBaseline(baseline, manifest.entries.length);
  const { schema, namespace } = manifest;

  return executor.transaction(async (tx) => {
    await tx.query(pinSearchPath, []);
    await assertReadCommitted(tx);
    await tx.query(lockSql, [lockKey]);

    const ledger = await readLedger(tx, manifest);
    if (ledger.unmanaged && baseline === undefined) {
      throw unmanaged(schema, "objects_without_ledger");
    }
    const installed = validateHistory(ledger.rows, manifest, false);
    const pending = manifest.entries.slice(installed);
    const applied: MigrationInfo[] = [];
    const baselined: MigrationInfo[] = [];
    if (pending.length === 0) {
      return { schema, namespace, version: installed, applied, baselined };
    }
    // Recording versions as applied is only sound if their objects exist. A missing or
    // empty schema usually means a mistyped name, and baselining it would leave a ledger
    // that checkSchema accepts over tables that were never created.
    const first = pending[0]?.version ?? 0;
    if (baseline !== undefined && first <= baseline && !ledger.populated) {
      throw baselineEmpty(manifest, baseline);
    }

    if (!ledger.schemaExists) await tx.query(`CREATE SCHEMA ${quoteSchema(schema)}`, []);
    for (const entry of pending) {
      if (baseline !== undefined && entry.version <= baseline) {
        baselined.push(info(entry));
      } else {
        await runMigration(tx, entry, manifest);
        applied.push(info(entry));
      }
    }
    if (!ledger.ledgerExists) await tx.query(ledgerDdl(schema), []);
    for (const entry of pending) {
      await tx.query(insertLedgerRow(schema), [
        entry.namespace,
        entry.version,
        entry.name,
        entry.checksum,
      ]);
    }
    return { schema, namespace, version: manifest.entries.length, applied, baselined };
  });
}

function outdated(
  manifest: Manifest,
  reason: string,
  actualVersion: number,
): StackError<"SCHEMA_OUTDATED"> {
  const { schema, namespace, entries } = manifest;
  return new StackError(
    "SCHEMA_OUTDATED",
    `Schema ${schema} needs migrations for ${namespace}: run migrate() before starting the service.`,
    {
      details: {
        reason,
        schema,
        namespace,
        requiredVersion: entries.length,
        actualVersion,
      },
    },
  );
}

/**
 * Fails fast at startup when the schema lacks migrations this code requires. Reads only;
 * takes no locks. Accepts newer, well-formed history so older code keeps running during a
 * rolling deploy.
 *
 * @throws `SCHEMA_OUTDATED` (details `{ reason, schema, namespace, requiredVersion,
 *   actualVersion }`), `MIGRATION_CHECKSUM_MISMATCH`, `MIGRATION_HISTORY_INVALID`, or
 *   `SCHEMA_UNMANAGED` when `schema_migrations` belongs to another tool.
 */
export async function checkSchema(
  options: MigrationTarget & { executor: SqlExecutor },
): Promise<SchemaCheck> {
  const manifest = await prepare(options);
  const ledger = await readLedger(options.executor, manifest);
  if (!ledger.schemaExists) throw outdated(manifest, "schema_missing", 0);
  if (!ledger.ledgerExists) throw outdated(manifest, "ledger_missing", 0);
  const version = validateHistory(ledger.rows, manifest, true);
  if (version < manifest.entries.length) throw outdated(manifest, "migrations_pending", version);
  return { schema: manifest.schema, namespace: manifest.namespace, version };
}

// Dollar quoting preserves the SQL byte for byte, including nested DO bodies and quotes.
function literal(value: string): string {
  let tag = "$stack_kit$";
  while (value.includes(tag)) tag = `${tag.slice(0, -1)}_$`;
  return `${tag}${value}${tag}`;
}

function raise(code: string, subject: string): string {
  return `RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = ${literal(`${code}: ${subject}`)}, DETAIL = '${code}';`;
}

// A transaction-local setting: it outlives a statement only inside a transaction block.
const transactionMarker = "stack_kit.migration_transaction";

/**
 * Renders the migrations as one plain SQL script for external migration tools. It behaves
 * like {@link migrate}: it takes the same advisory lock, validates the history before any
 * DDL, applies only pending migrations and records them, so rerunning it is a no-op.
 * Failures raise SQLSTATE P0001 with the error code as DETAIL. It restores the caller's
 * `search_path` at the end.
 *
 * Run the whole script inside one transaction at READ COMMITTED, such as with `psql -1`
 * or in a tool's own transaction; it contains no transaction control, so it never ends
 * the caller's transaction early. Run statement by statement in autocommit (`psql`
 * without `-1`), it raises `UNSUPPORTED_ISOLATION` before any DDL.
 */
export async function renderSql(
  options: MigrationTarget & {
    /** Marker on its own line between top-level statements, e.g. Drizzle's `--> statement-breakpoint`. */
    readonly statementSeparator?: string;
  },
): Promise<string> {
  const statementSeparator = options?.statementSeparator;
  if (
    statementSeparator !== undefined &&
    (typeof statementSeparator !== "string" ||
      !statementSeparator.trim() ||
      statementSeparator.includes("\0"))
  ) {
    throw invalidInput("statementSeparator", "invalid_separator");
  }
  const manifest = await prepare(options);
  const { schema, namespace, entries } = manifest;
  const quoted = quoteSchema(schema);
  const ledger = `${quoted}.schema_migrations`;
  const latest = entries.length;

  const checks = entries
    .map(
      (entry) => `      WHEN ${entry.version} THEN
        IF entry.name IS DISTINCT FROM ${literal(entry.name)} THEN
          ${raise("MIGRATION_HISTORY_INVALID", `${namespace}/${entry.version}`)}
        END IF;
        IF entry.checksum IS DISTINCT FROM '${entry.checksum}' THEN
          ${raise("MIGRATION_CHECKSUM_MISMATCH", `${namespace}/${entry.version}`)}
        END IF;`,
    )
    .join("\n");

  const steps = entries
    .map(
      (entry) => `  IF installed < ${entry.version} THEN
    PERFORM pg_catalog.set_config('search_path', ${literal(`${quoted}, pg_catalog, pg_temp`)}, true);
    EXECUTE ${literal(render(entry.sql, manifest))};
    PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
    EXECUTE ${literal(ledgerDdl(schema))};
    INSERT INTO ${ledger} (namespace, version, name, checksum)
      VALUES (${literal(namespace)}, ${entry.version}, ${literal(entry.name)}, '${entry.checksum}');
  END IF;`,
    )
    .join("\n");

  const body = `DECLARE
  schema_oid oid;
  ledger_exists boolean;
  ledger_columns int4;
  installed int4 := 0;
  entry record;
BEGIN
  -- Set by the script's first statement. It survives to here only if every statement in
  -- between, the advisory lock included, ran in this same transaction.
  IF pg_catalog.current_setting(${literal(transactionMarker)}, true) IS DISTINCT FROM 'on' THEN
    ${raise("UNSUPPORTED_ISOLATION", "run the whole script inside one transaction")}
  END IF;
  SELECT n.oid INTO schema_oid FROM pg_catalog.pg_namespace n WHERE n.nspname = ${literal(schema)};
  SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_class c
    WHERE c.relnamespace = schema_oid AND c.relname = 'schema_migrations' AND c.relkind IN ('r', 'p'))
    INTO ledger_exists;
  SELECT count(*) INTO ledger_columns FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    WHERE c.relnamespace = schema_oid AND c.relname = 'schema_migrations'
      AND a.attnum > 0 AND NOT a.attisdropped
      AND a.attname IN ('namespace', 'version', 'name', 'checksum');
  IF ledger_exists AND ledger_columns <> ${ledgerColumnCount} THEN
    ${raise("SCHEMA_UNMANAGED", schema)}
  END IF;
  -- Only a table can be the ledger: another relation of that name belongs to another tool.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c
    WHERE c.relnamespace = schema_oid AND c.relname = 'schema_migrations' AND c.relkind NOT IN ('r', 'p')) THEN
    ${raise("SCHEMA_UNMANAGED", schema)}
  END IF;
  IF NOT ledger_exists AND ${holdsObjects("schema_oid")} THEN
    ${raise("SCHEMA_UNMANAGED", schema)}
  END IF;
  IF ledger_exists THEN
    FOR entry IN EXECUTE ${literal(`SELECT version, name, checksum FROM ${ledger} WHERE namespace = $1 ORDER BY version`)}
      USING ${literal(namespace)} LOOP
      IF entry.version IS DISTINCT FROM installed + 1 THEN
        ${raise("MIGRATION_HISTORY_INVALID", `${namespace} has a version gap`)}
      END IF;
      CASE entry.version
${checks}
      ELSE
        ${raise("MIGRATION_HISTORY_INVALID", `${namespace}/unknown`)}
      END CASE;
      installed := installed + 1;
    END LOOP;
  END IF;
  IF installed < ${latest} AND schema_oid IS NULL THEN
    EXECUTE ${literal(`CREATE SCHEMA ${quoted}`)};
  END IF;
${steps}
END`;

  const header = [
    `-- @makerkit/stack-kit migrations for ${namespace} in schema ${quoted}.`,
    "-- Run this whole script inside one transaction at READ COMMITTED, such as with psql -1.",
    "-- Outside a transaction it raises UNSUPPORTED_ISOLATION before any DDL.",
  ].join("\n");
  const statements = [
    `SELECT pg_catalog.set_config('stack_kit.saved_search_path', pg_catalog.current_setting('search_path'), true), pg_catalog.set_config(${literal(transactionMarker)}, 'on', true);`,
    `${pinSearchPath};`,
    `DO $isolation$
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    ${raise("UNSUPPORTED_ISOLATION", "migrations require READ COMMITTED")}
  END IF;
END
$isolation$;`,
    `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${literal(lockKey)}, 0));`,
    `DO ${literal(body)};`,
    "SELECT pg_catalog.set_config('search_path', pg_catalog.current_setting('stack_kit.saved_search_path'), true);",
  ];
  if (
    statementSeparator !== undefined &&
    [header, ...statements].some((statement) => statement.includes(statementSeparator.trim()))
  ) {
    throw invalidInput("statementSeparator", "separator_collision");
  }
  const separator = statementSeparator === undefined ? "\n" : `\n${statementSeparator}\n`;
  return `${header}\n${statements.join(separator)}\n`;
}
