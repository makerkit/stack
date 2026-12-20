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
          // Booting in-process PGlite databases (WASM) in parallel workers takes several
          // seconds each on a 2-vCPU CI runner; the 5 s test and 10 s hook defaults timed
          // out there while the same tests pass locally.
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
    },
  },
  pack: {
    entry: {
      index: "src/index.ts",
      sql: "src/sql/index.ts",
      "sql/pg": "src/sql/pg.ts",
      "sql/postgres-js": "src/sql/postgres-js.ts",
      "sql/pglite": "src/sql/pglite.ts",
      "sql/drizzle": "src/sql/drizzle.ts",
      "testing/clock": "src/testing/clock.ts",
      testing: "src/testing.ts",
    },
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
