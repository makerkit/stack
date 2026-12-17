import { BookingError } from "@makerkit/booking";
import { validateSchemaName } from "../internal/schema-name.ts";

/** Validated arguments for the Node-only installation commands. */
export type CliArgs =
  | { command: "sql"; schema: string }
  | { command: "migrate"; schema: string; connectionString?: string }
  | { command: "export"; schema: string; directory: string };

function invalidArguments(): never {
  throw new BookingError(
    "VALIDATION_FAILED",
    "Usage: makerkit-booking migrate [--schema <name>] [--connection-string <url>] | sql [--schema <name>] | export --drizzle-kit <dir> [--schema <name>]",
    { details: { reason: "invalid_cli_arguments", value: "arguments" } },
  );
}

/** Flags each command accepts; every flag takes exactly one value and may appear once. */
const COMMAND_FLAGS: Record<CliArgs["command"], readonly string[]> = {
  sql: ["--schema"],
  migrate: ["--schema", "--connection-string"],
  export: ["--schema", "--drizzle-kit"],
};

/** Parses a strict argument list without echoing potentially secret input. */
export function parseArgs(argv: readonly string[]): CliArgs {
  const command = argv[0];
  if (command !== "migrate" && command !== "sql" && command !== "export") invalidArguments();
  const seen = new Set<string>();
  let schema = "booking";
  let connectionString: string | undefined;
  let directory: string | undefined;
  for (let index = 1; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (
      flag === undefined ||
      !COMMAND_FLAGS[command].includes(flag) ||
      seen.has(flag) ||
      value === undefined ||
      value.length === 0 ||
      value.startsWith("--")
    ) {
      invalidArguments();
    }
    seen.add(flag);

    if (flag === "--schema") schema = validateSchemaName(value);
    else if (flag === "--drizzle-kit") directory = value;
    else if (flag === "--connection-string") connectionString = value;
  }

  if (command === "export") {
    if (directory === undefined) invalidArguments();
    return { command, schema, directory };
  }
  return command === "sql"
    ? { command, schema }
    : { command, schema, ...(connectionString === undefined ? {} : { connectionString }) };
}
