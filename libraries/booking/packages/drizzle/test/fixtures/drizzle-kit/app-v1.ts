import { pgTable, text } from "drizzle-orm/pg-core";

/** Application-owned table: this module alone is a drizzle-kit generation input. */
export const notes = pgTable("us010_notes", {
  id: text("id").primaryKey(),
});
