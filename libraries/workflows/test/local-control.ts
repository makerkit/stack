// Local Miniflare test harness only. Never bind this test port to public traffic.
import { cloudflareProvider, type WorkflowParams } from "@makerkit/workflows-cloudflare";
import type { Dispatch } from "@makerkit/workflows";
export { AutomationWorkflow } from "../examples/worker.ts";
type Env = { AUTOMATIONS: Workflow<WorkflowParams> };
export default {
  async fetch(request: Request, env: Env) {
    const command = await request.json<Dispatch | { kind: "status"; instanceId: string }>();
    if (command.kind === "status")
      return Response.json(await (await env.AUTOMATIONS.get(command.instanceId)).status());
    await cloudflareProvider(env.AUTOMATIONS).send(command);
    return Response.json({ ok: true });
  },
};
