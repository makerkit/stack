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
        },
      },
    ],
  },
  run: {
    tasks: {
      build: {
        command: "vp pack",
        cache: { env: ["CI"], input: [{ auto: true }, "!coverage", "!coverage/**"] },
        dependsOn: [{ task: "build", from: "dependencies" }],
      },
      "test:unit:built": {
        command: "TZ=UTC vp test run --project unit --coverage",
        // TZ is a tracked cache env (Vite Task treats it as untracked by default).
        cache: { env: ["TZ", "FC_NUM_RUNS", "FC_SEED"] },
        dependsOn: ["@makerkit/booking-core#build"],
      },
    },
  },
  pack: {
    entry: ["src/index.ts", "src/memory.ts", "src/adapter.ts"],
    format: "esm",
    platform: "node",
    fixedExtension: true,
    sourcemap: true,
    dts: { generator: "tsgo" },
    publint: "ci-only",
    attw: { enabled: "ci-only", profile: "esm-only" },
  },
});
