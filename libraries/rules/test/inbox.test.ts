import { test, expect } from "vite-plus/test";
import { inboxExample } from "../examples/inbox.ts";

test("Shared Inbox checks fresh permission, revision, skill and remaining agent slots in one transaction", async () => {
  const { harness, route, tickets } = await inboxExample();
  const { executor } = harness;
  try {
    expect(await route({ ticketRevision: 1 })).toBe("stale");
    expect(await route({ policyRevision: "draft" })).toBe("stale");
    expect(await route({ agentId: "sam" })).toBe("queue");
    expect(await route({ agentId: "alex" })).toBe("queue");
    await executor.query("UPDATE routing_staff SET can_assign=false", []);
    await expect(route({})).rejects.toMatchObject({ code: "NOT_FOUND" });
    await executor.query("UPDATE routing_staff SET can_assign=true", []);
    expect(await route({})).toBe("assigned");
    expect(await route({})).toBe("stale");
    expect(await route({ conversationId: "two", key: "assignment/2" })).toBe("queue");
    expect((await tickets.get({ actorId: "lead", conversationId: "one" }))?.assigneeId).toBe(
      "maya",
    );
    expect((await tickets.get({ actorId: "lead", conversationId: "two" }))?.assigneeId).toBeNull();
    expect(
      (
        await executor.query(
          "SELECT available FROM routing_agent WHERE id='maya' ORDER BY tenant_id",
          [],
        )
      ).rows,
    ).toEqual([{ available: 0 }, { available: 3 }]);
  } finally {
    await harness.close();
  }
}, 30000);
