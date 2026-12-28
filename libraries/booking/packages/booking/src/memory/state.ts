import type { ResourceBlock } from "../namespaces/blocks.ts";
import type {
  Booking,
  BookingEvent,
  Instant,
  BookingType,
  Resource,
  Schedule,
} from "@makerkit/booking-core";
import { BookingError } from "@makerkit/booking-core";
import { StagedMap } from "./staged-map.ts";
import type { RangeNode } from "./ranges.ts";
import type { BlockedRange, BookingCommand, IdempotencyRecord } from "../adapter.ts";

/** Private storage snapshot; tuple keys keep tenant and caller IDs unambiguous. */
export interface MemoryState {
  blocks: Map<string, ResourceBlock & { tenantId: string }>;
  blockingRanges: Map<string, RangeNode | undefined>;
  sharedRanges: Map<string, ReadonlyMap<string, BlockedRange>>;
  resources: Map<string, Resource>;
  schedules: Map<string, Schedule>;
  bookingTypes: Map<string, BookingType>;
  bookings: Map<string, Booking>;
  activeHolds: Map<string, ReadonlyMap<string, Instant>>;
  seriesMembers: Map<string, ReadonlyMap<number, string>>;
  roundRobinCursors: Map<string, string>;
  events: Map<string, BookingEvent>;
  claims: Map<string, IdempotencyRecord & { hashVersion: 1 }>;
}

/** Creates an empty, per-instance store. */
export function createState(): MemoryState {
  return {
    blocks: new Map(),
    blockingRanges: new Map(),
    sharedRanges: new Map(),
    resources: new Map(),
    schedules: new Map(),
    bookingTypes: new Map(),
    bookings: new Map(),
    activeHolds: new Map(),
    seriesMembers: new Map(),
    roundRobinCursors: new Map(),
    events: new Map(),
    claims: new Map(),
  };
}

/** Encodes tenant-local identities without delimiter collisions. */
export function key(...parts: string[]): string {
  return JSON.stringify(parts);
}

/** Sanitizes unexpected protocol and storage failures. */
export function adapterError(reason = "command_invalid"): BookingError {
  // Match PostgreSQL's sanitized errors exactly: its driver failures report "database".
  let value = "command";
  if (reason === "driver_error") value = "database";

  return new BookingError("ADAPTER_ERROR", "Memory adapter operation failed.", {
    details: { reason, value },
  });
}

/** Copies only maps a command can change; stored entities are replaced, never mutated. */
export function forkState(state: MemoryState, command: BookingCommand): MemoryState {
  const working = { ...state };
  if ("booking" in command && command.booking.seriesId !== undefined) {
    working.seriesMembers = new StagedMap(state.seriesMembers);
  }
  if (command.type === "booking.createRoundRobin") {
    working.roundRobinCursors = new StagedMap(state.roundRobinCursors);
  }
  if (
    ("booking" in command && command.holdTtlMinutes !== undefined) ||
    (command.type === "booking.setStatus" && command.holdAction !== undefined)
  ) {
    working.activeHolds = new Map(state.activeHolds);
  }
  switch (command.type) {
    case "resource.upsert":
      working.resources = new Map(state.resources);
      break;
    case "schedule.upsert":
      working.schedules = new Map(state.schedules);
      if (command.defaultForResourceId !== undefined) working.resources = new Map(state.resources);
      break;
    case "schedule.delete":
    case "schedule.setOverrides":
      working.schedules = new Map(state.schedules);
      break;
    case "bookingType.upsert":
      working.bookingTypes = new Map(state.bookingTypes);
      working.roundRobinCursors = new Map(state.roundRobinCursors);
      break;
    case "idempotency.purgeExpired":
      working.claims = new Map(state.claims);
      break;
    case "booking.createRoundRobin":
    case "booking.create":
    case "booking.reschedule":
    case "booking.setStatus":
      working.bookings = new StagedMap(state.bookings);
      working.blockingRanges = new StagedMap(state.blockingRanges);
      working.sharedRanges = new StagedMap(state.sharedRanges);
      working.events = new StagedMap(state.events);
      if (command.idempotency !== null) working.claims = new StagedMap(state.claims);
      break;
  }
  return working;
}

/** Publishes staged writes after every command check has succeeded. */
export function commitState(state: MemoryState): MemoryState {
  return {
    ...state,
    bookings: unwrap(state.bookings),
    seriesMembers: unwrap(state.seriesMembers),
    roundRobinCursors: unwrap(state.roundRobinCursors),
    events: unwrap(state.events),
    claims: unwrap(state.claims),
    blockingRanges: unwrap(state.blockingRanges),
    sharedRanges: unwrap(state.sharedRanges),
  };
}

function unwrap<K, V>(map: Map<K, V>): Map<K, V> {
  return map instanceof StagedMap ? map.commit() : map;
}

/** Isolates a composition once; immutable entities and range trees can be shared. */
export function snapshotState(state: MemoryState): MemoryState {
  return {
    blocks: new Map(state.blocks),
    resources: new Map(state.resources),
    schedules: new Map(state.schedules),
    bookingTypes: new Map(state.bookingTypes),
    bookings: new Map(state.bookings),
    activeHolds: new Map(state.activeHolds),
    seriesMembers: new Map(state.seriesMembers),
    roundRobinCursors: new Map(state.roundRobinCursors),
    events: new Map(state.events),
    claims: new Map(state.claims),
    blockingRanges: new Map(state.blockingRanges),
    sharedRanges: new Map(state.sharedRanges),
  };
}
