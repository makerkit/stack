import type { BookingAdapter } from "@makerkit/booking/adapter";

/** A fresh adapter over isolated state, plus the cleanup that releases it. */
export interface ConformanceHandle<Tx> {
  adapter: BookingAdapter<Tx>;
  dispose(): Promise<void>;
}

/** Creates one adapter over isolated state (a new memory instance or a new schema). */
export type MakeAdapter<Tx> = () => Promise<ConformanceHandle<Tx>>;

/** Registration options shared by every target. */
export interface ConformanceOptions {
  /** Shown in test titles, e.g. "memory" or "postgres (node-postgres)". */
  name: string;
  /**
   * `false` skips every race suite (PGlite runs one transaction at a time). Otherwise the number
   * of connections the adapter can use at once; the harness refuses more contenders than that,
   * because a smaller pool would serialize the race and hide double bookings.
   */
  concurrency: false | { connections: number };
  /** Race and property rounds. Defaults to 200 in CI, 20 locally, or BOOKING_CONFORMANCE_ROUNDS. */
  rounds?: number;
}

/** What a suite case may need from the adapter under test. */
export type Capability = "concurrency" | "joinTransaction" | "ownedTransaction";

/** Per-case view of the target. */
export interface CaseContext<Tx> {
  adapter: BookingAdapter<Tx>;
  /** Builds another isolated adapter, for cases that compare two instances. */
  makeAdapter: MakeAdapter<Tx>;
  name: string;
  rounds: number;
  /** Contenders the target can run at once; 0 when races are disabled. */
  connections: number;
}

/** One named conformance case. `run` throws (an assertion error) when the adapter breaks it. */
export interface ConformanceCase<Tx> {
  /** Stable ID such as "R1.N5" or "R3.atomic-create". */
  id: string;
  suite: string;
  /** Source requirement or case IDs, e.g. "N5, C39/D7". */
  title: string;
  needs?: readonly Capability[];
  run(context: CaseContext<Tx>): Promise<void>;
}

/** Outcome of running one case without a test framework. */
export interface CaseResult {
  id: string;
  status: "passed" | "failed" | "skipped";
  error?: unknown;
}
