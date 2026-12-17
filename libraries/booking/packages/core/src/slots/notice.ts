import { fromEpochMs } from "../time/instant.ts";
import { timeValidationError } from "../time/validation.ts";

/**
 * Checks a candidate against inclusive minimum notice using validated epoch-ms state.
 * Returns rejection data, or undefined when notice permits the existing candidate.
 * Never rounds a threshold or creates a grid anchor. Unsupported threshold arithmetic
 * throws VALIDATION_FAILED/out_of_range, even when the candidate would be rejected.
 * Internal seam only; not exported from the package root.
 */
export function checkMinimumNotice(input: { startMs: number; nowMs: number; minNoticeMs: number }):
  | {
      valid: false;
      code: "MIN_NOTICE_VIOLATION";
      details: { reason: "min_notice"; value: string };
    }
  | undefined {
  const thresholdMs = input.nowMs + input.minNoticeMs;
  if (!Number.isSafeInteger(thresholdMs)) {
    throw timeValidationError(
      "out_of_range",
      thresholdMs,
      "Minimum notice arithmetic exceeds safe bounds",
    );
  }

  // Reuse the supported UTC-year bounds rather than duplicating parser constants.
  fromEpochMs(thresholdMs);

  if (input.startMs < thresholdMs) {
    return {
      valid: false,
      code: "MIN_NOTICE_VIOLATION",
      details: { reason: "min_notice", value: fromEpochMs(input.startMs) },
    };
  }
  return undefined;
}
