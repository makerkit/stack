import { createForms } from "@makerkit/forms";
import type { AcceptancePolicy, FormsOptions, FormsService } from "@makerkit/forms";
import { formsMigrations, postgresFormsStore } from "@makerkit/forms-postgres";
import type { PostgresFormsStore, TenantIdType } from "@makerkit/forms-postgres";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { createTestDatabase } from "@makerkit/stack-kit/testing";

/** A test-only receipt secret. Never use it outside tests. */
const TEST_RECEIPT_SECRET = "forms-testing-receipt-secret-32-bytes!";

type TestStore = PostgresFormsStore<SqlExecutor>;

/** Options for {@link createTestForms}. Every Forms option except the store is accepted. */
export interface TestFormsOptions extends Partial<
  Omit<FormsOptions<SqlExecutor>, "store" | "policies">
> {
  /** Tenant column type; defaults to `text` so any string works as a tenant ID. */
  readonly tenantIdType?: TenantIdType;
  /** Schema for the migrations and queries; defaults to `forms`. */
  readonly schema?: string;
  /**
   * Acceptance policies, or a function that builds them from the store, for policies such
   * as `createSingleResponsePolicy({ store, ... })` that need it.
   */
  readonly policies?:
    | readonly AcceptancePolicy<SqlExecutor>[]
    | ((store: TestStore) => readonly AcceptancePolicy<SqlExecutor>[]);
}

/** An in-process Forms service and the database behind it. */
export interface TestForms {
  /** The service, wired to the real PostgreSQL store. */
  readonly forms: FormsService<SqlExecutor>;
  /** The store, for building policies or a second service. */
  readonly store: TestStore;
  /** The database executor, for assertions on stored rows or for host transactions. */
  readonly executor: TransactionalSqlExecutor;
  /** Frees the database. Call it in `afterEach` or `afterAll`. */
  close(): Promise<void>;
}

/**
 * Creates a Forms service on an in-memory PGlite database with the real migrations
 * applied, so unit tests need no Docker. PGlite is a single session: prove concurrency
 * and isolation against real PostgreSQL instead.
 *
 * @example
 * ```ts
 * const { forms, close } = await createTestForms();
 * const tenant = forms.forTenant("org_1");
 * await close();
 * ```
 */
export async function createTestForms(options: TestFormsOptions = {}): Promise<TestForms> {
  const { tenantIdType = "text", schema, policies, ...formsOptions } = options;
  const database = await createTestDatabase({
    migrations: formsMigrations(tenantIdType),
    ...(schema === undefined ? {} : { schema }),
  });

  try {
    const store = postgresFormsStore(database.executor, {
      tenantIdType,
      ...(schema === undefined ? {} : { schema }),
    });
    const resolvedPolicies = typeof policies === "function" ? policies(store) : policies;
    const forms = createForms<SqlExecutor>({
      receiptSecret: TEST_RECEIPT_SECRET,
      ...formsOptions,
      ...(resolvedPolicies === undefined ? {} : { policies: resolvedPolicies }),
      store,
    });
    return { forms, store, executor: database.executor, close: () => database.close() };
  } catch (error) {
    await database.close();
    throw error;
  }
}
