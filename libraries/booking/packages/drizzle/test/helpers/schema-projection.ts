import { SQL } from "drizzle-orm";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import type { ForeignKey, IndexedColumn, PgTable } from "drizzle-orm/pg-core";

type Projection = Record<string, string | boolean | null>;
type SnapshotRow = {
  table: string;
  name: string;
  type: string;
  not_null: boolean;
  default: string | null;
  definition: string;
};

const dialect = new PgDialect();

/** SQL-owned objects deliberately absent from the read-only Drizzle metadata. */
export const sqlOnlyObjects = {
  extensions: ["btree_gist"],
  constraints: ["allocations.allocations_no_overlap", "resource_blocks.resource_blocks_no_overlap"],
  indexes: [
    "allocations.allocations_no_overlap",
    "allocations.allocations_shared_overlap_idx",
    "bookings.bookings_overlap_idx",
    "resource_blocks.resource_blocks_no_overlap",
  ],
  tables: ["booking_events_pending"],
  functions: ["assign_event_position", "execute_command", "flush_booking_event"],
  // Catalog flags, collations, grants and function bodies have no table-metadata counterpart.
};

/** Parses the reviewed line-oriented snapshot without PostgreSQL test imports. */
export function parseSchemaSnapshot(source: string): Record<string, SnapshotRow[]> {
  const sections: Record<string, SnapshotRow[]> = {};
  let rows: SnapshotRow[] | undefined;

  for (const line of source.split("\n")) {
    if (line.trim() === "") continue;

    if (line.startsWith("[")) {
      rows = [];
      sections[line.slice(1, -1)] = rows;
      continue;
    }

    if (rows === undefined) throw new Error("Snapshot row has no section");

    rows.push(JSON.parse(line) as SnapshotRow);
  }

  return sections;
}

function findExpressionGroup(tokens: string[], opening: number, end: number) {
  let closing = opening + 1;
  let depth = 1;
  let booleanGroup = false;
  let comparisonGroup = false;

  for (; closing < end; closing++) {
    const token = tokens[closing]!;
    if (token === "(") depth++;
    if (token === ")") depth--;
    if (depth === 0) break;
    if (depth !== 1) continue;

    if (token === "and" || token === "or") booleanGroup = true;
    if (["=", ">", "<", ">=", "<=", "is", "~"].includes(token)) comparisonGroup = true;
  }

  return { closing, booleanGroup, comparisonGroup };
}

// PostgreSQL adds comparison parentheses and text casts when deparsing checks.
// Preserve boolean grouping, function calls, literals and operator order.
function normalizeExpression(source: string): string {
  const tokens =
    source.match(/'(?:''|[^'])*'|"[^"]+"|[a-zA-Z_][\w.]*|\d+|::|>=|<=|<>|!=|[^\s]/g) ?? [];
  const normalized = tokens.map((token) => {
    if (token.startsWith("'")) return token;

    if (token.startsWith('"')) return token.slice(1, -1);

    return token.toLowerCase();
  });

  function render(start: number, end: number): string {
    const parts: string[] = [];

    for (let position = start; position < end; position++) {
      const token = normalized[position]!;
      if (
        token === "::" &&
        normalized[position + 1] === "text" &&
        normalized[position - 1]?.startsWith("'")
      ) {
        position++;
        continue;
      }

      if (token !== "(") {
        parts.push(token);
        continue;
      }

      const { closing, booleanGroup, comparisonGroup } = findExpressionGroup(
        normalized,
        position,
        end,
      );

      const previous = normalized[position - 1];
      const functionCall =
        previous !== undefined &&
        /^[a-z_]\w*$/.test(previous) &&
        !["check", "and", "or", "where"].includes(previous);
      const wholeExpression = position === start && closing === end - 1;
      const content = render(position + 1, closing);
      const wrapper = previous === "check" || previous === "where";
      const redundant = wholeExpression || wrapper || (comparisonGroup && !booleanGroup);
      const keepParentheses = functionCall || !redundant;
      parts.push(keepParentheses ? `(${content})` : content);
      position = closing;
    }

    return parts.join(" ");
  }

  return render(0, normalized.length);
}

function renderSql(value: SQL): string {
  return dialect.sqlToQuery(value).sql;
}

function normalizeDefault(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (value instanceof SQL) return normalizeExpression(renderSql(value));
  if (typeof value === "string") return normalizeExpression(`'${value.replaceAll("'", "''")}'`);

  if (typeof value === "number" || typeof value === "boolean") return String(value);

  throw new Error("Unsupported Drizzle column default");
}

function projectConstraint(
  projection: Projection,
  table: string,
  name: string,
  definition: string,
) {
  projection[`${table}.constraint.${name}`] = normalizeExpression(definition);
}

function projectIndex(projection: Projection, table: string, name: string, definition: string) {
  projection[`${table}.index.${name}`] = normalizeExpression(definition);
}

