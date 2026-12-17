// `@makerkit/imports/testing`: an import store on in-process PGlite for consumer unit tests.
import { createTestDatabase } from "@makerkit/stack-kit/testing";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { migrations } from "./schema.ts";
import { postgresImportsStore } from "./store.ts";
import type { ImportsStore } from "./store.ts";

/** Options for {@link createTestImports}. */
export interface TestImportsOptions {
  /** Schema for the import tables; defaults to `"imports"`. */
  schema?: string;
  /** The actor tests pass to `forTenant`; defaults to `{ actorId: "test-actor" }`. */
  actor?: { actorId: string };
}

/** An in-memory database with the import tables, from {@link createTestImports}. */
export interface TestImports {
  /** Pass it to `createImports({ store })`. */
  readonly store: ImportsStore;
  /** The database's executor, for the host's own tables. */
  readonly executor: TransactionalSqlExecutor;
  /** Pass it to `forTenant(tenantId, actor)`. */
  readonly actor: { readonly actorId: string };
  /** Closes the database. */
  close(): Promise<void>;
}

/**
 * Creates an in-memory PGlite database, applies the real migrations and returns a store.
 * PGlite is one session: prove concurrency against real PostgreSQL. Needs the optional peer
 * `@electric-sql/pglite`.
 */
export async function createTestImports(options: TestImportsOptions = {}): Promise<TestImports> {
  const schema = options.schema === undefined ? {} : { schema: options.schema };
  const database = await createTestDatabase({ migrations, ...schema });
  return {
    store: postgresImportsStore(database.executor, schema),
    executor: database.executor,
    actor: { actorId: options.actor?.actorId ?? "test-actor" },
    close: () => database.close(),
  };
}
