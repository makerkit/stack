import { defineConfig } from "vite-plus";

export default defineConfig({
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
    entry: { index: "src/index.ts", http: "src/http.ts", errors: "src/errors.ts" },
    format: "esm",
    // The http and errors entries are imported by the main one or import it. Without this, shared modules move into hashed
    // chunks and each entry's .d.mts becomes a re-export stub.
    inputOptions: { preserveEntrySignatures: "allow-extension" },
    platform: "neutral",
    fixedExtension: true,
    sourcemap: true,
    dts: { generator: "tsgo" },
    publint: "ci-only",
    attw: { enabled: "ci-only", profile: "esm-only" },
  },
});
