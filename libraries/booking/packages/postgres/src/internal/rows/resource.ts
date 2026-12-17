import type { Resource } from "@makerkit/booking";
import {
  decodeInteger,
  decodeJsonObject,
  decodeNonDefaultSeatCount,
  decodeNullableString,
  decodeNullableTimestamp,
  decodeRecord,
  decodeString,
  decodeTimestamp,
} from "./scalars.ts";

/** Maps an explicitly projected resource row without trusting executor result types. */
export function decodeResource(value: unknown): Resource {
  const row = decodeRecord(value, "resource");
  const version = decodeInteger(row.version, "version", 1);

  const capacity = decodeNonDefaultSeatCount(row.capacity, "capacity");
  return {
    ...(capacity === undefined ? {} : { capacity }),
    version,
    id: decodeString(row.id, "id"),
    tenantId: decodeString(row.tenant_id, "tenant_id"),
    kind: decodeString(row.kind, "kind"),
    name: decodeString(row.name, "name"),
    defaultScheduleId: decodeNullableString(row.default_schedule_id, "default_schedule_id"),
    metadata: decodeJsonObject(row.metadata, "metadata"),
    archivedAt: decodeNullableTimestamp(row.archived_at, "archived_at"),
    createdAt: decodeTimestamp(row.created_at, "created_at"),
    updatedAt: decodeTimestamp(row.updated_at, "updated_at"),
  };
}
