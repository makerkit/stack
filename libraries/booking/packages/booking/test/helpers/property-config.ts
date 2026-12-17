import * as fc from "fast-check";

// Copied from packages/core/test/arbitraries/config.ts: keep seeds/run counts aligned.
// Booking must not import another package's test files.
// Lives under test/ only: fast-check is a devDependency and must never be
// imported from src/.

/** Default shared run count, including CI; FC_NUM_RUNS can raise it for nightly runs. */
export const DEFAULT_NUM_RUNS = 1000;

/** Environment settings supported by the shared core property harness. */
export interface PropertyEnv {
  readonly FC_NUM_RUNS?: string | undefined;
  readonly FC_SEED?: string | undefined;
}

const INTEGER = /^-?\d+$/;

/**
 * Number of runs per property. Reads `FC_NUM_RUNS` (positive integer), falls
 * back to {@link DEFAULT_NUM_RUNS} when unset or blank, and throws on anything
 * else so a typo cannot silently weaken the run.
 */
export function resolveNumRuns(env: PropertyEnv = process.env): number {
  const raw = env.FC_NUM_RUNS?.trim();
  if (raw === undefined || raw === "") return DEFAULT_NUM_RUNS;
  if (!INTEGER.test(raw) || Number(raw) < 1) {
    throw new Error(`FC_NUM_RUNS must be a positive integer, got "${env.FC_NUM_RUNS}"`);
  }
  return Number(raw);
}

/**
 * Optional seed for replaying a failing run (`FC_SEED=<seed>`). Undefined when
 * unset, in which case fast-check picks a fresh random seed and reports it on
 * failure.
 */
export function resolveSeed(env: PropertyEnv = process.env): number | undefined {
  const raw = env.FC_SEED?.trim();
  if (raw === undefined || raw === "") return undefined;
  if (!INTEGER.test(raw)) {
    throw new Error(`FC_SEED must be an integer, got "${env.FC_SEED}"`);
  }
  return Number(raw);
}

/**
 * fast-check parameters shared by all property tests. `overrides` wins over the
 * environment (e.g. a fixed seed in a self-test). `verbose: 1` keeps the
 * counterexample in the failure report; the thrown error always contains the
 * `seed` and `path` needed to replay the failure.
 */
export function propertyParameters<Ts = unknown>(
  overrides: fc.Parameters<Ts> = {},
  env: PropertyEnv = process.env,
): fc.Parameters<Ts> {
  const seed = resolveSeed(env);
  return {
    numRuns: resolveNumRuns(env),
    verbose: 1,
    ...(seed === undefined ? {} : { seed }),
    ...overrides,
  };
}

/** `fc.assert` with the shared configuration applied. */
export function assertProperty<Ts>(
  property: fc.IAsyncProperty<Ts>,
  overrides?: fc.Parameters<Ts>,
): Promise<void>;
export function assertProperty<Ts>(property: fc.IProperty<Ts>, overrides?: fc.Parameters<Ts>): void;
export function assertProperty<Ts>(
  property: fc.IProperty<Ts> | fc.IAsyncProperty<Ts>,
  overrides?: fc.Parameters<Ts>,
): Promise<void> | void {
  const params = propertyParameters<Ts>(overrides);
  // fast-check dispatches on whether the property returns a promise.
  return (fc.assert as (p: unknown, q: fc.Parameters<Ts>) => Promise<void> | void)(
    property,
    params,
  );
}

// Zone list copied from packages/core/test/arbitraries/zones.ts.
/** UTC plus the ten difficult zones shared by scheduling property tests (AGENTS §4). */
export const scheduleZones = [
  "UTC",
  "Asia/Kolkata",
  "Asia/Kathmandu",
  "Australia/Lord_Howe",
  "Pacific/Chatham",
  "Pacific/Apia",
  "America/Santiago",
  "America/Sao_Paulo",
  "Europe/London",
  "America/New_York",
  "Australia/Sydney",
] as const;

/** Uniform selection of UTC or one of the shared difficult IANA zones. */
export const zone = fc.constantFrom(...scheduleZones);
