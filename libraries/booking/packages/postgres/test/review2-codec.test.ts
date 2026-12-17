import type { BookingCommand } from "@makerkit/booking/adapter";
import { expect, it } from "vite-plus/test";
import { encodeCommand, decodeCommandResult } from "../src/internal/command-codec.ts";
import { insertOnlyCommands } from "./helpers/insert-only-commands.ts";

it("CC5: rejects impossible override dates before SQL for both schedule commands", () => {
  const upsert = insertOnlyCommands("s")[1]!;
  if (upsert.type !== "schedule.upsert") throw new Error("schedule fixture required");

  const overrides = [{ date: "2030-02-30", intervals: [] }];
  const commands: BookingCommand[] = [
    { ...upsert, schedule: { ...upsert.schedule, overrides } },
    {
      type: "schedule.setOverrides",
      updatedAt: "2030-02-01T00:00:00.123Z",
      tenantId: "a",
      scheduleId: "s",
      overrides,
    },
  ];
  for (const command of commands) {
    expect(() => encodeCommand(command)).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: expect.objectContaining({ reason: "invalid_date" }),
      }),
    );
  }
});

it("SV1: requires a valid resourceUpdatedAt when assigning a default", () => {
  const command = insertOnlyCommands("s")[1]!;
  expect(() =>
    encodeCommand({ ...command, resourceUpdatedAt: undefined } as unknown as BookingCommand),
  ).toThrowError(
    expect.objectContaining({ details: { reason: "command_invalid", value: "command" } }),
  );
});

it("CC3: rejects zero expectedVersion on setOverrides", () => {
  expect(() =>
    encodeCommand({
      type: "schedule.setOverrides",
      updatedAt: "2030-02-01T00:00:00.123Z",
      tenantId: "a",
      scheduleId: "s",
      overrides: [],
      expectedVersion: 0,
    } as BookingCommand),
  ).toThrowError(
    expect.objectContaining({ details: { reason: "command_invalid", value: "command" } }),
  );
});

it("SV3: decodes slug_taken", () => {
  expect(decodeCommandResult({ ok: false, reason: "slug_taken" })).toEqual({
    ok: false,
    reason: "slug_taken",
  });
});

it("CC6: rejects unknown event types before SQL", () => {
  const command = {
    type: "booking.setStatus",
    tenantId: "a",
    bookingId: "b",
    expectedVersion: 1,
    idempotency: null,
    status: "cancelled",
    blocking: false,
    cancellation: null,
    event: {
      id: "e",
      tenantId: "a",
      bookingId: "b",
      type: "future",
      at: "2030-01-01T00:00:00.000Z",
      payload: {},
    },
  } as unknown as BookingCommand;
  expect(() => encodeCommand(command)).toThrowError(
    expect.objectContaining({ details: { reason: "command_invalid", value: "command" } }),
  );
});
