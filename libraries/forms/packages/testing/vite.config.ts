import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // PGlite boots a WebAssembly PostgreSQL per test file, which can exceed the 5 s and 10 s
    // defaults on CI runners.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
  run: {
    tasks: {
      build: {
        command: "vp pack",
        cache: { env: ["CI"] },
        dependsOn: [{ task: "build", from: "dependencies" }],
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
