import type { ServiceContext } from "./context.ts";
import type { MetadataSchemas } from "../metadata.ts";
import type { OperationOptions } from "../options.ts";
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
