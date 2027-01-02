import { createTestDatabase, fakeClock, type TestDatabase } from "@makerkit/stack-kit/testing";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { createEvents } from "@makerkit/events";
import { migrations, postgresEventsStore } from "@makerkit/events/postgres";
import {
  createProfiles,
  profileMigrations,
  type ProfileWrite,
  type ProfilesService,
} from "@makerkit/events/profiles";

let db: TestDatabase;
let profiles: ProfilesService;
const clock = fakeClock();
const anon: ProfileWrite = {
  subjectId: "device",
  kind: "anonymous",
  traitsVersion: 1,
  traits: { path: "docs" },
  identifiers: [{ namespace: "device", value: "session-1" }],
  expectedRevision: 0,
};
const contact: ProfileWrite = {
  subjectId: "contact",
  kind: "identified",
  traitsVersion: 1,
  traits: { region: "A" },
  identifiers: [{ namespace: "user", value: "id-1" }],
  expectedRevision: 0,
};

beforeAll(async () => {
  db = await createTestDatabase({ migrations: [migrations, profileMigrations] });
  await db.executor.query("create table checks(tenant_id text, operation text)", []);
  profiles = createProfiles({
    executor: db.executor,
    clock,
    reconcile: async (change) => {
      await change.tx.query("insert into checks values ($1,$2)", [
        change.tenantId,
        change.operation,
      ]);
      if (change.tenantId === "denied" && change.operation === "merge") return "deny";
      return "allow";
    },
  });
});
afterAll(async () => {
  await db?.close();
});

