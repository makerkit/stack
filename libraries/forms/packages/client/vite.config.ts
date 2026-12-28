import { defineConfig } from "vite-plus";

export default defineConfig({
  run: {
    tasks: {
      build: {
        command: "vp pack",
        cache: { env: ["CI"] },
        dependsOn: [{ task: "build", from: "dependencies" }],
      },
      "test:unit:built": {
        command: "vp test run",
        dependsOn: [{ task: "build", from: "dependencies" }],
      },
    },
  },
  pack: {
    entry: ["src/index.ts", "src/authoring.ts"],
    format: "esm",
    platform: "neutral",
    fixedExtension: true,
    sourcemap: true,
    dts: { generator: "tsgo" },
    publint: "ci-only",
    attw: { enabled: "ci-only", profile: "esm-only" },
  },
});
