import { NonRetryableError } from "cloudflare:workflows";
import { WorkflowEntrypoint, type WorkflowStep, type WorkflowEvent } from "cloudflare:workers";
import { executeCloudflareWorkflow, type WorkflowParams } from "@makerkit/workflows-cloudflare";
import type { Progress } from "@makerkit/workflows";
type Env = { ENGINE: Fetcher };
export class AutomationWorkflow extends WorkflowEntrypoint<Env, WorkflowParams> {
  override run(event: WorkflowEvent<WorkflowParams>, step: WorkflowStep) {
    return executeCloudflareWorkflow({
      params: event.payload,
      step,
      tick: async (params) => {
        const result = await this.env.ENGINE.fetch("https://internal/tick", {
          method: "POST",
          body: JSON.stringify(params),
        });
        if (result.status === 403 || result.status === 404 || result.status === 422)
          throw new NonRetryableError("Workflow denied");
        if (!result.ok) throw new Error("Engine unavailable");
        return result.json<Progress>();
      },
    });
  }
}
export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
};
