import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    projects: [
      {
        extends: true,
        test: { name: "unit", include: ["test/**/*.test.ts"], hookTimeout: 30_000 },
      },
    ],
  },
  run: { tasks: { build: { command: "vp pack", cache: { env: ["CI"] } } } },
  pack: {
    entry: { index: "src/index.ts", drizzle: "src/drizzle.ts" },
    format: "esm",
    inputOptions: { preserveEntrySignatures: "allow-extension" },
    platform: "neutral",
    fixedExtension: true,
    sourcemap: true,
    dts: { generator: "tsgo" },
    publint: "ci-only",
    attw: { enabled: "ci-only", profile: "esm-only" },
  },
});
