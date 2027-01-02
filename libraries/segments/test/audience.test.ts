import { expect, test } from "vite-plus/test";
import { createAudience } from "../examples/audience/model.ts";
test("the issue respects a late opt-out and a holdout, and only a receipt proves delivery", async () => {
  const app = await createAudience();
  try {
    const initial = await app.state();
    expect(initial.workflowRuns).toBe(0);
    expect(initial.rows.find((r) => r.id === "subscriber-3")?.clicks).toBe(0);
    const action = { action: "interaction", subjectId: "subscriber-9" };
    await app.interact(action);
    const engaged = await app.interact(action);
    expect(engaged.workflowRuns).toBe(1);
    expect(engaged.rows.find((r) => r.id === action.subjectId)?.group).toBe("Engaged");
    const { campaign } = await app.interact({ action: "review" });
    expect(campaign?.excluded).toBeGreaterThan(0);
    await expect(app.interact({ action: "confirm", revision: "stale" })).rejects.toThrow();
    await app.interact({ action: "unsubscribe", subjectId: "subscriber-1" });
    const confirmed = await app.interact({ action: "confirm", revision: campaign!.revision });
    expect(confirmed.campaign).toMatchObject({
      accepted: campaign!.total - 1,
      delivered: 0,
      skipped: 1,
    });
    expect(
      confirmed.rows.find((r) => r.variant === "holdout" && r.group === "Engaged")?.message,
    ).toBeNull();
    expect(confirmed.rows.find((r) => r.id === "subscriber-2")?.message).toContain("Ciao Luca");
    expect(confirmed.rows.find((r) => r.id === "subscriber-1")?.message).toBeNull();
    const result = await app.interact({ action: "receipts" });
    expect(result.campaign?.delivered).toBe(confirmed.outstanding);
    expect(result.conversions).toBeGreaterThan(0);
    expect(result.conversions).toBe(result.attributed);
    await expect(
      app.interact({ action: "confirm", revision: campaign!.revision }),
    ).rejects.toThrow();
  } finally {
    await app.close();
  }
});

test("a resubscription must use the reviewed preference revision even when another tab changed it", async () => {
  const app = await createAudience();
  try {
    const subjectId = "subscriber-1";
    const preference = async (action: string, consentRevision?: number) => {
      const result = await app.interact({
        action,
        subjectId,
        ...(consentRevision === undefined ? {} : { consentRevision }),
      });
      return result.rows.find((reader) => reader.id === subjectId)!;
    };
    const first = await preference("unsubscribe");
    expect(first.allowed).toBe(false);
    await expect(preference("subscribe")).rejects.toThrow();
    const restored = await preference("subscribe", first.consentRevision);
    expect(restored.allowed).toBe(true);
    await expect(preference("subscribe", restored.consentRevision)).rejects.toThrow();
    const later = await preference("unsubscribe");
    await expect(preference("subscribe", first.consentRevision)).rejects.toThrow();
    expect((await app.state()).rows.find((r) => r.id === subjectId)).toMatchObject({
      allowed: false,
      consentRevision: later.consentRevision,
    });
  } finally {
    await app.close();
  }
});

test("approved copy, exclusions and exposure counts reflect the reviewed issue and current permission", async () => {
  const app = await createAudience();
  try {
    await app.interact({ action: "unsubscribe", subjectId: "subscriber-1" });
    const reviewed = await app.interact({ action: "review" });
    const first = reviewed.rows.find((row) => row.id === "subscriber-1")!;
    const second = reviewed.rows.find((row) => row.id === "subscriber-2")!;
    expect(first).toMatchObject({ exclusion: "OPT_OUT", preview: null });
    expect(second.preview).toContain("Ciao Luca");
    expect(second.message).toBeNull();
    expect(reviewed.experiment).toMatchObject({ exposures: 0, holdouts: 0, winner: null });
    const restored = await app.interact({
      action: "subscribe",
      subjectId: first.id,
      consentRevision: first.consentRevision,
    });
    expect(restored.rows.find((row) => row.id === first.id)).toMatchObject({
      allowed: true,
      exclusion: "OPT_OUT",
      preview: null,
    });
    await app.interact({ action: "unsubscribe", subjectId: "subscriber-5" });
    const sent = await app.interact({ action: "confirm", revision: reviewed.campaign!.revision });
    expect(sent.rows.find((row) => row.id === second.id)?.message).toBe(second.preview);
    expect(sent.rows.find((row) => row.id === first.id)?.message).toBeNull();
    expect(sent.rows.find((row) => row.id === "subscriber-5")).toMatchObject({
      delivery: "skipped",
      message: null,
    });
    expect(sent.rows.find((row) => row.id === "subscriber-7")).toMatchObject({
      exclusion: "HOLDOUT",
      message: null,
    });
    expect(sent.experiment).toMatchObject({
      exposures: sent.campaign!.accepted + 1,
      holdouts: 1,
      winner: null,
      decision: "running",
    });
    const result = await app.interact({ action: "receipts" });
    expect(result.rows.find((row) => row.id === second.id)?.delivery).toBe("delivered");
    expect(result.experiment.exposures).toBe(sent.experiment.exposures);
    expect(result.experiment.conversions).toBe(result.conversions);
  } finally {
    await app.close();
  }
});

test("a stale review with an empty audience can be retried after a new grant", async () => {
  const app = await createAudience();
  try {
    for (const row of (await app.state()).rows) {
      if (row.group === "Engaged" && row.variant !== "holdout")
        await app.interact({ action: "unsubscribe", subjectId: row.id });
    }
    await expect(app.interact({ action: "review" })).rejects.toThrow();
    const state = await app.state();
    expect(state.campaign).toBeNull();
    const reader = state.rows.find((row) => row.id === "subscriber-1")!;
    await app.interact({
      action: "subscribe",
      subjectId: reader.id,
      consentRevision: reader.consentRevision,
    });
    expect((await app.interact({ action: "review" })).campaign?.total).toBe(1);
  } finally {
    await app.close();
  }
});
