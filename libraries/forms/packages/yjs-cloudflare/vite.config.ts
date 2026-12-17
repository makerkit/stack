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
    entry: ["src/index.ts", "src/client.ts"],
    deps: { neverBundle: ["cloudflare:workers"] },
    format: "esm",
    platform: "neutral",
    fixedExtension: true,
    sourcemap: true,
    dts: { generator: "tsgo" },
    publint: "ci-only",
    attw: { enabled: "ci-only", profile: "esm-only" },
  },
});
