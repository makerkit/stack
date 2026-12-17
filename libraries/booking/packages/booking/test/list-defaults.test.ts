import { expect, it } from "vite-plus/test";
import { createBooking } from "../src/index.ts";
import { memoryAdapter } from "../src/memory.ts";

it("list() without an argument failed at runtime: every list now defaults its input to {}", async () => {
  const client = createBooking({ adapter: memoryAdapter() }).forTenant("tenant");
  await client.resources.create({ id: "room", kind: "room", name: "Room" });

  const empty = { items: [], nextCursor: null };
  expect((await client.resources.list()).items.map(({ id }) => id)).toEqual(["room"]);
  expect(await client.schedules.list()).toEqual(empty);
  expect(await client.bookingTypes.list()).toEqual(empty);
  expect(await client.bookings.list()).toEqual(empty);
});
