/** A source of the current time. Inject one to make time-dependent behaviour testable. */
export interface Clock {
  /** Returns the current instant as a new `Date`. */
  now(): Date;
}

/** The host's wall clock. */
export const systemClock: Clock = Object.freeze({ now: () => new Date() });