test("identifiers deduplicate within the brand and never transfer silently on collision", async () => {
  const first = profiles.forTenant("tenant").forBrand("first");
  const other = profiles.forTenant("tenant").forBrand("second");
  const third = profiles.forTenant("other").forBrand("first");
  await first.save({ ...contact, identifiers: [...contact.identifiers, ...contact.identifiers] });
  await expect(first.save({ ...contact, subjectId: "other" })).rejects.toMatchObject({
    code: "IDENTITY_CONFLICT",
  });
  expect(await first.get("other")).toBeNull();
  expect(await first.resolve(contact.identifiers[0]!)).toMatchObject({
    subjectId: "contact",
    identifiers: contact.identifiers,
  });
  expect(await other.resolve(contact.identifiers[0]!)).toBeNull();
  expect(await third.resolve(contact.identifiers[0]!)).toBeNull();
  expect(await other.save(contact)).toMatchObject({ status: "saved" });
  expect(await third.save(contact)).toMatchObject({ status: "saved" });
  await expect(
    first.save({ ...contact, expectedRevision: 1, kind: "anonymous" }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
});

test("anonymous activity resolves to the surviving contact, preserving target traits across repeated merges", async () => {
  const scoped = profiles.forTenant("merge").forBrand("product");
  const events = createEvents({
    store: postgresEventsStore(db.executor),
    definitions: { view: { 1: (data) => data } },
  }).forTenant("merge");
  await events.ingest(
    [
      {
        subjectId: "device",
        eventId: "view",
        source: "web",
        type: "view",
        version: 1,
        occurredAt: clock.now(),
        data: {},
      },
    ],
    { mode: "backfill" },
  );
  await scoped.save(anon);
  await scoped.save(contact);
  const merge = { sourceId: "device", targetId: "contact", sourceRevision: 1, targetRevision: 1 };
  expect(await scoped.merge({ ...merge, targetRevision: 2 })).toEqual({ status: "stale" });
  expect(await scoped.merge(merge)).toMatchObject({
    status: "merged",
    profile: { subjectIds: ["contact", "device"], revision: 2, traits: contact.traits },
  });
  expect(await scoped.resolve(anon.identifiers[0]!)).toEqual(await scoped.get("contact"));
  expect((await scoped.get("device"))?.subjectId).toBe("contact");
  expect((await events.list()).items[0]?.subjectId).toBe("device");
  expect(await scoped.history({ subjectId: "device" })).toEqual([]);
  expect(await scoped.save({ ...anon, expectedRevision: 1 })).toEqual({ status: "unavailable" });
  await scoped.save({ ...contact, subjectId: "primary", identifiers: [] });
  await scoped.merge({
    sourceId: "contact",
    targetId: "primary",
    sourceRevision: 2,
    targetRevision: 1,
  });
  expect((await scoped.get("device"))?.subjectIds).toEqual(["contact", "device", "primary"]);
  expect(await scoped.erase({ subjectId: "primary", expectedRevision: 1 })).toEqual({
    status: "stale",
  });
  expect(await scoped.erase({ subjectId: "primary", expectedRevision: 2 })).toEqual({
    status: "erased",
  });
  expect(await scoped.resolve(anon.identifiers[0]!)).toBeNull();
  expect(await scoped.get("device")).toBeNull();
  expect(await scoped.save(anon)).toEqual({ status: "stale" });
  expect(await scoped.history({ subjectId: "primary" })).toEqual([]);
});

test("host suppression refusal rolls back alias changes and host side effects inside an outer transaction", async () => {
  const scope = profiles.forTenant("denied").forBrand("brand");
  await scope.save(anon);
  await scope.save(contact);
  await db.executor.transaction(async (tx) => {
    await expect(
      scope
        .inTransaction(tx)
        .merge({ sourceId: "device", targetId: "contact", sourceRevision: 1, targetRevision: 1 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await scope.inTransaction(tx).get("device"))?.subjectId).toBe("device");
  });
  expect(
    (
      await db.executor.query(
        "select * from checks where tenant_id='denied' and operation='merge'",
        [],
      )
    ).rows,
  ).toEqual([]);
});

test("superseded trait versions can be pruned without deleting identified contacts", async () => {
  const scope = profiles.forTenant("history").forBrand("brand");
  await scope.save(anon);
  await scope.save(contact);
  clock.advance(5000);
  await scope.save({ ...contact, expectedRevision: 1, traitsVersion: 2, traits: { region: "B" } });
  expect(await scope.save({ ...contact, expectedRevision: 1 })).toEqual({ status: "stale" });
  expect(await scope.history({ subjectId: "contact" })).toMatchObject([
    { revision: 2, version: 2, traits: { region: "B" } },
    { revision: 1, version: 1, traits: { region: "A" } },
  ]);
  const before = clock.now();
  expect(await scope.expireAnonymous({ before })).toEqual({ status: "done", removed: 1 });
  expect(await scope.expireHistory({ before })).toEqual({ status: "done", removed: 1 });
  expect(await scope.get("device")).toBeNull();
  expect(await scope.get("contact")).toMatchObject({ traits: { region: "B" } });
  expect(await scope.history({ subjectId: "contact", beforeRevision: 2 })).toEqual([]);
});

test("sibling profile reads wait for a denied savepoint to roll back", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const client = createProfiles({
    executor: db.executor,
    async reconcile() {
      entered.resolve();
      await release.promise;
      return "deny";
    },
  })
    .forTenant("private")
    .forBrand("product");
  await db.executor.transaction(async (tx) => {
    const scoped = client.inTransaction(tx);
    const writing = expect(scoped.save(anon)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await entered.promise;
    const reading = scoped.get(anon.subjectId);
    release.resolve();
    await writing;
    expect(await reading).toBeNull();
  });
});

test("anonymous expiry uses the time after reconciliation for both creation and update", async () => {
  const delayed = fakeClock();
  const client = createProfiles({
    executor: db.executor,
    clock: delayed,
    async reconcile({ operation }) {
      if (operation === "save") delayed.advance(120_000);
      return "allow";
    },
  })
    .forTenant("delayed")
    .forBrand("product");
  const created = await client.save(anon);
  const first = delayed.now();
  const updated = await client.save({ ...anon, expectedRevision: 1 });
  const second = delayed.now();
  expect(await client.expireAnonymous({ before: new Date(+second - 10_000) })).toEqual({
    status: "done",
    removed: 0,
  });
  expect(created).toMatchObject({ status: "saved", profile: { updatedAt: first } });
  expect(updated).toMatchObject({ status: "saved", profile: { updatedAt: second } });
  expect(await client.history({ subjectId: anon.subjectId })).toMatchObject([
    { recordedAt: second },
    { recordedAt: first },
  ]);
});

test("all bound profile reads observe a concurrent save only after its identifiers and history agree", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const client = createProfiles({
    executor: db.executor,
    async reconcile() {
      entered.resolve();
      await release.promise;
      return "allow";
    },
  })
    .forTenant("published")
    .forBrand("product");
  await db.executor.transaction(async (tx) => {
    const scoped = client.inTransaction(tx);
    const writing = scoped.save(anon);
    await entered.promise;
    const reading = Promise.all([
      scoped.get(anon.subjectId),
      scoped.resolve(anon.identifiers[0]!),
      scoped.history({ subjectId: anon.subjectId }),
    ]);
    release.resolve();
    expect(await writing).toMatchObject({ status: "saved" });
    const [profile, resolved, history] = await reading;
    expect(profile).toMatchObject({ identifiers: anon.identifiers, revision: 1 });
    expect(resolved).toEqual(profile);
    expect(history).toMatchObject([{ revision: 1, traits: anon.traits }]);
  });
});
