import { expect, test } from "vite-plus/test";
import { sameEventRevision, type BusinessEvent } from "@makerkit/events";

const event: BusinessEvent = {
  tenantId: "workspace",
  source: "web",
  eventId: "1",
  subjectId: "contact",
  type: "page.viewed",
  version: 1,
  revision: 1,
  mode: "live",
  occurredAt: new Date(0),
  ingestedAt: new Date(1),
  data: { paths: ["home", "guides"], context: { a: null, b: true } },
};

test("same revision requires all identity, type, version, timestamp, mode and ordered collection fields", () => {
  expect(
    sameEventRevision(event, {
      ...structuredClone(event),
      data: { context: { b: true, a: null }, paths: ["home", "guides"] },
    }),
  ).toBe(true);
  for (const patch of [
    { tenantId: "other" },
    { source: "other" },
    { eventId: "2" },
    { subjectId: "other" },
    { type: "other" },
    { version: 2 },
    { mode: "backfill" },
    { revision: 2, mode: "correction" },
    { occurredAt: new Date(2) },
    { ingestedAt: new Date(2) },
    { data: { ...event.data, paths: ["guides", "home"] } },
  ] as const) {
    expect(sameEventRevision(event, { ...event, ...patch } as BusinessEvent)).toBe(false);
  }
  const corrected = { ...event, revision: 2, mode: "correction" as const };
  expect(sameEventRevision(corrected, { ...corrected, revision: 3 })).toBe(false);
});

test("malformed revisions always raise a bounded typed input error", () => {
  const cycle: { child?: typeof event.data } = {};
  cycle.child = cycle;
  for (const patch of [
    { data: cycle },
    { data: { date: new Date() } },
    { data: [] },
    { data: { a: "x".repeat(16385) } },
    { version: 0 },
    { revision: 2 },
    { mode: "wrong" },
    { tenantId: "" },
    { occurredAt: new Date(NaN) },
    { ingestedAt: new Date(1).toISOString() },
  ]) {
    const malformed = { ...event, ...patch } as BusinessEvent;
    expect(() => sameEventRevision(malformed, malformed)).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
  }
});
