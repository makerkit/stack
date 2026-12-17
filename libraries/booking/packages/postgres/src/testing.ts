import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist";
import { createBooking } from "@makerkit/booking";
import type {
  BookingConfig,
  BookingMetadataInput,
  BookingMetadataOutput,
  BookingService,
  JsonObject,
  MetadataSchemas,
} from "@makerkit/booking";
import type { BookingAdapter } from "@makerkit/booking/adapter";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { createTestDatabase } from "@makerkit/stack-kit/testing";
import { migrations } from "./migrations.ts";
import { validateSchemaName } from "./internal/schema-name.ts";
import { postgresAdapter } from "./postgres-adapter.ts";

/** Options for {@link createTestBooking}: the service configuration without an adapter. */
export interface TestBookingOptions<S extends MetadataSchemas = Record<never, never>> extends Omit<
  BookingConfig<SqlExecutor, S>,
  "adapter"
> {
  /**
   * PostgreSQL schema for the installation. Defaults to `booking`. An invalid name throws
   * `VALIDATION_FAILED` with reason `invalid_schema`. Booking needs a schema of its own: its
   * first migration creates the `schema_migrations` ledger itself.
   */
  schema?: string;
}

/** A booking service on an in-process database with Booking's real migrations applied. */
export interface TestBooking<
  MIn extends JsonObject = JsonObject,
  MOut extends JsonObject = JsonObject,
> extends BookingService<SqlExecutor, MIn, MOut> {
  /** The PostgreSQL adapter, for adapter-level assertions. */
  readonly adapter: BookingAdapter<SqlExecutor>;
  /** Executor over the database, for seeding or inspecting rows directly. */
  readonly executor: TransactionalSqlExecutor;
  /** Closes the database and frees its memory. */
  close(): Promise<void>;
}

/**
 * Creates a booking service backed by PGlite with `btree_gist` loaded and the same SQL as
 * production, so application tests need no Docker. PGlite is one session: prove
 * concurrency against real PostgreSQL.
 *
 * @example
 * ```ts
 * const booking = await createTestBooking();
 * try {
 *   const client = booking.forTenant("tenant");
 * } finally {
 *   await booking.close();
 * }
 * ```
 */
export async function createTestBooking<S extends MetadataSchemas = Record<never, never>>(
  options: TestBookingOptions<S> = {},
): Promise<TestBooking<BookingMetadataInput<S>, BookingMetadataOutput<S>>> {
  const { schema, ...config } = options;
  // Report a bad name as Booking's VALIDATION_FAILED before the kit's database setup sees it.
  if (schema !== undefined) validateSchemaName(schema);
  const database = await createTestDatabase({
    migrations,
    extensions: { btree_gist },
    ...(schema === undefined ? {} : { schema }),
  });

  try {
    // The service's clock also decides storage time, as memoryAdapter({ clock }) does.
    const adapter = postgresAdapter(database.executor, {
      ...(schema === undefined ? {} : { schema }),
      ...(config.clock === undefined ? {} : { clock: config.clock }),
    });
    const service = createBooking<SqlExecutor, S>({ ...config, adapter });

    return {
      adapter,
      executor: database.executor,
      forTenant: (tenantId) => service.forTenant(tenantId),
      close: () => database.close(),
    };
  } catch (error) {
    await database.close();
    throw error;
  }
}
