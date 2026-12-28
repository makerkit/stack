import { migrate } from "./session.ts";
import type { MigrationClient } from "./session.ts";
import { rescheduleBlockSource } from "../../src/internal/reschedule-block-source.ts";

/** Extract the latest command definition for tests that inject a failure into its body. */
export function readCommandCandidate(): string {
  const definition = rescheduleBlockSource.match(
    /CREATE OR REPLACE FUNCTION __BOOKING_SCHEMA__\.execute_command[\s\S]+?\$command\$;/,
  );
  if (!definition) throw new Error("Cannot find execute_command in the latest migration");
  return definition[0];
}

/** Installs the shipped migrations on the supplied exclusively borrowed session. */
export async function installCommandCandidate(
  executor: MigrationClient,
  schema?: string,
): Promise<void> {
  await migrate({ client: executor, ...(schema === undefined ? {} : { schema }) });
}
