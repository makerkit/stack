import { createPostgresConsent } from "@makerkit/consent";
import { fromPGlite } from "@makerkit/stack-kit/sql/pglite";
import { PGlite } from "@electric-sql/pglite";

const db = new PGlite();
try {
  const executor = fromPGlite(db);
  const consent = createPostgresConsent({ executor });
  await consent.migrate();
  const owner = { tenantId: "store", subjectId: "person-431" };
  const offer = {
    ...owner,
    brandId: "tools",
    channel: "email",
    purpose: "marketing",
    listId: "news",
  };
  const grant = await consent.record({
    ...offer,
    action: "subscribe",
    expectedRevision: 0,
    eventId: "signup",
    evidenceId: "confirmation-1",
    occurredAt: new Date("2026-12-01T10:00Z"),
  });
  if (grant.status !== "recorded") throw new Error("Expected a fresh grant.");
  const check = () => executor.transaction((tx) => consent.inTransaction(tx).check(offer));
  console.log("At claim", await check());
  await consent.record({
    ...owner,
    brandId: "tools",
    action: "unsubscribe",
    eventId: "stop",
    evidenceId: "request-2",
    occurredAt: new Date("2026-12-01T10:01Z"),
  });
  console.log("At submission", await check());
} finally {
  await db.close();
}
