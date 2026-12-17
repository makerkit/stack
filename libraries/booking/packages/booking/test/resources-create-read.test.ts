import { BookingError } from "@makerkit/booking-core";
import { describe, expect, it, vi } from "vite-plus/test";
import type { CommandResult } from "../src/adapter.ts";
import { createBooking } from "../src/index.ts";
import { memoryAdapter } from "../src/memory.ts";
import type { MemoryTransaction } from "../src/memory.ts";
import type { CreateResourceInput, ListResourcesInput } from "../src/namespaces/resources.ts";
import type { OperationOptions } from "../src/options.ts";
import { fakeAdapter } from "./helpers/fake-adapter.ts";

const now = "2026-02-01T00:00:00.000Z";
const fields = { kind: "room", name: "Meeting room" };

function setup() {
  const adapter = memoryAdapter();
  const clock = vi.fn(() => new Date(now));
  const client = createBooking({ adapter, clock: { now: clock } }).forTenant("a");
  return { adapter, clock, client };
}

describe("US004 resource create/get/list (ADR-0007, ADR-0020; R3/R5/R6)", () => {
  it("creates caller IDs with persisted defaults/version and reads the clock once", async () => {
    const { client, clock, adapter } = setup();
    const execute = vi.spyOn(adapter, "execute");
    const created = await client.resources.create({ id: "r", ...fields });

    expect(created).toEqual({
      id: "r",
      tenantId: "a",
      ...fields,
      metadata: {},
      defaultScheduleId: null,
      archivedAt: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    expect(clock).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ type: "resource.upsert", tenantId: "a", expectedVersion: 0 }),
      undefined,
    );
    expect(await client.resources.get({ id: "r" })).toEqual(created);
    expect(clock).toHaveBeenCalledTimes(2);
  });

  it("uses default res UUIDv7 IDs and injected generators; supplied IDs bypass generation", async () => {
    const { client, adapter } = setup();
    const generated = await client.resources.create(fields);
    expect(generated.id).toMatch(/^res_[0-9a-f-]{14}7[0-9a-f-]{21}$/);

    const generateId = vi.fn((prefix: string) => `${prefix}_custom`);
    const custom = createBooking({
      adapter,
      generateId,
      clock: { now: () => new Date(now) },
    }).forTenant("default");
    expect((await custom.resources.create(fields)).id).toBe("res_custom");
    await custom.resources.create({ id: "supplied", ...fields });
    expect(generateId).toHaveBeenCalledExactlyOnceWith("res");
  });

  it("rejects concurrent duplicate IDs atomically and preserves the winner (DEC004/edge 7)", async () => {
    const { client } = setup();
    const results = await Promise.allSettled(
      ["First", "Second"].map((name) => client.resources.create({ id: "same", ...fields, name })),
    );
    const winners = results.filter((result) => result.status === "fulfilled");
    const losers = results.filter((result) => result.status === "rejected");
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]?.reason).toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "entity_exists", path: ["id"] },
    });
    expect(await client.resources.get({ id: "same" })).toEqual(winners[0]?.value);
    expect((await client.resources.get({ id: "same" })).version).toBe(1);
  });

  it("isolates tenants and ignores tenant fields supplied in JS input", async () => {
    const { client } = setup();
    const input = { id: "shared", ...fields, tenantId: "intruder" };
    await client.resources.create(input);
    const other = client.forTenant("b");
    await expect(other.resources.get({ id: "shared" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(await other.resources.list({})).toEqual({ items: [], nextCursor: null });
    await other.resources.create({ id: "shared", ...fields, name: "Other" });
    expect((await client.resources.get(input)).tenantId).toBe("a");
    expect((await other.resources.get(input)).name).toBe("Other");
  });

  it("lists in ID order with kind filtering and unchanged opaque cursors", async () => {
    const { client, adapter, clock } = setup();
    for (const id of ["c", "a", "b"]) {
      await client.resources.create({ id, ...fields });
    }
    await client.resources.create({ id: "d", ...fields, kind: "person" });
    const read = vi.spyOn(adapter.read.resources, "list");
    const first = await client.resources.list({ kind: "room", limit: 2 });
    expect(first.items.map((item) => item.id)).toEqual(["a", "b"]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await client.resources.list({
      kind: "room",
      limit: 2,
      cursor: first.nextCursor!,
    });
    expect(second.items.map((item) => item.id)).toEqual(["c"]);
    expect(second.nextCursor).toBeNull();
    await client.resources.list({});
    expect(read).toHaveBeenLastCalledWith({ tenantId: "a", limit: 50 }, undefined);
    expect(clock).toHaveBeenCalledTimes(7);
    await expect(
      client.resources.list({ kind: "person", cursor: first.nextCursor! }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
  });

  it("includes archived resources and preserves stored versions and metadata on reads", async () => {
    const { client, adapter } = setup();
    const created = await client.resources.create({
      id: "r",
      ...fields,
      metadata: { nested: [1] },
    });
    const { version, ...resource } = created;
    await adapter.execute({
      type: "resource.upsert",
      tenantId: "a",
      resource: { ...resource, archivedAt: now },
      expectedVersion: version,
    });
    const stored = await client.resources.get({ id: "r" });
    expect(stored).toMatchObject({ archivedAt: now, version: 2, metadata: { nested: [1] } });
    expect((await client.resources.list({})).items).toEqual([stored]);
    stored.name = "Mutated";
    const metadata = stored.metadata as { nested: number[] };
    metadata.nested.push(2);
    expect(await client.resources.get({ id: "r" })).toMatchObject({
      name: fields.name,
      metadata: { nested: [1] },
    });
  });

  it("passes the transaction to commands, hydration and reads and rolls back with the owner", async () => {
    const { adapter, client } = setup();
    await expect(
      adapter.transaction!(async (transaction) => {
        const options = { transaction };
        const created = await client.resources.create({ id: "tx", ...fields }, options);
        expect(await client.resources.get({ id: "tx" }, options)).toEqual(created);
        expect((await client.resources.list({}, options)).items).toEqual([created]);
        expect((await client.resources.list({})).items).toEqual([]);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    await expect(client.resources.get({ id: "tx" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it.each([
    null,
    [],
    { ...fields, kind: "" },
    { ...fields, name: 2 },
    { ...fields, id: "" },
    { ...fields, id: null },
    { ...fields, metadata: { invalid: undefined } },
  ])("rejects malformed create input before dispatch: %j", async (input) => {
    const { client, adapter } = setup();
    const execute = vi.spyOn(adapter, "execute");
    await expect(client.resources.create(input as CreateResourceInput)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([0, 101, 1.5, NaN, Infinity, "2", null])(
    "rejects invalid list limits: %s",
    async (limit) => {
      const { client } = setup();
      await expect(client.resources.list({ limit } as ListResourcesInput)).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reason: "invalid_limit", path: ["limit"] },
      });
    },
  );

  it("validates get/list fields and options and rejects unsupported transactions", async () => {
    const { client } = setup();
    await expect(client.resources.get({ id: "" })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await expect(client.resources.list({ kind: "" })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await expect(client.resources.list({ cursor: "" })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await expect(
      client.resources.list({}, null as unknown as OperationOptions<MemoryTransaction>),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });

    const unsupported = createBooking({
      adapter: fakeAdapter,
      clock: { now: () => new Date(now) },
    }).forTenant("default");
    await expect(
      unsupported.resources.list({}, { transaction: {} } as OperationOptions<never>),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "transaction_unsupported" },
    });
    expect(await unsupported.resources.list({}, {})).toEqual({ items: [], nextCursor: null });
  });

  it("rejects invalid clock and generated IDs before writing", async () => {
    const { adapter } = setup();
    const execute = vi.spyOn(adapter, "execute");
    const badClock = createBooking({ adapter, clock: { now: () => new Date(NaN) } }).forTenant(
      "default",
    );
    await expect(badClock.resources.create(fields)).rejects.toMatchObject({
      details: { reason: "invalid_clock" },
    });
    const badId = createBooking({
      adapter,
      clock: { now: () => new Date(now) },
      generateId: () => "",
    }).forTenant("default");
    await expect(badId.resources.create(fields)).rejects.toMatchObject({
      details: { reason: "invalid_generated_id" },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { ok: false, reason: "unknown" },
    { ok: false, reason: "conflict" },
    { ok: "yes" },
    { ok: true, replayed: true, bookingId: null, affected: 1 },
    { ok: true, replayed: false, bookingId: "unexpected", affected: 1 },
    { ok: true, replayed: false, bookingId: null, affected: 0 },
    { ok: true, replayed: false, bookingId: null, affected: 1 },
  ])("rejects malformed command results and missing hydration: %j", async (result) => {
    const adapter = { ...fakeAdapter, execute: async () => result as CommandResult };
    const client = createBooking({ adapter, clock: { now: () => new Date(now) } }).forTenant(
      "default",
    );
    await expect(client.resources.create({ id: "r", ...fields })).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
      details: { reason: "command_result_invalid" },
    });
  });

  it("maps not_found and preserves branded adapter errors", async () => {
    const { adapter, client } = setup();
    const execute = vi.spyOn(adapter, "execute");
    execute.mockResolvedValueOnce({ ok: false, reason: "not_found" });
    await expect(client.resources.create(fields)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const failure = new BookingError("SCHEMA_OUTDATED", "Upgrade required");
    execute.mockRejectedValueOnce(failure);
    await expect(client.resources.create(fields)).rejects.toBe(failure);
  });

  it("detaches caller metadata before persistence", async () => {
    const { client } = setup();
    const metadata = { values: [1] };
    const created = await client.resources.create({ id: "r", ...fields, metadata });
    metadata.values.push(2);
    created.metadata = {};
    expect((await client.resources.get({ id: "r" })).metadata).toEqual({ values: [1] });
    const page = await client.resources.list({});
    page.items[0]!.name = "Mutated";
    expect((await client.resources.get({ id: "r" })).name).toBe(fields.name);
  });
});
