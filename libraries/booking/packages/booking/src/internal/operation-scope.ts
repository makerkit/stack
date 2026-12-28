import type { ServiceContext } from "./context.ts";
import type { MetadataSchemas } from "../metadata.ts";
import type { OperationOptions } from "../options.ts";
import { validationError } from "./validation.ts";

/** Resolves an explicit handle against a client's immutable transaction scope. */
export function resolveOperationScope<Tx>(
  bound: OperationOptions<Tx> | undefined,
  options: OperationOptions<Tx> | undefined,
): OperationOptions<Tx> | undefined {
  if (bound === undefined) {
    return options;
  }

  if (options?.transaction !== undefined && options.transaction !== bound.transaction) {
    throw validationError("transaction_mismatch", undefined, ["options", "transaction"]);
  }

  return bound;
}

/** Binds every adapter read and command while leaving handle validity to the adapter. */
export function bindOperationScope<Tx, S extends MetadataSchemas>(
  context: ServiceContext<Tx, S>,
  scope: OperationOptions<Tx>,
): ServiceContext<Tx, S> {
  const { adapter } = context;
  const optionsFor = (options: OperationOptions<Tx> | undefined) =>
    resolveOperationScope(scope, options);

  return {
    ...context,
    transactionBound: true,
    boundOptions: scope,
    adapter: {
      ...adapter,
      ...(adapter.blocks === undefined
        ? {}
        : {
            blocks: {
              read: (input, options) => adapter.blocks!.read(input, optionsFor(options)),
              write: (command, options) => adapter.blocks!.write(command, optionsFor(options)),
            },
          }),
      execute: (command, options) => adapter.execute(command, optionsFor(options)),
      read: {
        resources: {
          get: (input, options) => adapter.read.resources.get(input, optionsFor(options)),
          list: (input, options) => adapter.read.resources.list(input, optionsFor(options)),
        },
        schedules: {
          get: (input, options) => adapter.read.schedules.get(input, optionsFor(options)),
          list: (input, options) => adapter.read.schedules.list(input, optionsFor(options)),
        },
        bookingTypes: {
          get: (input, options) => adapter.read.bookingTypes.get(input, optionsFor(options)),
          list: (input, options) => adapter.read.bookingTypes.list(input, optionsFor(options)),
        },
        bookings: {
          get: (input, options) => adapter.read.bookings.get(input, optionsFor(options)),
          list: (input, options) => adapter.read.bookings.list(input, optionsFor(options)),
          findBlocking: (input, options) =>
            adapter.read.bookings.findBlocking(input, optionsFor(options)),
          ...(typeof adapter.read.bookings.listDueHolds !== "function"
            ? {}
            : {
                listDueHolds: (input, options) =>
                  adapter.read.bookings.listDueHolds!(input, optionsFor(options)),
              }),
          ...(typeof adapter.read.bookings.listSeries !== "function"
            ? {}
            : {
                listSeries: (input, options) =>
                  adapter.read.bookings.listSeries!(input, optionsFor(options)),
              }),
          ...(typeof adapter.read.bookings.countForLimits !== "function"
            ? {}
            : {
                countForLimits: (input, options) =>
                  adapter.read.bookings.countForLimits!(input, optionsFor(options)),
              }),
        },
        events: {
          list: (input, options) => adapter.read.events.list(input, optionsFor(options)),
        },
        idempotency: {
          find: (input, options) => adapter.read.idempotency.find(input, optionsFor(options)),
        },
      },
    },
  };
}
