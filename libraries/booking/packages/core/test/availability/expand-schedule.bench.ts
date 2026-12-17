import { cpus, platform, release } from "node:os";
import { it } from "vite-plus/test";
import { expandSchedule } from "@makerkit/booking-core";
import type { ExpandScheduleInput } from "@makerkit/booking-core";

const rules: ExpandScheduleInput["schedule"]["rules"] = ([1, 2, 3, 4, 5, 6, 7] as const).flatMap(
  (weekday) =>
    ["08:00", "10:00", "13:00", "15:00"].map((start) => ({
      weekday,
      start,
      end: `${String(Number(start.slice(0, 2)) + 1).padStart(2, "0")}:00`,
    })),
);

it("warmed public expansion: four windows per local day", async ({ bench }) => {
  console.info(
    JSON.stringify({
      node: process.version,
      v8: process.versions.v8,
      icu: process.versions.icu,
      tzdata: process.versions.tz,
      os: `${platform()} ${release()}`,
      arch: process.arch,
      cpu: cpus()[0]?.model,
      logicalCpus: cpus().length,
    }),
  );
  for (const [days, to] of [
    [62, "2026-03-15T05:00Z"],
    [366, "2027-01-13T05:00Z"],
  ] as const) {
    const input: ExpandScheduleInput = {
      schedule: { timeZone: "America/New_York", rules, overrides: [] },
      range: { from: "2026-01-12T05:00Z", to },
    };
    const options = days === 62 ? undefined : { maxRangeDays: 366 };
    // Benchmark the packaged public entry point, including validation and output formatting.
    const expand = expandSchedule;
    const result = await bench(`${days} days × four windows`, () => {
      expand(input, options);
    }).run({
      time: 0,
      iterations: 200,
      retainSamples: true,
      warmup: true,
      warmupTime: 0,
      warmupIterations: 50,
    });
    const samples = result.latency.samples;
    if (samples === undefined || samples.length === 0) {
      throw new Error("Benchmark did not retain latency samples");
    }
    console.info(
      JSON.stringify({
        days,
        samples: result.latency.samplesCount,
        medianMs: result.latency.p50,
        p95Ms: samples[Math.ceil(samples.length * 0.95) - 1],
      }),
    );
  }
}, 30_000);
