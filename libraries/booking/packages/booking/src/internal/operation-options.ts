import { BookingError } from "@makerkit/booking-core";
import type { ServiceContext } from "./context.ts";
import type { MetadataSchemas } from "../metadata.ts";
import type { MutationOptions, OperationOptions } from "../options.ts";
import { snapshotInput, validationError } from "./validation.ts";

/** Validates caller options and forwards only the public transaction handle. */
export function validateOperationOptions<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  options: OperationOptions<Tx> | undefined,
): OperationOptions<Tx> | undefined {
  if (options === undefined) {
    return undefined;
  }

  const { transaction } = snapshotInput(options, ["options"]);
  if (transaction === undefined) {
    return undefined;
  }

  if (!context.adapter.capabilities.joinTransaction) {
    throw validationError("transaction_unsupported", undefined, ["options", "transaction"]);
  }

  return { transaction };
}

/** Capture the editor's revision before I/O. The adapter still compares the loaded version atomically. */
export function configurationGuard<Tx>(options?: MutationOptions<Tx>) {
  const expected =
    options === undefined ? undefined : snapshotInput(options, ["options"]).expectedVersion;
  if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 1)) {
    throw validationError("invalid_field", expected, ["options", "expectedVersion"]);
  }
  return (current: { version: number }) => {
    if (expected !== undefined && expected !== current.version) {
      throw new BookingError("VERSION_CONFLICT", "Configuration has changed");
    }
  };
}
