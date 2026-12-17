import { StackError } from "../index.ts";

// A copy of the helper in ../errors.ts. Importing that one would make the bundler export it
// from the root entry under a mangled name, adding an internal to the public runtime module.

/** Internal: an `INVALID_INPUT` error with the conventional `{ path, reason }` details. */
export function invalidInput(path: string, reason: string): StackError<"INVALID_INPUT"> {
  return new StackError("INVALID_INPUT", `Invalid ${path}.`, { details: { path, reason } });
}
