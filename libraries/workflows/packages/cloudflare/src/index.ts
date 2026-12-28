import type { WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { Provider, Progress } from "@makerkit/workflows";
import { isWorkflowsError } from "@makerkit/workflows-core";
export type WorkflowParams = { tenantId: string; runId: string; generation: number };
export function cloudflareProvider(binding: Workflow<WorkflowParams>): Provider {
  return {
    name: "cloudflare",
    async send({ instanceId: id, kind, event, tenantId, runId, generation }) {
      if (kind === "create") {
        try {
          await binding.create({ id, params: { tenantId, runId, generation } });
        } catch (error) {
          // A duplicate create and a lost create response are indistinguishable.
          // Reconcile against the same opaque identity before acknowledging either.
          const status = await (await binding.get(id)).status();
          if (status.status === "unknown") throw error;
        }
        return;
      }
      const instance = await binding.get(id);
      if (kind === "cancel") {
        const { status } = await instance.status();
        if (!["complete", "errored", "terminated"].includes(status)) await instance.terminate();
      } else if (event) await instance.sendEvent({ type: event, payload: { generation } });
    },
    async status(id) {
      return (await (await binding.get(id)).status()).status;
    },
  };
}
export async function executeCloudflareWorkflow({
  params,
  step,
  tick,
}: {
  params: WorkflowParams;
  step: WorkflowStep;
  tick: (params: WorkflowParams) => Promise<Progress>;
}) {
  // Step names are a versioned replay protocol. All non-deterministic reads occur inside do.
  for (let i = 0; i < 500; i++) {
    const name = "v1-" + i;
    const p = await step.do(
      name,
      { retries: { limit: 3, delay: "1 second", backoff: "exponential" }, timeout: "15 minutes" },
      async (ctx) => {
        try {
          const result = await tick(params);
          if (result.retry && (result.sleep ?? 0) <= 1000 && ctx.attempt === 1)
            throw new ErrorForRetry();
          if (result.status === "failed" || result.status === "uncertain")
            throw new NonRetryableError("Workflow requires review");
          return result;
        } catch (e) {
          if (isWorkflowsError(e) && !e.retryable) throw new NonRetryableError(e.code);
          throw e;
        }
      },
    );
    if (p.status === "completed" || p.status === "cancelled") return { status: p.status };
    if (p.event) {
      try {
        await step.waitForEvent(name + "-wait", {
          type: p.event,
          timeout: Math.max(1000, p.sleep ?? 1000),
        });
      } catch (e) {
        if (
          !(e instanceof Error) ||
          (!e.message.toLowerCase().includes("timeout") &&
            !e.message.toLowerCase().includes("timed out"))
        )
          throw e;
      }
    } else if (p.sleep && p.sleep > 0) {
      if (p.relative || !p.until) await step.sleep(name + "-delay", p.sleep);
      else await step.sleepUntil(name + "-until", p.until);
    }
  }
  throw new NonRetryableError("Workflow protocol step limit reached");
}
class ErrorForRetry extends Error {
  override readonly message = "Retry scheduled";
}
