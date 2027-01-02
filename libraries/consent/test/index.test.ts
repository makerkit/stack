import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { PGlite } from "@electric-sql/pglite";
import { fromPGlite } from "@makerkit/stack-kit/sql/pglite";
import { createPostgresConsent, isConsentError } from "@makerkit/consent";

const db = new PGlite();
const executor = fromPGlite(db);
const options = { executor, schema: "TeamChoices" };
const consent = createPostgresConsent(options);
const legacy = createPostgresConsent({ ...options, mode: "suppression-only" });
const target = {
  tenantId: "one",
  workspaceId: "team",
  brandId: "store",
  senderId: "main",
  channel: "email",
  purpose: "offers",
  listId: "summer",
};
const evidence = (n: number, time = n) => ({
  eventId: `event-${n}`,
  evidenceId: `proof-${n}`,
  occurredAt: new Date(1735689600000 + time),
});

beforeAll(async () => {
  expect((await consent.migrate()).version).toBe(1);
  expect((await consent.migrate()).applied).toEqual([]);
});
afterAll(() => db.close());

test("an exact grant cannot cross any axis and a broad opt-out dominates narrower grants", async () => {
  const address = { ...target, subjectId: "scope" };
  expect((await consent.check(address)).reason).toBe("missing");
  const grant = { ...address, ...evidence(1), action: "subscribe", expectedRevision: 0 } as const;
  expect(await consent.record(grant)).toEqual({ status: "recorded", revision: 1 });
  expect(await consent.check(address)).toEqual({
    allowed: true,
    reason: "subscribed",
    revision: 1,
  });
  for (const axis of Object.keys(address)) {
    expect((await consent.check({ ...address, [axis]: "different" })).allowed).toBe(false);
  }
  const team = { tenantId: address.tenantId, subjectId: address.subjectId, workspaceId: "team" };
  await consent.record({ ...team, ...evidence(2), action: "unsubscribe" });
  expect((await consent.check(address)).reason).toBe("unsubscribed");
  expect((await legacy.check({ ...address, workspaceId: "other" })).allowed).toBe(true);
  expect(
    (
      await consent.record({
        ...address,
        ...evidence(3),
        action: "resubscribe",
        expectedRevision: 2,
      })
    ).status,
  ).toBe("refused");
  expect(
    (await consent.record({ ...team, ...evidence(4), action: "resubscribe", expectedRevision: 1 }))
      .status,
  ).toBe("stale");
  await consent.record({ ...team, ...evidence(5), action: "resubscribe", expectedRevision: 2 });
  expect((await consent.check(address)).allowed).toBe(true);
  await consent.record({ ...address, ...evidence(6), action: "unsubscribe" });
  expect((await consent.record({ ...grant, ...evidence(7), expectedRevision: 4 })).status).toBe(
    "refused",
  );
  expect((await consent.check(address)).allowed).toBe(false);
});

test("legacy global and brand-specific complaints coexist independently of subscriptions", async () => {
  const who = { tenantId: "one", subjectId: "scope2" };
  const address = { ...target, ...who };
  expect((await legacy.check(address)).allowed).toBe(true);
  await consent.record({ ...who, brandId: target.brandId, ...evidence(1), action: "suppress" });
  await consent.record({ ...who, ...evidence(2), action: "suppress" });
  await consent.record({ ...address, ...evidence(3), action: "subscribe", expectedRevision: 2 });
  const other = { ...address, brandId: "different" };
  expect((await legacy.check(other)).reason).toBe("suppressed");
  expect((await legacy.check({ ...other, tenantId: "different" })).allowed).toBe(true);
  await consent.record({ ...who, ...evidence(4), action: "release", expectedRevision: 3 });
  expect((await legacy.check(other)).allowed).toBe(true);
  expect((await consent.check(address)).reason).toBe("suppressed");
});

test("late receipt evidence survives, a tie favors denial and conflicting replays fail", async () => {
  const who = { tenantId: "one", subjectId: "receipt" };
  const block = { ...who, ...evidence(1), action: "suppress" } as const;
  await consent.record(block);
  await consent.record({ ...who, ...evidence(2, 7), action: "release", expectedRevision: 1 });
  expect(await consent.record({ ...block, ...evidence(3, 6) })).toEqual({
    status: "historical",
    revision: 3,
  });
  expect((await legacy.check({ ...target, ...who })).allowed).toBe(true);
  expect(await consent.record(block)).toEqual({ status: "duplicate", revision: 3 });
  await expect(consent.record({ ...block, evidenceId: "new" })).rejects.toMatchObject({
    code: "EVENT_CONFLICT",
  });
  await consent.record({ ...block, ...evidence(4, 7) });
  expect((await legacy.check({ ...target, ...who })).reason).toBe("suppressed");
  const entries = await consent.history({ ...who, afterRevision: 2, limit: 1 });
  expect(entries).toEqual([
    expect.objectContaining({
      ...evidence(3, 6),
      current: false,
      effective: false,
      recordedAt: expect.any(Date),
    }),
  ]);
  expect(
    (await consent.history({ ...who, currentOnly: true })).map((entry) => entry.revision),
  ).toEqual([4]);
});

test("joined writes and erasure roll back with the host, erasure blocks late replay", async () => {
  const who = { tenantId: "one", subjectId: "gone" };
  const receipt = { ...who, ...evidence(1), action: "suppress" } as const;
  const sibling = { ...receipt, tenantId: "two" };
  await consent.record(sibling);
  await expect(
    executor.transaction(async (tx) => {
      const joined = consent.inTransaction(tx);
      await joined.record(receipt);
      expect((await joined.check({ ...target, ...who })).reason).toBe("suppressed");
      throw new Error("undo");
    }),
  ).rejects.toThrow("undo");
  expect(await consent.history(who)).toEqual([]);
  await consent.record(receipt);
  await expect(
    executor.transaction(async (tx) => {
      await consent.inTransaction(tx).erase(who);
      throw new Error("undo");
    }),
  ).rejects.toThrow("undo");
  expect(await consent.history(who)).toHaveLength(1);
  expect(await consent.erase(who)).toEqual({ status: "erased", revision: 2 });
  expect(await consent.erase(who)).toEqual({ status: "erased", revision: 2 });
  expect((await consent.record(receipt)).status).toBe("erased");
  expect((await legacy.check({ ...target, ...who })).reason).toBe("erased");
  expect(await consent.history(who)).toEqual([]);
  expect(await consent.history({ ...who, tenantId: "two" })).toHaveLength(1);
});

test("malformed scopes cannot widen a grant, leak data or bypass transactional checks", async () => {
  const address = { ...target, subjectId: "malformed" };
  await expect(consent.check({ ...address, senderId: "" })).rejects.toMatchObject({
    code: "INVALID_INPUT",
  });
  await expect(
    consent.check({ ...address, brand: "oops" } as typeof address),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await expect(
    consent.record({ ...address, ...evidence(1), action: "suppress", occurredAt: new Date(NaN) }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await expect(
    consent.history({ tenantId: "one", subjectId: "a", limit: 201 }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  try {
    await consent.check({ ...address, subjectId: "sensitive\ninput" });
    expect.fail("accepted malformed ID");
  } catch (error) {
    expect(isConsentError(error, "INVALID_INPUT")).toBe(true);
    expect(JSON.stringify(error)).not.toContain("sensitive");
  }
  expect(() => consent.inTransaction(executor)).toThrow();
  await executor.transaction(async (tx) => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ", []);
    await expect(consent.inTransaction(tx).check(address)).rejects.toMatchObject({
      code: "UNSUPPORTED_ISOLATION",
    });
  });
});
