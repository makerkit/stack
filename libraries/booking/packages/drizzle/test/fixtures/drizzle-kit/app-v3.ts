import { pgTable, text } from "drizzle-orm/pg-core";

/** An application-only push adds another nullable column. */
export const notes = pgTable("us010_notes", {
  id: text("id").primaryKey(),
  label: text("label"),
  description: text("description"),
});

/** New tables after installation must still land in the application schema. */
export const labels = pgTable("us010_labels", {
  id: text("id").primaryKey(),
});
