import { defaultServerConditions, defineConfig, loadConfigFromFile, mergeConfig } from "vite-plus";

// Keep each package's projects, exclusions and timeouts. Vitest resolves workspace
// imports through Vite, while CLI fixtures start a separate Node process.
export default defineConfig(async (env) => {
  const local = await loadConfigFromFile(env, "vite.config.ts");
  if (!local) throw new Error("Missing package vite.config.ts");
  return mergeConfig(local.config, {
    ssr: { resolve: { conditions: ["source", ...defaultServerConditions] } },
    test: {
      env: {
        STACK_TEST_SOURCE: "1",
        NODE_OPTIONS: [process.env.NODE_OPTIONS, "--conditions=source"].filter(Boolean).join(" "),
      },
    },
  });
});
