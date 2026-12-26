/** Driver-dependent scalar values must be decoded before becoming domain entities. */
type Timestamp = unknown;
type Json = unknown;
type Identity = { tenant_id: string; id: string };
type Timestamps = { created_at: Timestamp; updated_at: Timestamp };

/** Private SQL schema, matching shipped migrations; catalogs and migration ledger are separate. */
export interface Database {
  resource_blocks: Identity & {
    resource_id: string;
    starts_at: Timestamp;
    ends_at: Timestamp;
    cancelled_at: Timestamp;
    reason: string | null;
  };
  resources: Identity &
    Timestamps & {
      version: number;
      kind: string;
      name: string;
      default_schedule_id: string | null;
      capacity: number;
      metadata: Json;
      archived_at: Timestamp;
    };
  schedules: Identity &
    Timestamps & {
      version: number;
      resource_id: string | null;
      name: string;
      time_zone: string;
    };
  schedule_rules: Identity & {
    schedule_id: string;
    weekday: number;
    start_minute: number;
    end_minute: number;
  };
  schedule_overrides: Identity & {
    schedule_id: string;
    date: unknown;
    start_minute: number | null;
    end_minute: number | null;
    mode: string;
  };
  booking_types: Identity &
    Timestamps & {
      version: number;
      slug: string | null;
      name: string;
      duration_minutes: number;
      slot_interval_minutes: number | null;
      buffer_before_minutes: number;
      buffer_after_minutes: number;
      min_notice_minutes: number;
      booking_window: Json;
      metadata: Json;
      archived_at: Timestamp;
    };
  booking_type_assignments: {
    tenant_id: string;
    booking_type_id: string;
    resource_id: string;
    schedule_id: string | null;
  };
  bookings: Identity &
    Timestamps & {
      booking_type_id: string;
      series_id: string | null;
      series_index: number | null;
      approval_required: boolean;
      status: string;
      starts_at: Timestamp;
      ends_at: Timestamp;
      version: number;
      metadata: Json;
      cancelled_at: Timestamp;
      hold_expires_at: Timestamp;
      cancellation_reason: string | null;
    };
  allocations: Identity & {
    booking_id: string;
    resource_id: string;
    starts_at: Timestamp;
    ends_at: Timestamp;
    blocked_starts_at: Timestamp;
    blocked_ends_at: Timestamp;
    blocking: boolean;
    seats: number;
    capacity_mode: string;
  };
  attendees: Identity & {
    ordinal: number;
    booking_id: string;
    name: string | null;
    email: string | null;
    time_zone: string | null;
    external_id: string | null;
    role: string;
    metadata: Json;
  };
  booking_events: Identity & {
    booking_id: string;
    type: string;
    payload: Json;
    occurred_at: Timestamp;
  };
  idempotency_keys: {
    tenant_id: string;
    scope: string;
    key: string;
    request_hash: string;
    hash_version: number;
    booking_id: string | null;
    block_id: string | null;
    created_at: Timestamp;
    expires_at: Timestamp;
  };
}
