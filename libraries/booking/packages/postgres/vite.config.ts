import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text"],
      thresholds: { lines: 90 },
    },
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["test/**/*.test.ts"],
          exclude: ["test/integration/**", "node_modules/**"],
          // PGlite (WASM) boots take several seconds each on 2-vCPU CI runners, past the
          // 5 s test and 10 s hook defaults.
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
      {
        extends: true,
        test: {
          name: "integration",
          include: ["test/integration/**/*.test.ts"],
          // Needs the testing package built (see the test:integration task's dependsOn).
          globalSetup: ["@makerkit/booking-testing/integration"],
          testTimeout: 30_000,
          // Workers share one template; per-worker clones come from getWorkerDatabaseUrl().
        },
      },
    ],
  },
  run: {
    tasks: {
      build: {
        command: "vp pack",
        cache: { env: ["CI"], input: [{ auto: true }, "!coverage", "!coverage/**"] },
        dependsOn: [{ task: "build", from: "peerDependencies" }],
      },
      "test:unit:built": {
        command: "TZ=UTC vp test run --project unit --coverage",
        // TZ is a tracked cache env (Vite Task treats it as untracked by default).
        cache: { env: ["TZ"] },
        // CLI and docs tests run the built package; build once here, never inside tests.
        dependsOn: ["build"],
      },
      "test:integration": {
        command: "vp test run --project integration",
        // Never cached; env is passed through (untracked) and the DB is external.
        cache: false,
        // The memory-vs-PostgreSQL parity test imports the built @makerkit/booking.
        dependsOn: ["build", "@makerkit/booking#build", "@makerkit/booking-testing#build"],
      },
      "test:workers": {
        command: "vpx test/workers/run-smoke.ts",
        cache: false,
        dependsOn: ["build"],
      },
    },
  },
  pack: {
    entry: ["src/index.ts", "src/testing.ts", "src/cli.ts"],
    format: "esm",
    platform: "node",
    fixedExtension: true,
    sourcemap: true,
    dts: { generator: "tsgo" },
    publint: "ci-only",
    attw: { enabled: "ci-only", profile: "esm-only" },
  },
});
