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
          // The README tests boot PGlite through createTestBooking; WASM startup is slow under load.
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
        },
      },
    ],
  },
  run: {
    tasks: {
      build: {
        command: "vp pack",
        cache: { env: ["CI"], input: [{ auto: true }, "!coverage", "!coverage/**"] },
        dependsOn: [{ task: "build", from: ["dependencies", "peerDependencies"] }],
      },
      "test:unit:built": {
        command: "TZ=UTC vp test run --project unit --coverage",
        // TZ is a tracked cache env (Vite Task treats it as untracked by default).
        cache: { env: ["TZ"] },
        dependsOn: ["@makerkit/booking#build", "@makerkit/booking-postgres#build", "build"],
      },
      "test:integration": {
        command: "vp test run --project integration",
        // Never cached; env is passed through (untracked) and the DB is external.
        cache: false,
        dependsOn: [
          "@makerkit/booking#build",
          "@makerkit/booking-postgres#build",
          "build",
          "@makerkit/booking-testing#build",
        ],
      },
      "test:workers": {
        command: "vpx test/workers/run-smoke.ts",
        cache: false,
        dependsOn: ["@makerkit/booking-postgres#build", "build"],
      },
    },
  },
  pack: {
    entry: ["src/index.ts", "src/schema.ts"],
    format: "esm",
    platform: "node",
    fixedExtension: true,
    sourcemap: true,
    dts: { generator: "tsgo" },
    publint: "ci-only",
    attw: { enabled: "ci-only", profile: "esm-only" },
  },
});
