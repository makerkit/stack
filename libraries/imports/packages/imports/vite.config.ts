import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    // The consumer test boots PGlite, which exceeds vitest's defaults on CI runners.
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
    entry: {
      index: "src/index.ts",
      postgres: "src/postgres.ts",
      migration: "src/migration.ts",
      testing: "src/testing.ts",
    },
    format: "esm",
    // Entries share modules. Without this, shared modules move into hashed chunks and each
    // entry's .d.mts becomes a re-export stub, which makes the API reports unreadable.
    inputOptions: { preserveEntrySignatures: "allow-extension" },
    platform: "neutral",
    fixedExtension: true,
    sourcemap: true,
    dts: { generator: "tsgo" },
    publint: "ci-only",
    attw: { enabled: "ci-only", profile: "esm-only" },
  },
});
