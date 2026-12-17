import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Booting an in-process PGlite database (WASM) takes several seconds on a busy CI runner;
    // the 5 s test and 10 s hook defaults timed out there while the same tests pass locally.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
  run: {
    tasks: {
      build: {
        command: "vp pack",
        cache: { env: ["CI"] },
      },
    },
  },
  pack: {
    entry: { index: "src/index.ts", postgres: "src/postgres.ts", testing: "src/testing.ts" },
    format: "esm",
    // Entries import each other. Without this, shared modules move into hashed chunks and
    // each entry's .d.mts becomes a re-export stub, which makes the API reports unreadable.
    inputOptions: { preserveEntrySignatures: "allow-extension" },
    platform: "neutral",
    fixedExtension: true,
    sourcemap: true,
    dts: { generator: "tsgo" },
    publint: "ci-only",
    attw: { enabled: "ci-only", profile: "esm-only" },
  },
});
