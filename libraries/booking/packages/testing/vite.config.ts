import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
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
        cache: { env: ["CI"] },
        dependsOn: [{ task: "build", from: "dependencies" }],
      },
      "test:unit:built": {
        command: "TZ=UTC vp test run --project unit",
        // TZ is a tracked cache env (Vite Task treats it as untracked by default).
        cache: { env: ["TZ"] },
      },
    },
  },
  pack: {
    entry: ["src/index.ts", "src/integration.ts"],
    format: "esm",
    platform: "node",
    // The suite registers tests with the host runner; bundling a second vitest would break it.
    external: [/^vite-plus(\/|$)/, /^vitest(\/|$)/],
    fixedExtension: true,
    sourcemap: true,
    dts: { generator: "tsgo" },
    publint: "ci-only",
    attw: { enabled: "ci-only", profile: "esm-only" },
  },
});
