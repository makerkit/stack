import { defineConfig } from "vite-plus";
export default defineConfig({
  run: { tasks: { build: { command: "vp pack", cache: { env: ["CI"] } } } },
  pack: {
    entry: { index: "src/index.ts" },
    format: "esm",
    platform: "neutral",
    external: ["cloudflare:workers", "cloudflare:workflows"],
    fixedExtension: true,
    dts: { generator: "tsgo" },
    publint: "ci-only",
    attw: { enabled: "ci-only", profile: "esm-only" },
  },
});
