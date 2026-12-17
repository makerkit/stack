import { cpus, platform, release } from "node:os";
import { expect, it } from "vite-plus/test";
import type { GenerateSlotsInput } from "../../src/slots/contracts.ts";

// US015 will switch this built module entry to the packaged root export.
const moduleUrl = new URL("../../dist/slot-bench/generate-slots.js", import.meta.url).href;
const { generateSlots }: typeof import("../../src/slots/generate-slots.ts") = await import(
  moduleUrl
);

const fromMs = Date.parse("2026-01-12T05:00:00.000Z");
const dayMs = 86_400_000;
const minuteMs = 60_000;
const rules: GenerateSlotsInput["schedule"]["rules"] = ([1, 2, 3, 4, 5, 6, 7] as const).flatMap(
  (weekday) =>
    [8, 10, 13, 15].map((hour) => ({
      weekday,
      start: `${String(hour).padStart(2, "0")}:00`,
      end: `${String(hour + 1).padStart(2, "0")}:00`,
    })),
);

// Eight quarter-hour ranges per elapsed day, plus four on day 62: 500 total.
// Reverse each snapshot so normalization must sort it on every invocation.
const busy = Array.from({ length: 500 }, (_, index) => {
  const day = Math.floor(index / 8);
  const position = index % 8;
  const hour = [8, 10, 13, 15][Math.floor(position / 2)]!;
  const startMs = fromMs + day * dayMs + hour * 3_600_000 + (position % 2) * 30 * minuteMs;
  return { startMs, endMs: startMs + 15 * minuteMs };
});

const input = {
  schedule: { timeZone: "America/New_York", rules, overrides: [] },
  bookingType: {
    durationMinutes: 15,
    slotIntervalMinutes: 15,
    bufferBeforeMinutes: 5,
    bufferAfterMinutes: 5,
    minNoticeMinutes: 60,
    bookingWindow: { kind: "rolling", days: 62 },
  },
  resourceIds: ["benchmark-resource"],
  blocked: busy.filter((_, index) => index % 2 === 0).reverse(),
  externalBusy: busy.filter((_, index) => index % 2 === 1).reverse(),
  now: "2026-01-12T05:00:00.000Z",
  range: {
    from: "2026-01-12T05:00:00.000Z",
    to: "2026-03-15T05:00:00.000Z",
  },
} satisfies GenerateSlotsInput;

it("full generation: 62 elapsed days × four windows × 500 busy ranges", async ({ bench }) => {
  // Untimed sanity checks prevent measuring an empty or accidentally trivial case.
  expect(Date.parse(input.range.to) - Date.parse(input.range.from)).toBe(62 * dayMs);
  expect(input.blocked).toHaveLength(250);
  expect(input.externalBusy).toHaveLength(250);
  const slots = generateSlots(input).slots.length;
  const withoutBusy = generateSlots({ ...input, blocked: [], externalBusy: [] }).slots.length;
  expect(withoutBusy).toBe(992);
  expect(slots).toBeGreaterThan(0);
  expect(slots).toBeLessThan(withoutBusy);
  console.info(
    JSON.stringify({
      entry: moduleUrl,
      node: process.version,
      v8: process.versions.v8,
      icu: process.versions.icu,
      tzdata: process.versions.tz,
      os: `${platform()} ${release()}`,
      arch: process.arch,
      cpu: cpus()[0]?.model,
      logicalCpus: cpus().length,
      slots,
      withoutBusy,
    }),
  );
  const result = await bench("complete generateSlots invocation", () => {
    generateSlots(input);
  }).run({
    time: 0,
    iterations: 200,
    retainSamples: true,
    warmup: true,
    warmupTime: 0,
    warmupIterations: 50,
  });
  const samples = result.latency.samples;
  expect(result.latency.samplesCount).toBe(200);
  if (samples === undefined || samples.length !== 200) {
    throw new Error("Benchmark must retain exactly 200 latency samples");
  }
  const sorted = [...samples].sort((a, b) => a - b);
  console.info(
    JSON.stringify({
      samples: result.latency.samplesCount,
      medianMs: result.latency.p50,
      p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
      softTargetMs: 20,
      belowSoftTarget: result.latency.p50 < 20,
    }),
  );
}, 30_000);
