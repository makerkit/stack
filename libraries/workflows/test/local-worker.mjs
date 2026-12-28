import { build } from "esbuild";
import { Miniflare, Response } from "miniflare";
import { fileURLToPath } from "node:url";

// Test-only service binding. The Worker owns the durable control flow. The application owns SQL.
export async function startWorker(tick) {
  const bundle = await build({
    absWorkingDir: fileURLToPath(new URL("../", import.meta.url)),
    entryPoints: ["test/local-control.ts"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    external: ["cloudflare:*"],
  });
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: "interpreter",
          compatibilityDate: "2026-06-01",
          manifest: {
            mainModule: "worker.mjs",
            modules: { "worker.mjs": { type: "esm", contents: bundle.outputFiles[0].text } },
          },
          exports: { AutomationWorkflow: { type: "workflow", name: "automations" } },
          env: {
            AUTOMATIONS: {
              type: "workflow",
              name: "automations",
              worker: "interpreter",
              exportName: "AutomationWorkflow",
            },
            ENGINE: {
              type: "fetcher",
              handler: async (request) => {
                const params = await request.json();
                try {
                  return Response.json(await tick(params));
                } catch (error) {
                  console.error("tick error", error.code);
                  return new Response(null, { status: 500 });
                }
              },
            },
          },
        },
        dev: {},
      },
    ],
  });
  async function send(command) {
    const response = await mf.dispatchFetch("http://localhost/", {
      method: "POST",
      body: JSON.stringify(command),
    });
    if (!response.ok) throw Error("Worker operation failed " + response.status);
    return response.json();
  }
  return {
    provider: {
      name: "cloudflare",
      send,
      status: async (instanceId) => (await send({ instanceId, kind: "status" })).status,
    },
    close: () => mf.dispose(),
  };
}
