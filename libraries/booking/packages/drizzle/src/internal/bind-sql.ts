import { BookingError } from "@makerkit/booking";
import { sql } from "drizzle-orm";
import type { SQL, SQLChunk } from "drizzle-orm";

function invalidBinding(): never {
  throw new BookingError("ADAPTER_ERROR", "Compiled SQL binding is invalid.", {
    details: { reason: "sql_binding_invalid", value: "query" },
  });
}

function isPrimitive(value: unknown): boolean {
  if (value === null || value === undefined) return true;

  const type = typeof value;

  return type === "string" || type === "number" || type === "boolean" || type === "bigint";
}

function ownDataValues(value: object): unknown[] {
  const values: unknown[] = [];

  // Inspect data descriptors so getters cannot throw or change a value after validation.
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);

    if (typeof key === "symbol" || descriptor === undefined || !("value" in descriptor)) {
      invalidBinding();
    }

    values.push(descriptor.value);
  }

  return values;
}

function validateJson(value: unknown, ancestors: Set<object>): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (typeof value !== "object" || value === null) invalidBinding();
  if (ancestors.has(value)) invalidBinding();

  const prototype = Object.getPrototypeOf(value);
  const expectedPrototype = Array.isArray(value) ? Array.prototype : Object.prototype;

  if (prototype !== expectedPrototype) invalidBinding();

  ancestors.add(value);

  for (const item of ownDataValues(value)) {
    validateJson(item, ancestors);
  }

  ancestors.delete(value);
}

function validateParameters(parameters: unknown[]): void {
  try {
    for (const value of parameters) {
      if (isPrimitive(value)) continue;

      if (Array.isArray(value)) {
        if (Object.getPrototypeOf(value) !== Array.prototype) invalidBinding();

        for (const item of ownDataValues(value)) {
          if (!isPrimitive(item)) invalidBinding();
        }
      } else {
        validateJson(value, new Set());
      }
    }
  } catch {
    // Reflection on proxies and deeply nested input must also yield a bounded error.
    invalidBinding();
  }
}

function quotedEnd(text: string, start: number, quote: string): number {
  let position = start + 1;

  while (position < text.length) {
    if (quote === "'" && text[position] === "\\") {
      return invalidBinding();
    } else if (text[position] === quote) {
      if (text[position + 1] !== quote) return position + 1;

      position += 2;
    } else {
      position += 1;
    }
  }

  return invalidBinding();
}

function commentEnd(text: string, start: number): number {
  let depth = 1;
  let position = start + 2;

  while (position < text.length) {
    const pair = text.slice(position, position + 2);

    if (pair === "/*") {
      depth += 1;
      position += 2;
    } else if (pair === "*/") {
      depth -= 1;
      position += 2;

      if (depth === 0) return position;
    } else {
      position += 1;
    }
  }

  return invalidBinding();
}

function isIdentifierStart(character: string): boolean {
  return /[A-Za-z_\u0080-\uffff]/u.test(character);
}

function isIdentifierPart(character: string): boolean {
  return /[A-Za-z_0-9$\u0080-\uffff]/u.test(character);
}

function identifierEnd(text: string, start: number): number {
  let position = start + 1;

  // Dollar signs belong to unquoted identifiers, so foo$1 is not a parameter.
  while (position < text.length && isIdentifierPart(text[position]!)) position += 1;

  const identifier = text.slice(start, position);

  if ((identifier === "E" || identifier === "e") && text[position] === "'") {
    return invalidBinding();
  }

  return position;
}

function dollarQuotedEnd(text: string, start: number): number | undefined {
  const dollarQuote = /\$(?:[A-Za-z_\u0080-\uffff][A-Za-z_0-9\u0080-\uffff]*)?\$/uy;
  dollarQuote.lastIndex = start;
  const delimiter = dollarQuote.exec(text)?.[0];

  if (delimiter === undefined) return undefined;

  const end = text.indexOf(delimiter, start + delimiter.length);

  if (end === -1) invalidBinding();
  if (text.slice(start + delimiter.length, end).includes("\\")) invalidBinding();

  return end + delimiter.length;
}

function nonParameterEnd(text: string, start: number): number | undefined {
  const character = text[start]!;
  const pair = text.slice(start, start + 2);

  if (character === "'" || character === '"') {
    return quotedEnd(text, start, character);
  }

  if (pair === "--") {
    let position = start + 2;

    while (position < text.length && text[position] !== "\n" && text[position] !== "\r") {
      position += 1;
    }

    return position;
  }

  if (pair === "/*") return commentEnd(text, start);

  if (isIdentifierStart(character)) return identifierEnd(text, start);

  if (character === "$") return dollarQuotedEnd(text, start);

  return undefined;
}

/** Binds compiler-owned PostgreSQL placeholders without interpreting quoted SQL or values. */
export function bindCompiledSql(text: string, parameters: unknown[]): SQL {
  validateParameters(parameters);

  const chunks: SQLChunk[] = [];
  const used = new Set<number>();
  const placeholder = /\$[0-9]+/y;
  let position = 0;
  let fragmentStart = 0;

  while (position < text.length) {
    const end = nonParameterEnd(text, position);

    if (end !== undefined) {
      position = end;
      continue;
    }

    placeholder.lastIndex = position;
    const token = placeholder.exec(text)?.[0];

    if (token === undefined) {
      position += 1;
      continue;
    }

    const index = Number(token.slice(1));

    if (!Number.isSafeInteger(index) || index < 1 || index > parameters.length) {
      invalidBinding();
    }

    chunks.push(sql.raw(text.slice(fragmentStart, position)));
    chunks.push(sql.param(parameters[index - 1]));
    used.add(index);
    position += token.length;
    fragmentStart = position;
  }

  if (used.size !== parameters.length) invalidBinding();

  chunks.push(sql.raw(text.slice(fragmentStart)));

  return sql.join(chunks, sql.raw(""));
}
