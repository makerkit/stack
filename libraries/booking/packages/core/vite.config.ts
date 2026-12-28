import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    // Property tests run hundreds of generated schedules under v8 coverage while the
    // workspace runs every package's unit suite in parallel; on shared CI runners that
    // exceeds the 5 s default without any test being stalled.
    testTimeout: 30_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text"],
      thresholds: {
        lines: 90,
        "src/{time,intervals}/**/*.ts": {
          branches: 100,
          perFile: true,
        },
        "src/slots/*.ts": {
          branches: 100,
          perFile: true,
        },
        "src/booking/*-guard.ts": {
          branches: 100,
          perFile: true,
        },
        "src/presentation/*.ts": {
          branches: 100,
          perFile: true,
        },
        "src/availability/{validate-expansion,project-wall-interval,expand-schedule-ms,expand-schedule}.ts":
          {
            branches: 100,
            perFile: true,
          },
      },
    },
    projects: [
      // The same test files run once per zone. TZ itself is set inline by the
      // tasks below; `provide.expectedTz` lets test/tz-matrix.test.ts verify it.
      {
        extends: true,
        test: {
          name: "unit",
          include: ["test/**/*.test.ts"],
          provide: { expectedTz: "UTC" },
        },
      },
      {
        extends: true,
        test: {
          name: "unit-tz-la",
          include: ["test/**/*.test.ts"],
          provide: { expectedTz: "America/Los_Angeles" },
        },
      },
      {
        extends: true,
        test: {
          name: "unit-tz-kolkata",
          include: ["test/**/*.test.ts"],
          provide: { expectedTz: "Asia/Kolkata" },
        },
      },
    ],
  },
  run: {
    tasks: {
      build: {
        command: "vp pack",
        cache: { env: ["CI"], input: [{ auto: true }, "!coverage", "!coverage/**"] },
      },
      "bench:slots": {
        command:
          "vp pack src/slots/generate-slots.ts --no-config --format esm --platform neutral --deps.never-bundle temporal-polyfill --out-dir dist/slot-bench && TZ=UTC vp test bench --run --project 'unit (bench)' test/slots/generate-slots.bench.ts --coverage.enabled=false --reporter verbose",
        cache: false,
      },
      "test:unit:built": {
        command: "TZ=UTC vp test run --project unit --coverage",
        // TZ is a tracked cache env (Vite Task treats it as untracked by default).
        cache: { env: ["TZ", "FC_NUM_RUNS", "FC_SEED"] },
      },
      "test:tz": {
        command:
          "TZ=America/Los_Angeles vp test run --project unit-tz-la && TZ=Asia/Kolkata vp test run --project unit-tz-kolkata",
        cache: { env: ["TZ", "FC_NUM_RUNS", "FC_SEED"] },
      },
    },
  },
  pack: {
    entry: ["src/index.ts"],
    format: "esm",
    platform: "neutral",
    fixedExtension: true,
    sourcemap: true,
    dts: { generator: "tsgo" },
    publint: "ci-only",
    attw: { enabled: "ci-only", profile: "esm-only" },
  },
});
