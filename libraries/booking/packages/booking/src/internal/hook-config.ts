import type { BookingHooks } from "../hooks.ts";
import { snapshotInput, validationError } from "./validation.ts";

const beforeNames = [
  "booking.create",
  "booking.hold",
  "booking.confirm",
  "booking.approve",
  "booking.reject",
  "booking.cancel",
  "booking.reschedule",
];
const afterNames = [
  "booking.created",
  "booking.held",
  "booking.confirmed",
  "booking.cancelled",
  "booking.rescheduled",
  "booking.expired",
  "booking.approved",
  "booking.rejected",
];

export function snapshotHooks(hooks: unknown): BookingHooks | undefined {
  if (hooks === undefined) return undefined;
  const config = snapshotInput(hooks, ["hooks"]) as BookingHooks;
  for (const key of Object.keys(config)) {
    if (key !== "before" && key !== "after") {
      throw validationError("invalid_hook", key, ["hooks", key]);
    }
  }
  for (const [phase, names] of [
    ["before", beforeNames],
    ["after", afterNames],
  ] as const) {
    if (config[phase] === undefined) continue;
    const entries = snapshotInput(config[phase], ["hooks", phase]);
    for (const [name, callback] of Object.entries(entries)) {
      if (!names.includes(name) || typeof callback !== "function") {
        throw validationError("invalid_hook", name, ["hooks", phase, name]);
      }
    }
    Object.assign(config, { [phase]: entries });
  }
  return config;
}
