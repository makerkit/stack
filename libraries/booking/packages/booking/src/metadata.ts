import type { JsonObject } from "@makerkit/booking-core";
import type { StandardSchemaV1 } from "@standard-schema/spec";

/** Standard Schema validators; more entity keys may be added in future versions. */
export interface MetadataSchemas {
  booking?: StandardSchemaV1<JsonObject, JsonObject> | undefined;
}

/** Booking metadata accepted by the schema, or JSON when no schema is provided. */
export type BookingMetadataInput<S extends MetadataSchemas> = S extends {
  booking: infer Schema extends StandardSchemaV1<JsonObject, JsonObject>;
}
  ? StandardSchemaV1.InferInput<Schema>
  : JsonObject;

/** Booking metadata returned by the schema, or JSON when no schema is provided. */
export type BookingMetadataOutput<S extends MetadataSchemas> = S extends {
  booking: infer Schema extends StandardSchemaV1<JsonObject, JsonObject>;
}
  ? StandardSchemaV1.InferOutput<Schema>
  : JsonObject;
