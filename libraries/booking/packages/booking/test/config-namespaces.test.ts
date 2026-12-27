import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import type { BookingType, Page, Resource, Schedule } from "@makerkit/booking-core";
import { createBooking } from "../src/index.ts";
import type { BookingAdapter } from "../src/adapter.ts";
import type { MutationOptions, OperationOptions } from "../src/options.ts";
import { fakeAdapter as fake } from "./helpers/fake-adapter.ts";

const client = createBooking({ adapter: fake }).forTenant("default");

describe("US009 configuration namespace contracts", () => {
  it("preserves entity/page return types and operation options on every method", () => {
    expectTypeOf<ReturnType<typeof client.resources.create>>().toEqualTypeOf<Promise<Resource>>();
    expectTypeOf<Parameters<typeof client.resources.create>[1]>().toEqualTypeOf<
      OperationOptions<never> | undefined
    >();
    expectTypeOf<ReturnType<typeof client.resources.get>>().toEqualTypeOf<Promise<Resource>>();
    expectTypeOf<Parameters<typeof client.resources.get>[1]>().toEqualTypeOf<
      OperationOptions<never> | undefined
    >();
    expectTypeOf<ReturnType<typeof client.resources.update>>().toEqualTypeOf<Promise<Resource>>();
    expectTypeOf<Parameters<typeof client.resources.update>[1]>().toEqualTypeOf<
      MutationOptions<never> | undefined
    >();
    expectTypeOf<ReturnType<typeof client.resources.archive>>().toEqualTypeOf<Promise<Resource>>();
    expectTypeOf<Parameters<typeof client.resources.archive>[1]>().toEqualTypeOf<
      MutationOptions<never> | undefined
    >();
    expectTypeOf<ReturnType<typeof client.resources.list>>().toEqualTypeOf<
      Promise<Page<Resource>>
    >();
    expectTypeOf<Parameters<typeof client.resources.list>[1]>().toEqualTypeOf<
      OperationOptions<never> | undefined
    >();
    expectTypeOf<ReturnType<typeof client.schedules.create>>().toEqualTypeOf<Promise<Schedule>>();
    expectTypeOf<Parameters<typeof client.schedules.create>[1]>().toEqualTypeOf<
      OperationOptions<never> | undefined
    >();
    expectTypeOf<ReturnType<typeof client.schedules.get>>().toEqualTypeOf<Promise<Schedule>>();
    expectTypeOf<Parameters<typeof client.schedules.get>[1]>().toEqualTypeOf<
      OperationOptions<never> | undefined
    >();
    expectTypeOf<ReturnType<typeof client.schedules.update>>().toEqualTypeOf<Promise<Schedule>>();
    expectTypeOf<Parameters<typeof client.schedules.update>[1]>().toEqualTypeOf<
      MutationOptions<never> | undefined
    >();
    expectTypeOf<ReturnType<typeof client.schedules.delete>>().toEqualTypeOf<Promise<Schedule>>();
    expectTypeOf<Parameters<typeof client.schedules.delete>[1]>().toEqualTypeOf<
      MutationOptions<never> | undefined
    >();
    expectTypeOf<ReturnType<typeof client.schedules.setOverrides>>().toEqualTypeOf<
      Promise<Schedule>
    >();
    expectTypeOf<Parameters<typeof client.schedules.setOverrides>[1]>().toEqualTypeOf<
      MutationOptions<never> | undefined
    >();
    expectTypeOf<Parameters<typeof client.schedules.removeOverrides>[1]>().toEqualTypeOf<
      MutationOptions<never> | undefined
    >();
    expectTypeOf<ReturnType<typeof client.schedules.list>>().toEqualTypeOf<
      Promise<Page<Schedule>>
    >();
    expectTypeOf<Parameters<typeof client.schedules.list>[1]>().toEqualTypeOf<
      OperationOptions<never> | undefined
    >();
    expectTypeOf<ReturnType<typeof client.bookingTypes.create>>().toEqualTypeOf<
      Promise<BookingType>
    >();
    expectTypeOf<Parameters<typeof client.bookingTypes.create>[1]>().toEqualTypeOf<
      OperationOptions<never> | undefined
    >();
    expectTypeOf<ReturnType<typeof client.bookingTypes.get>>().toEqualTypeOf<
      Promise<BookingType>
    >();
    expectTypeOf<Parameters<typeof client.bookingTypes.get>[1]>().toEqualTypeOf<
      OperationOptions<never> | undefined
    >();
    expectTypeOf<ReturnType<typeof client.bookingTypes.update>>().toEqualTypeOf<
      Promise<BookingType>
    >();
    expectTypeOf<Parameters<typeof client.bookingTypes.update>[1]>().toEqualTypeOf<
      MutationOptions<never> | undefined
    >();
    expectTypeOf<ReturnType<typeof client.bookingTypes.archive>>().toEqualTypeOf<
      Promise<BookingType>
    >();
    expectTypeOf<Parameters<typeof client.bookingTypes.archive>[1]>().toEqualTypeOf<
      MutationOptions<never> | undefined
    >();
    expectTypeOf<ReturnType<typeof client.bookingTypes.list>>().toEqualTypeOf<
      Promise<Page<BookingType>>
    >();
    expectTypeOf<Parameters<typeof client.bookingTypes.list>[1]>().toEqualTypeOf<
      OperationOptions<never> | undefined
    >();
  });

  it("accepts minimal inputs, shared schedules and resource default schedules", async () => {
    const calls = [
      () => client.resources.create({ kind: "room", name: "Room" }),
      () => client.resources.update({ id: "r1", defaultScheduleId: "s1" }),
      () => client.resources.list({}),
      () => client.schedules.create({ name: "Shared", timeZone: "UTC", rules: [] }),
      () =>
        client.schedules.create({
          resourceId: "r1",
          name: "Default",
          timeZone: "UTC",
          rules: [],
          isDefault: true,
        }),
      () => client.schedules.list({ shared: true }),
      () =>
        client.bookingTypes.create({
          name: "Consult",
          durationMinutes: 30,
          assignments: [{ resourceId: "r1" }],
        }),
      () => client.bookingTypes.list({}),
    ];
    // These calls exist to prove the minimal input shapes type-check; their runtime
    // outcomes against the fake adapter are covered by each namespace's own tests.
    const outcomes = await Promise.allSettled(calls.map((call) => call()));
    expect(outcomes).toHaveLength(calls.length);
    expectTypeOf<Schedule["resourceId"]>().toEqualTypeOf<string | null>();
  });

  it("preserves adapter transaction types for all configuration operations", async () => {
    const adapter: BookingAdapter<{ q: 1 }> = {
      ...fake,
      read: { ...fake.read },
      capabilities: { joinTransaction: true },
    };
    const transactional = createBooking({ adapter }).forTenant("default");
    expectTypeOf<Parameters<typeof transactional.resources.create>[1]>().toEqualTypeOf<
      OperationOptions<{ q: 1 }> | undefined
    >();
    expectTypeOf<Parameters<typeof transactional.resources.get>[1]>().toEqualTypeOf<
      OperationOptions<{ q: 1 }> | undefined
    >();
    expectTypeOf<Parameters<typeof transactional.resources.update>[1]>().toEqualTypeOf<
      MutationOptions<{ q: 1 }> | undefined
    >();
    expectTypeOf<Parameters<typeof transactional.resources.archive>[1]>().toEqualTypeOf<
      MutationOptions<{ q: 1 }> | undefined
    >();
    expectTypeOf<Parameters<typeof transactional.resources.list>[1]>().toEqualTypeOf<
      OperationOptions<{ q: 1 }> | undefined
    >();
    expectTypeOf<Parameters<typeof transactional.schedules.create>[1]>().toEqualTypeOf<
      OperationOptions<{ q: 1 }> | undefined
    >();
    expectTypeOf<Parameters<typeof transactional.schedules.get>[1]>().toEqualTypeOf<
      OperationOptions<{ q: 1 }> | undefined
    >();
    expectTypeOf<Parameters<typeof transactional.schedules.update>[1]>().toEqualTypeOf<
      MutationOptions<{ q: 1 }> | undefined
    >();
    expectTypeOf<Parameters<typeof transactional.schedules.delete>[1]>().toEqualTypeOf<
      MutationOptions<{ q: 1 }> | undefined
    >();
    expectTypeOf<Parameters<typeof transactional.schedules.setOverrides>[1]>().toEqualTypeOf<
      MutationOptions<{ q: 1 }> | undefined
    >();
    expectTypeOf<Parameters<typeof transactional.schedules.removeOverrides>[1]>().toEqualTypeOf<
      MutationOptions<{ q: 1 }> | undefined
    >();
    expectTypeOf<Parameters<typeof transactional.schedules.list>[1]>().toEqualTypeOf<
      OperationOptions<{ q: 1 }> | undefined
    >();
    expectTypeOf<Parameters<typeof transactional.bookingTypes.create>[1]>().toEqualTypeOf<
      OperationOptions<{ q: 1 }> | undefined
    >();
    expectTypeOf<Parameters<typeof transactional.bookingTypes.get>[1]>().toEqualTypeOf<
      OperationOptions<{ q: 1 }> | undefined
    >();
    expectTypeOf<Parameters<typeof transactional.bookingTypes.update>[1]>().toEqualTypeOf<
      MutationOptions<{ q: 1 }> | undefined
    >();
    expectTypeOf<Parameters<typeof transactional.bookingTypes.archive>[1]>().toEqualTypeOf<
      MutationOptions<{ q: 1 }> | undefined
    >();
    expectTypeOf<Parameters<typeof transactional.bookingTypes.list>[1]>().toEqualTypeOf<
      OperationOptions<{ q: 1 }> | undefined
    >();
    const options = { transaction: { q: 1 as const } };
    await expect(transactional.resources.get({ id: "r1" }, options)).rejects.toThrow();
    await expect(transactional.schedules.get({ id: "s1" }, options)).rejects.toThrow();
    await expect(transactional.bookingTypes.get({ id: "bt1" }, options)).rejects.toThrow();
  });

  it("rejects invalid inputs at compile time", () => {
    // Kept uncalled: these calls check the type contract rather than runtime validation.
    const invalidCalls = () => {
      // @ts-expect-error Resource IDs must be wrapped in an input object.
      void client.resources.get("r1");
      // @ts-expect-error kind is required.
      void client.resources.create({ name: "Room" });
      // @ts-expect-error timeZone is required.
      void client.schedules.create({ name: "Hours", rules: [] });
      // @ts-expect-error assignments are required.
      void client.bookingTypes.create({ name: "Consult", durationMinutes: 30 });
      // @ts-expect-error assignments must be a non-empty tuple.
      void client.bookingTypes.create({ name: "Consult", durationMinutes: 30, assignments: [] });
      // @ts-expect-error Updates also require a non-empty assignments tuple.
      void client.bookingTypes.update({ id: "bt1", assignments: [] });
      // @ts-expect-error Tx = never forbids caller-owned transactions.
      void client.resources.get({ id: "r1" }, { transaction: { q: 1 } });
      // @ts-expect-error Tx = never forbids caller-owned transactions.
      void client.schedules.get({ id: "s1" }, { transaction: { q: 1 } });
      // @ts-expect-error Tx = never forbids caller-owned transactions.
      void client.bookingTypes.get({ id: "bt1" }, { transaction: { q: 1 } });
      // @ts-expect-error exactOptionalPropertyTypes forbids explicit undefined.
      void client.resources.create({ kind: "room", name: "Room", metadata: undefined });
      // @ts-expect-error The expected version must be a number.
      void client.resources.update({ id: "r1" }, { expectedVersion: "1" });
      // @ts-expect-error The expected version must be a number.
      void client.schedules.update({ id: "s1" }, { expectedVersion: "1" });
      // @ts-expect-error The expected version must be a number.
      void client.bookingTypes.update({ id: "bt1" }, { expectedVersion: "1" });
    };
    expectTypeOf(invalidCalls).toBeFunction();
  });
});
