import type { BookingAdapter } from "../../src/adapter.ts";

/** Minimal contract-v1 adapter: every read is empty and every command succeeds. */
export const fakeAdapter: BookingAdapter = {
  id: "fake",
  contractVersion: 1,
  capabilities: { joinTransaction: false },
  read: {
    resources: {
      get: async () => null,
      list: async () => ({ items: [], nextCursor: null }),
    },
    schedules: {
      get: async () => null,
      list: async () => ({ items: [], nextCursor: null }),
    },
    bookingTypes: {
      get: async () => null,
      list: async () => ({ items: [], nextCursor: null }),
    },
    bookings: {
      get: async () => null,
      list: async () => ({ items: [], nextCursor: null }),
      findBlocking: async () => ({ blocked: [] }),
    },
    events: { list: async () => ({ events: [] }) },
    idempotency: { find: async () => null },
  },
  execute: async () => ({ ok: true, replayed: false, bookingId: null, affected: 0 }),
  checkSchema: async () => ({ version: 1 }),
};
