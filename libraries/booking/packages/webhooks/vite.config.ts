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
      { extends: true, test: { name: "unit", include: ["test/*.test.ts"] } },
      {
        extends: true,
        test: {
          name: "integration",
          include: ["test/integration/*.test.ts"],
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
        cache: { env: ["CI"] },
      },
      "test:unit:built": { command: "vp test run --project unit --coverage" },
      "test:integration": {
        command: "vp test run --project integration",
        cache: false,
        dependsOn: ["@makerkit/booking-postgres#build", "@makerkit/booking-testing#build"],
      },
    },
  },
  pack: {
    entry: ["src/index.ts"],
    format: "esm",
    platform: "node",
    fixedExtension: true,
    sourcemap: true,
    dts: { generator: "tsgo" },
    publint: "ci-only",
    attw: { enabled: "ci-only", profile: "esm-only" },
  },
});
