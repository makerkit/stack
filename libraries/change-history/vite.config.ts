import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["test/**/*.test.ts"],
          exclude: ["test/postgres/**", "node_modules/**"],
          // PGlite boot in the ./testing consumer test can exceed the defaults on CI runners.
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
      {
        extends: true,
        test: {
          // Reads STACK_TEST_DATABASE_URL; skips locally without it and fails when CI is set.
          name: "postgres",
          include: ["test/postgres/**/*.test.ts"],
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
      "test:workers": {
        // Runs the built package in local workerd through Drizzle over a Hyperdrive binding.
        command: "vpx test/workers/run-smoke.ts",
        cache: false,
        dependsOn: ["@makerkit/stack-kit#build", "build"],
      },
    },
  },
  pack: {
    entry: { index: "src/index.ts", postgres: "src/postgres.ts", testing: "src/testing.ts" },
    format: "esm",
    // Keeps each entry's declarations self-contained, so the API reports stay readable.
    inputOptions: { preserveEntrySignatures: "allow-extension" },
    platform: "neutral",
    fixedExtension: true,
    sourcemap: true,
    dts: { generator: "tsgo" },
    publint: "ci-only",
    attw: { enabled: "ci-only", profile: "esm-only" },
  },
});
