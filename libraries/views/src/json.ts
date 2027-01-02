import { invalid } from "./errors.ts";

const encoder = new TextEncoder();

function bad(): never {
  return invalid("reader", "json");
}

function quote(value: string) {
  if (!value.isWellFormed() || value.includes("\0")) bad();
  return JSON.stringify(value);
}

// PostgreSQL jsonb prints shorter keys first, then compares their UTF-8 bytes.
function keyOrder(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return a.length - b.length;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i]! - b[i]!;
  }
  return 0;
}

function render(value: unknown) {
  let nodes = 0;
  function visit(v: unknown, depth: number): string {
    if (++nodes > 100_000 || depth > 64) bad();
    if (v === null || typeof v === "boolean") return String(v);
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
    if (typeof v === "string") return quote(v);
    if (typeof v !== "object") return bad();
    const child = (key: string) => {
      const data = Object.getOwnPropertyDescriptor(v, key);
      if (!data?.enumerable || !("value" in data)) return bad();
      return visit(data.value, depth + 1);
    };
    if (Array.isArray(v)) {
      if (v.length > 100_000 - nodes) bad();
      return "[" + Array.from({ length: v.length }, (_, i) => child(String(i))).join(", ") + "]";
    }
    const prototype = Object.getPrototypeOf(v);
    if (prototype !== Object.prototype && prototype !== null) return bad();
    const keys = Object.keys(v);
    if (keys.length > 100_000 - nodes) bad();
    const entries = keys
      .map((key) => ({ key, bytes: encoder.encode(key) }))
      .sort((a, b) => keyOrder(a.bytes, b.bytes));
    return "{" + entries.map(({ key }) => quote(key) + ": " + child(key)).join(", ") + "}";
  }
  return visit(value, 0);
}

/** A column::text reader preserves the database representation, including JSON null and scales. */
export function compareJson(
  value: unknown,
  input: "text" | undefined,
  op: string,
  first: string,
): boolean {
  const raw = input === "text" ? value : render(value);
  if (typeof raw !== "string") return bad();
  const data: unknown = input === "text" ? JSON.parse(raw) : value;
  if (op === "isNull" || op === "notNull") return op === "notNull";
  if (op === "containsText") return raw.toLowerCase().includes(first.toLowerCase());
  if (Array.isArray(data)) return data.includes(first);
  if (data !== null && typeof data === "object") return Object.hasOwn(data, first);
  return data === first;
}
