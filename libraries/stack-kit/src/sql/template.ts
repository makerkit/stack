import { invalidInput } from "./invalid-input.ts";

/** SQL text with `$1…$n` placeholders and the values bound to them. */
export interface SqlQuery {
  readonly text: string;
  readonly values: readonly unknown[];
}

// Recognizes fragments built by another loaded copy of this package.
const fragmentBrand = Symbol.for("@makerkit/stack-kit/SqlFragment");

/**
 * A composable piece of parameterized SQL, built with {@link sql}. Interpolating a fragment
 * into another splices its text and renumbers its placeholders; any other interpolated
 * value is bound as a parameter. Pass `fragment.text` and `fragment.values` to
 * `SqlExecutor.query`.
 */
export class SqlFragment implements SqlQuery {
  /** Literal SQL around the values: always one more segment than values. */
  readonly segments: readonly string[];
  /** Bound values, in placeholder order. */
  readonly values: readonly unknown[];

  /** Prefer the {@link sql} tag; this constructor does not validate its input. */
  constructor(segments: readonly string[], values: readonly unknown[]) {
    this.segments = segments;
    this.values = values;
    Object.defineProperty(this, fragmentBrand, { value: true });
  }

  /** The SQL text with `$1…$n` placeholders. */
  get text(): string {
    let text = this.segments[0] ?? "";
    for (let index = 1; index < this.segments.length; index++) {
      text += `$${index}${this.segments[index] ?? ""}`;
    }
    return text;
  }
}

/**
 * Recognizes a {@link SqlFragment}, including one built by another loaded copy of this
 * package, by its `Symbol.for` brand. `instanceof` fails across copies.
 */
export function isSqlFragment(value: unknown): value is SqlFragment {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { [fragmentBrand]?: unknown })[fragmentBrand] === true
  );
}

/**
 * Tagged template that builds parameterized SQL. Every interpolated value is bound as a
 * parameter, except nested {@link SqlFragment}s, which are spliced in. `undefined` is
 * rejected with `INVALID_INPUT` because drivers disagree on what it means; pass `null`.
 *
 * @example
 * ```ts
 * const where = sql`tenant_id = ${tenantId}`;
 * const query = sql`SELECT id FROM ${ident(schema, "approval")} WHERE ${where} LIMIT ${10}`;
 * await executor.query(query.text, query.values);
 * ```
 */
export function sql(strings: TemplateStringsArray, ...values: readonly unknown[]): SqlFragment {
  const builder = new FragmentBuilder(strings[0] ?? "");
  for (const [index, value] of values.entries()) {
    if (isSqlFragment(value)) {
      builder.splice(value);
    } else if (value === undefined) {
      throw invalidInput(`sql[${index}]`, "undefined_value");
    } else {
      builder.bind(value);
    }
    builder.appendText(strings[index + 1] ?? "");
  }
  return builder.build();
}

/** Accumulates segments and values while keeping one more segment than values. */
class FragmentBuilder {
  readonly #segments: string[];
  readonly #values: unknown[] = [];

  constructor(text: string) {
    this.#segments = [text];
  }

  appendText(text: string): void {
    this.#segments[this.#segments.length - 1] += text;
  }

  bind(value: unknown): void {
    this.#values.push(value);
    this.#segments.push("");
  }

  splice(fragment: SqlFragment): void {
    const [first = "", ...rest] = fragment.segments;
    this.appendText(first);
    this.#segments.push(...rest);
    this.#values.push(...fragment.values);
  }

  build(): SqlFragment {
    return new SqlFragment(this.#segments, this.#values);
  }
}

/**
 * Joins fragments with a separator fragment (default `, `). Returns an empty fragment for
 * an empty list.
 */
export function joinSql(
  fragments: readonly SqlFragment[],
  separator: SqlFragment = unsafeRawSql(", "),
): SqlFragment {
  const builder = new FragmentBuilder("");
  for (const [index, fragment] of fragments.entries()) {
    if (index > 0) builder.splice(separator);
    builder.splice(fragment);
  }
  return builder.build();
}

/**
 * Wraps trusted SQL text as a fragment without binding anything. Never pass input from
 * users or other untrusted sources: that is SQL injection.
 */
export function unsafeRawSql(text: string): SqlFragment {
  if (typeof text !== "string") throw invalidInput("text", "not_string");
  return new SqlFragment([text], []);
}

const utf8 = new TextEncoder();

/**
 * Quotes one identifier, or a dotted path such as `ident(schema, "table")`. Each part is
 * double-quoted with embedded quotes doubled, so case is preserved. Parts must be
 * non-empty, contain no NUL and fit PostgreSQL's 63-byte limit, which would otherwise
 * silently truncate them.
 */
export function ident(...parts: readonly string[]): SqlFragment {
  if (parts.length === 0) throw invalidInput("ident", "empty");
  const quoted = parts.map((part, index) => {
    if (typeof part !== "string" || part.length === 0) {
      throw invalidInput(`ident[${index}]`, "empty");
    }
    if (part.includes("\0")) throw invalidInput(`ident[${index}]`, "nul_character");
    if (utf8.encode(part).length > 63) throw invalidInput(`ident[${index}]`, "too_long");
    return `"${part.replaceAll('"', '""')}"`;
  });
  return unsafeRawSql(quoted.join("."));
}
