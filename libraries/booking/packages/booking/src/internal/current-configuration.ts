import { BookingError, isBookingError } from "@makerkit/booking-core";
import { sameAdmissionVersions } from "./slot-context.ts";
import type { SlotContext } from "./slot-context.ts";

/**
 * One evaluation, then at most two more. Configuration that changed during all three is
 * still being edited, so the caller gets a retryable refusal instead of an unbounded loop.
 */
const MAX_EVALUATIONS = 3;

/**
 * Storage refuses a booking write if its configuration changed after the service read it.
 * An edit that still admits the request, such as a rename, must not cost the caller the
 * booking. Evaluate the same request again under the configuration that is now current, as
 * if it had arrived just after the edit. It then succeeds or fails for the current rule.
 *
 * A conflict with unchanged configuration has another cause, such as the booking itself
 * changing, and is reported as it is.
 */
export async function writeUnderCurrentConfiguration<T>(
  startsAt: string,
  readConfiguration: () => Promise<SlotContext>,
  evaluateAndWrite: (slotContext: SlotContext) => Promise<T>,
): Promise<T> {
  let slotContext = await readConfiguration();

  for (let evaluation = 1; ; evaluation++) {
    try {
      return await evaluateAndWrite(slotContext);
    } catch (error) {
      if (!isBookingError(error, "VERSION_CONFLICT")) throw error;

      const current = await readConfiguration();
      if (sameAdmissionVersions(slotContext, current)) throw error;

      if (evaluation === MAX_EVALUATIONS) throw configurationChanged(startsAt);

      slotContext = current;
    }
  }
}

function configurationChanged(startsAt: string): BookingError<"VERSION_CONFLICT"> {
  return new BookingError("VERSION_CONFLICT", "Scheduling configuration changed concurrently", {
    details: { reason: "configuration_changed", value: startsAt },
    retryable: true,
  });
}
