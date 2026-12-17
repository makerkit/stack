import { expect } from "vite-plus/test";

export interface RaceReport<T> {
  settled: PromiseSettledResult<T>[];
  /** The most tasks that were running at the same time. */
  peak: number;
}

/**
 * Starts every task together: each one waits at a barrier, then all are released in the same
 * tick. `peak` proves the tasks overlapped instead of finishing one by one.
 */
export async function raceAll<T>(tasks: (() => Promise<T>)[]): Promise<RaceReport<T>> {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  let running = 0;
  let peak = 0;

  const started = tasks.map(async (task) => {
    await gate;
    running++;
    peak = Math.max(peak, running);
    try {
      return await task();
    } finally {
      running--;
    }
  });

  // Let every task reach the barrier before opening it.
  await new Promise<void>((resolve) => setImmediate(resolve));
  release();

  const settled = await Promise.allSettled(started);
  return { settled, peak };
}

/** Fails when the target cannot truly run `contenders` operations at once. */
export function assertRealConcurrency<T>(
  context: { connections: number },
  contenders: number,
  report: RaceReport<T>,
): void {
  expect(
    context.connections,
    `target offers ${context.connections} connections for ${contenders} contenders`,
  ).toBeGreaterThanOrEqual(contenders);
  expect(report.peak, "contenders did not overlap").toBe(contenders);
}

/** Counts outcomes by label, e.g. { ok: 1, conflict: 19 }. */
export function tally(labels: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const label of labels) {
    counts[label] = (counts[label] ?? 0) + 1;
  }
  return counts;
}
