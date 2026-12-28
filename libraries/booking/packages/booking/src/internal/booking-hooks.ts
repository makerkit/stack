import type { Booking, JsonObject } from "@makerkit/booking-core";
import type { BookingHookContext, BookingHooks } from "../hooks.ts";
import type { MetadataSchemas } from "../metadata.ts";
import type { OperationOptions } from "../options.ts";
import { createBookingRead } from "../services/bookings/read.ts";
import type { SchedulingOverrides } from "./scheduling-policy.ts";
import type { ServiceContext } from "./context.ts";
import { resolveOperationScope } from "./operation-scope.ts";
import { validationError } from "./validation.ts";

type Before = NonNullable<BookingHooks["before"]>;
type After = NonNullable<BookingHooks["after"]>;
export type HookJob = () => Promise<void>;

/** Marks an exception from policy so the operation can check for a concurrent replay. */
export class BeforeHookFailure {
  readonly reason: unknown;

  constructor(reason: unknown) {
    this.reason = reason;
  }
}

function hookContext<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  options?: OperationOptions<Tx>,
): BookingHookContext {
  const reads = createBookingRead(context, tenantId);
  return {
    tenantId,
    bookings: {
      get: async (input) => structuredClone(await reads.get(input, options)),
      list: async (input) => structuredClone(await reads.list(input, options)),
      history: async (input) => structuredClone(await reads.history(input, options)),
    },
  };
}

export async function beforeBooking<Tx, Key extends keyof Before>(
  context: ServiceContext<Tx, MetadataSchemas>,
  key: Key,
  tenantId: string,
  input: Parameters<NonNullable<Before[Key]>>[0],
  options?: OperationOptions<Tx>,
  scheduling?: SchedulingOverrides,
): Promise<void | { metadata: JsonObject }> {
  const callback = context.hooks?.before?.[key] as
    | ((
        payload: typeof input,
        context: BookingHookContext,
      ) => void | { metadata: JsonObject } | Promise<void | { metadata: JsonObject }>)
    | undefined;
  if (callback) {
    resolveOperationScope(context.boundOptions, options);
    try {
      // Provider snapshots stay inside admission and never enter hook payloads.
      const hookOptions = { ...scheduling };
      delete hookOptions.externalBusy;
      return await callback(structuredClone(input), {
        ...hookContext(context, tenantId, options),
        ...structuredClone(hookOptions),
      });
    } catch (error) {
      throw new BeforeHookFailure(error);
    }
  }
}

export function assertAfterHookScope<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  key: keyof After,
  options?: OperationOptions<Tx>,
): void {
  if (
    context.hooks?.after?.[key] &&
    (options?.transaction !== undefined || context.transactionBound) &&
    !context.hookJobs
  ) {
    throw validationError("after_hook_transaction_unsupported", key);
  }
}

export async function afterBooking<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  key: keyof After,
  tenantId: string,
  booking: Booking | (() => Promise<Booking | null>),
): Promise<void> {
  const callback = context.hooks?.after?.[key];
  if (!callback) return;
  let payload: Booking | (() => Promise<Booking | null>);
  try {
    payload = typeof booking === "function" ? booking : structuredClone(booking);
  } catch {
    return;
  }
  const job = async () => {
    try {
      const value = typeof payload === "function" ? await payload() : payload;
      if (value !== null) {
        await callback(
          typeof payload === "function" ? structuredClone(value) : value,
          hookContext(context.hookRoot ?? context, tenantId),
        );
      }
    } catch {
      // The write already committed. Durable effects use booking_events.
    }
  };
  if (context.hookJobs) context.hookJobs.push(job);
  else await job();
}

export async function runHookJobs(jobs: HookJob[]): Promise<void> {
  for (const job of jobs) await job();
}
