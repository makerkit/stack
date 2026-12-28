import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { BookingError, createBooking } from "../src/index.ts";
import * as api from "../src/index.ts";
import type {
  BookingClient,
  BookingMetadataInput,
  BookingMetadataOutput,
  JsonObject,
  MutationOptions,
  OperationOptions,
} from "../src/index.ts";
import type { BookingAdapter } from "../src/adapter.ts";
import { fakeAdapter as fake } from "./helpers/fake-adapter.ts";

type ClientTypes<C> =
  C extends BookingClient<infer Tx, infer MIn, infer MOut>
    ? { transaction: Tx; input: MIn; output: MOut }
    : never;

type MetaInput = { dealId: string };
type MetaOutput = { dealId: string; createdBy: string };
const schema: StandardSchemaV1<MetaInput, MetaOutput> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: () => ({ value: { dealId: "deal-1", createdBy: "user-1" } }),
  },
};

describe("US008 tenant-scoped client and metadata inference", () => {
  it("defaults to the default tenant and exposes all tenant namespaces", () => {
    const client = createBooking({ adapter: fake }).forTenant("default");
    expect(client.tenantId).toBe("default");
    for (const namespace of [
      client.blocks,
      client.resources,
      client.schedules,
      client.bookingTypes,
      client.availability,
      client.bookings,
      client.maintenance,
    ]) {
      expect(typeof namespace).toBe("object");
      expect(namespace).not.toBeNull();
    }
    expectTypeOf<ClientTypes<typeof client>>().toEqualTypeOf<{
      transaction: never;
      input: JsonObject;
      output: JsonObject;
    }>();
  });

  it("honors the configured tenant and scopes independently (R5)", () => {
    const client = createBooking({ adapter: fake }).forTenant("configured");
    const scoped = client.forTenant("t1");
    expect(scoped.tenantId).toBe("t1");
    expect(client.tenantId).toBe("configured");
    expect(scoped).not.toBe(client);
    expect(scoped).toMatchObject({
      resources: {},
      schedules: {},
      bookingTypes: {},
      availability: {},
      bookings: {},
      maintenance: {},
    });
    expect(scoped.forTenant("t2").tenantId).toBe("t2");
    expect(() => createBooking({ adapter: fake }).forTenant("")).toThrow(BookingError);
  });

  it("rejects transaction calls on adapters without composition support", async () => {
    const client = createBooking({ adapter: fake }).forTenant("default");
    await expect(
      client.transaction(async (scoped) => ({ tenantId: scoped.tenantId })),
    ).rejects.toHaveProperty("code", "VALIDATION_FAILED");
  });

  it("refuses a mismatched adapter contract major (ADR-0009)", () => {
    const incompatible = { ...fake, contractVersion: 2 } as unknown as BookingAdapter;
    expect(() => createBooking({ adapter: incompatible }).forTenant("default")).toThrow(
      BookingError,
    );
    expect(() => createBooking({ adapter: incompatible }).forTenant("default")).toThrow(
      expect.objectContaining({ code: "ADAPTER_ERROR" }),
    );
  });

  it("exports an explicit consumer API without engine internals", () => {
    expect(new BookingError("ADAPTER_ERROR", "test").code).toBe("ADAPTER_ERROR");
    expect(Object.keys(api).sort()).toEqual([
      "BOOKING_EVENT_TYPES",
      "BOOKING_STATUSES",
      "BookingError",
      "ERROR_CODES",
      "createBooking",
      "isBookingError",
      "isBookingStatus",
    ]);
  });

  it("preserves distinct schema input and output metadata types (EC006)", () => {
    const client = createBooking({ adapter: fake, metadata: { booking: schema } }).forTenant(
      "default",
    );
    expectTypeOf<ClientTypes<typeof client>["input"]>().toEqualTypeOf<MetaInput>();
    expectTypeOf<ClientTypes<typeof client>["output"]>().toEqualTypeOf<MetaOutput>();
    expectTypeOf(client.forTenant("typed")).toEqualTypeOf<
      BookingClient<never, MetaInput, MetaOutput>
    >();
    expectTypeOf<BookingMetadataInput<{ booking: typeof schema }>>().toEqualTypeOf<MetaInput>();
    expectTypeOf<BookingMetadataOutput<{ booking: typeof schema }>>().toEqualTypeOf<MetaOutput>();
  });

  it("falls back to JsonObject for absent and explicitly undefined schemas (EC006)", () => {
    const absent = createBooking({ adapter: fake, metadata: {} }).forTenant("default");
    const explicit = createBooking({ adapter: fake, metadata: { booking: undefined } }).forTenant(
      "default",
    );
    expectTypeOf<ClientTypes<typeof absent>["input"]>().toEqualTypeOf<JsonObject>();
    expectTypeOf<ClientTypes<typeof absent>["output"]>().toEqualTypeOf<JsonObject>();
    expectTypeOf<ClientTypes<typeof explicit>["input"]>().toEqualTypeOf<JsonObject>();
    expectTypeOf<ClientTypes<typeof explicit>["output"]>().toEqualTypeOf<JsonObject>();
  });

  it("infers Tx from the adapter and rejects unsupported transactions (EC007)", async () => {
    const adapter: BookingAdapter<{ q: 1 }> = {
      ...fake,
      read: { ...fake.read },
      capabilities: { joinTransaction: true },
    };
    const client = createBooking({ adapter, metadata: { booking: schema } }).forTenant("default");
    expectTypeOf<ClientTypes<typeof client>>().toEqualTypeOf<{
      transaction: { q: 1 };
      input: MetaInput;
      output: MetaOutput;
    }>();
    expectTypeOf(client.forTenant("t1")).toEqualTypeOf<
      BookingClient<{ q: 1 }, MetaInput, MetaOutput>
    >();
    await expect(
      client.transaction(async () => ({ ok: true }), { transaction: { q: 1 } }),
    ).rejects.toHaveProperty("code", "VALIDATION_FAILED");
    const options: OperationOptions = {};
    // @ts-expect-error Tx = never rejects caller-owned transactions.
    const invalid: OperationOptions<never> = { transaction: { q: 1 } };
    // @ts-expect-error exactOptionalPropertyTypes also rejects explicit undefined.
    const undefinedTransaction: OperationOptions<never> = { transaction: undefined };
    const mutation: MutationOptions<{ q: 1 }> = { transaction: { q: 1 }, expectedVersion: 2 };
    expect(options).toEqual({});
    expect(invalid.transaction).toEqual({ q: 1 });
    expect(undefinedTransaction.transaction).toBeUndefined();
    expect(mutation.expectedVersion).toBe(2);
  });
});
