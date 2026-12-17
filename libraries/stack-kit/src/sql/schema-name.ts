import { StackError } from "../index.ts";

const schemaPattern = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const reservedSchema = /^(?:pg_|information_schema$|public$)/i;

function invalidSchema(path: string, reason: string): StackError<"INVALID_SCHEMA"> {
  return new StackError("INVALID_SCHEMA", "Invalid PostgreSQL schema name.", {
    details: { path, reason },
  });
}

/**
 * Validates the PostgreSQL schema a consumer chose for a library, falling back to the
 * library's default when `name` is `undefined`.
 *
 * Names must match `^[A-Za-z_][A-Za-z0-9_]{0,62}$`. Case is preserved because callers
 * always double-quote the name. `public`, `information_schema` and `pg_*` are rejected in
 * any case, so a library never shares a system or default schema.
 *
 * @throws `StackError` with code `INVALID_SCHEMA` and details `{ path, reason }`.
 */
export function validateSchemaName(name: unknown, defaultName: string): string {
  return validateSchemaNameAt(name, defaultName, "schema");
}

/** Internal: {@link validateSchemaName} reporting `path` in the error details. */
export function validateSchemaNameAt(name: unknown, defaultName: string, path: string): string {
  const value = name === undefined ? defaultName : name;
  if (typeof value !== "string") throw invalidSchema(path, "not_string");
  if (!schemaPattern.test(value)) throw invalidSchema(path, "malformed");
  if (reservedSchema.test(value)) throw invalidSchema(path, "reserved");
  return value;
}

/** Internal: the double-quoted form of a name that passed {@link validateSchemaName}. */
export function quoteSchema(schema: string): string {
  return `"${schema}"`;
}
