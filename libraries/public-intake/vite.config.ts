import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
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
    entry: ["src/index.ts", "src/testing.ts"],
    format: "esm",
    // Entries import each other. Without this, shared modules move into hashed chunks and
    // each entry's .d.mts becomes a re-export stub, which makes the API reports unreadable.
    inputOptions: { preserveEntrySignatures: "allow-extension" },
    // Web platform APIs only (Web Crypto, Streams, Request, Response): Workers, Node and browsers.
    platform: "neutral",
    fixedExtension: true,
    sourcemap: true,
    dts: { generator: "tsgo" },
    publint: "ci-only",
    attw: { enabled: "ci-only", profile: "esm-only" },
  },
});
