import { expect, it } from "vite-plus/test";
import { migrations } from "../src/migrations.ts";

it("includes the cursor and overlap indexes in the version 1 installation", () => {
  const [initial] = migrations.migrations;
  expect(initial).toMatchObject({ version: 1, name: "0001_init.sql" });
  for (const index of [
    "resources_page_idx",
    "schedules_page_idx",
    "booking_types_page_idx",
    "bookings_page_idx",
    "bookings_overlap_idx",
  ]) {
    expect(initial?.sql).toContain(`CREATE INDEX ${index}`);
  }
});
