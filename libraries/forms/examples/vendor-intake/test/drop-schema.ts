import { dropRunSchemas, sweepDeadRunSchemas } from "./run-schemas.ts";

/**
 * Drops this run's schemas and sweeps dead runs; see run-schemas.ts. The run's lock stays held
 * until the process exits, as a test server may run the global setup again.
 */
export default async function dropSchemas(): Promise<void> {
  const connectionString = process.env.STACK_TEST_DATABASE_URL;
  if (!connectionString) return;
  await dropRunSchemas(connectionString);
  await sweepDeadRunSchemas(connectionString);
}