/** Projects all representable fields of the authoritative SQL snapshot. */
export function projectSnapshot(sections: Record<string, SnapshotRow[]>): Projection {
  const projection: Projection = {};

  for (const row of sections.tables ?? []) {
    if (sqlOnlyObjects.tables.includes(row.table)) continue;
    projection[`${row.table}.table`] = true;
    projection[`${row.table}.schema`] = "__BOOKING_SCHEMA__";
  }

  for (const row of sections.columns ?? []) {
    if (sqlOnlyObjects.tables.includes(row.table)) continue;
    const path = `${row.table}.column.${row.name}`;
    projection[`${path}.type`] = row.type;
    projection[`${path}.notNull`] = row.not_null;
    projection[`${path}.default`] = row.default === null ? null : normalizeExpression(row.default);
  }

  for (const row of sections.constraints ?? []) {
    if (sqlOnlyObjects.tables.includes(row.table)) continue;
    if (sqlOnlyObjects.constraints.includes(`${row.table}.${row.name}`)) continue;

    projectConstraint(projection, row.table, row.name, row.definition);
  }

  for (const row of sections.indexes ?? []) {
    if (sqlOnlyObjects.tables.includes(row.table)) continue;
    if (sqlOnlyObjects.indexes.includes(`${row.table}.${row.name}`)) continue;

    projectIndex(
      projection,
      row.table,
      row.name,
      row.definition.replaceAll("__BOOKING_SCHEMA__.", ""),
    );
  }

  return projection;
}

function renderIndexColumn(
  column: Partial<IndexedColumn | SQL>,
  render: (value: SQL) => string,
): string {
  if (column instanceof SQL) return render(column);
  if (!("name" in column) || column.name === undefined) {
    throw new Error("Unsupported Drizzle index column");
  }

  let definition = column.name;
  const options = column.indexConfig;
  if (options?.opClass !== undefined) definition += ` ${options.opClass}`;
  if (options?.order === "desc") definition += " DESC";

  const defaultNulls = options?.order === "desc" ? "first" : "last";
  if (options?.nulls !== undefined && options.nulls !== defaultNulls) {
    definition += ` NULLS ${options.nulls}`;
  }

  return definition;
}

function renderForeignKey(foreignKey: ForeignKey, schemaName: string): string {
  const reference = foreignKey.reference();
  const columns = reference.columns.map((column) => column.name).join(", ");
  const foreignColumns = reference.foreignColumns.map((column) => column.name).join(", ");
  const foreignTable = getTableConfig(reference.foreignTable);
  const foreignSchema =
    foreignTable.schema === schemaName ? "__BOOKING_SCHEMA__" : (foreignTable.schema ?? "public");
  let definition = `FOREIGN KEY (${columns}) REFERENCES ${foreignSchema}.${foreignTable.name}(${foreignColumns})`;

  if (foreignKey.onDelete !== undefined && foreignKey.onDelete !== "no action") {
    definition += ` ON DELETE ${foreignKey.onDelete}`;
  }
  if (foreignKey.onUpdate !== undefined && foreignKey.onUpdate !== "no action") {
    definition += ` ON UPDATE ${foreignKey.onUpdate}`;
  }
  return definition;
}

function projectTable(projection: Projection, table: PgTable, schemaName: string) {
  const config = getTableConfig(table);
  const name = config.name;
  const stripQualification = (value: SQL) =>
    renderSql(value).replaceAll(`"${config.schema}"."${name}".`, "");
  projection[`${name}.table`] = true;
  projection[`${name}.schema`] =
    config.schema === schemaName ? "__BOOKING_SCHEMA__" : (config.schema ?? "public");

  for (const column of config.columns) {
    const path = `${name}.column.${column.name}`;
    projection[`${path}.type`] = column.getSQLType();
    projection[`${path}.notNull`] = column.notNull;
    projection[`${path}.default`] = normalizeDefault(column.default);
  }

  function projectKey(keyName: string, kind: string, columns: string[]) {
    const columnList = columns.join(", ");
    projectConstraint(projection, name, keyName, `${kind} (${columnList})`);
    projectIndex(
      projection,
      name,
      keyName,
      `CREATE UNIQUE INDEX ${keyName} ON ${name} USING btree (${columnList})`,
    );
  }

  for (const key of config.primaryKeys) {
    projectKey(
      key.getName(),
      "PRIMARY KEY",
      key.columns.map((column) => column.name),
    );
  }

  for (const key of config.uniqueConstraints) {
    projectKey(
      key.getName()!,
      "UNIQUE",
      key.columns.map((column) => column.name),
    );
  }

  for (const foreignKey of config.foreignKeys) {
    projectConstraint(
      projection,
      name,
      foreignKey.getName(),
      renderForeignKey(foreignKey, schemaName),
    );
  }

  for (const check of config.checks) {
    projectConstraint(projection, name, check.name, `CHECK (${stripQualification(check.value)})`);
  }

  for (const index of config.indexes) {
    const definition = index.config;
    const columns = definition.columns
      .map((column) => renderIndexColumn(column, stripQualification))
      .join(", ");
    const unique = definition.unique ? "UNIQUE " : "";
    const predicate =
      definition.where === undefined ? "" : ` WHERE ${stripQualification(definition.where)}`;
    projectIndex(
      projection,
      name,
      definition.name!,
      `CREATE ${unique}INDEX ${definition.name} ON ${name} USING ${definition.method} (${columns})${predicate}`,
    );
  }
}

/** Inspects table objects exclusively through public Drizzle metadata APIs. */
export function projectDrizzleSchema(tables: PgTable[], schemaName = "booking"): Projection {
  const projection: Projection = {};

  for (const table of tables) projectTable(projection, table, schemaName);

  return projection;
}

/** Reports table/column/object paths instead of an opaque snapshot mismatch. */
export function compareSchemaProjections(expected: Projection, actual: Projection): string[] {
  const paths = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  const differences: string[] = [];

  for (const path of [...paths].sort()) {
    if (expected[path] === actual[path]) continue;

    differences.push(
      `${path}: expected ${JSON.stringify(expected[path])}, received ${JSON.stringify(actual[path])}`,
    );
  }

  return differences;
}
