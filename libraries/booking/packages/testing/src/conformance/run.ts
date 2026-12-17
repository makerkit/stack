import { describe, it } from "vite-plus/test";
import { allCases } from "./cases/index.ts";
import type {
  CaseContext,
  CaseResult,
  ConformanceCase,
  ConformanceOptions,
  MakeAdapter,
} from "./types.ts";

const RACE_TIMEOUT_MS = 600_000;

/** Race and property rounds: option, then BOOKING_CONFORMANCE_ROUNDS, then 200 in CI or 20. */
export function resolveRounds(options: Pick<ConformanceOptions, "rounds">): number {
  if (options.rounds !== undefined) return options.rounds;

  const fromEnv = Number(process.env.BOOKING_CONFORMANCE_ROUNDS);
  if (Number.isInteger(fromEnv) && fromEnv > 0) return fromEnv;

  return process.env.CI ? 200 : 20;
}

function connectionsOf(options: ConformanceOptions): number {
  return options.concurrency === false ? 0 : options.concurrency.connections;
}

function hasCapability<Tx>(
  need: NonNullable<ConformanceCase<Tx>["needs"]>[number],
  context: CaseContext<Tx>,
): boolean {
  if (need === "concurrency") return context.connections > 0;
  if (need === "joinTransaction") return context.adapter.capabilities.joinTransaction;
  return typeof context.adapter.transaction === "function";
}

/**
 * Runs one case on a fresh adapter without a test framework, so a self-test can assert that a
 * deliberately broken adapter fails the right cases.
 */
export async function executeCase<Tx>(
  conformanceCase: ConformanceCase<Tx>,
  makeAdapter: MakeAdapter<Tx>,
  options: ConformanceOptions,
): Promise<CaseResult> {
  const handle = await makeAdapter();
  try {
    const context: CaseContext<Tx> = {
      adapter: handle.adapter,
      makeAdapter,
      name: options.name,
      rounds: resolveRounds(options),
      connections: connectionsOf(options),
    };

    for (const need of conformanceCase.needs ?? []) {
      if (!hasCapability(need, context)) return { id: conformanceCase.id, status: "skipped" };
    }

    await conformanceCase.run(context);
    return { id: conformanceCase.id, status: "passed" };
  } catch (error) {
    return { id: conformanceCase.id, status: "failed", error };
  } finally {
    await handle.dispose();
  }
}

/**
 * Registers the whole conformance suite for one adapter. `makeAdapter` is called once per case
 * and must return an adapter over isolated state. Race suites are registered as skipped, with
 * their names, when `options.concurrency` is false.
 */
export function runConformance<Tx>(
  makeAdapter: MakeAdapter<Tx>,
  options: ConformanceOptions,
): void {
  const rounds = resolveRounds(options);
  // The seed makes any property failure reproducible.
  console.info(`[conformance:${options.name}] rounds=${rounds}`);

  describe(`conformance: ${options.name}`, () => {
    for (const conformanceCase of allCases<Tx>()) {
      const raceCase = conformanceCase.needs?.includes("concurrency") ?? false;
      const title = `${conformanceCase.id} ${conformanceCase.title}`;

      if (raceCase && options.concurrency === false) {
        it.skip(`${title} (concurrency: false)`, () => {});
        continue;
      }

      it(
        title,
        async (testContext) => {
          const result = await executeCase(conformanceCase, makeAdapter, options);
          if (result.status === "skipped") testContext.skip();
          if (result.status === "failed") throw result.error;
        },
        raceCase ? RACE_TIMEOUT_MS : 60_000,
      );
    }
  });
}
