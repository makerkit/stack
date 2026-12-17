import { pgTable, text } from "drizzle-orm/pg-core";

/** A later application migration adds a nullable column. */
export const notes = pgTable("us010_notes", {
  id: text("id").primaryKey(),
  label: text("label"),
});
