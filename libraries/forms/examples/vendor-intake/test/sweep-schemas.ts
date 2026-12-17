import { sweepDeadRunSchemas } from "./run-schemas.ts";

/** Drops leftovers of runs that ended without their teardown; see run-schemas.ts. */
export default async function sweepSchemas(): Promise<void> {
  const connectionString = process.env.STACK_TEST_DATABASE_URL;
  if (connectionString) await sweepDeadRunSchemas(connectionString);
}
