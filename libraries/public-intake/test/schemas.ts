import type { StandardSchemaV1 } from "@standard-schema/spec";

type Validate<T> = StandardSchemaV1.Props<unknown, T>["validate"];

/** A Standard Schema from a validate function: what any schema library hands the guard. */
export function schema<T>(validate: Validate<T>): StandardSchemaV1<unknown, T> {
  return { "~standard": { version: 1, vendor: "test", validate } };
}

const fail = (message: string) => ({ issues: [{ message }] });

/** Accepts any value unchanged. */
export const anything = schema<unknown>((value) => ({ value }));

type StringFields<K extends string> = { [Key in K]: string };

function stringFields<K extends string>(
  value: unknown,
  keys: ReadonlyArray<K>,
  maxLength: number,
): StringFields<K> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const output: Partial<StringFields<K>> = {};
  for (const key of keys) {
    const field = record[key];
    if (typeof field !== "string" || field.length > maxLength) return null;
    output[key] = field;
  }
  return output as StringFields<K>;
}

/** An object of string fields that drops unknown keys silently, as a plain `z.object` does. */
export function strippingObject<const K extends string>(
  keys: ReadonlyArray<K>,
  maxLength = Infinity,
) {
  return schema<StringFields<K>>((value) => {
    const output = stringFields(value, keys, maxLength);
    return output ? { value: output } : fail("invalid object");
  });
}

/** An object of string fields that rejects unknown keys itself, as `z.strictObject` does. */
export function strictObject<const K extends string>(keys: ReadonlyArray<K>) {
  return schema<StringFields<K>>((value) => {
    const output = stringFields(value, keys, Infinity);
    const extra = Object.keys(value as object).some((key) => !keys.includes(key as K));
    return output && !extra ? { value: output } : fail("invalid object");
  });
}

/** An array whose items each pass `item`. */
export function arrayOf<T>(item: StandardSchemaV1<unknown, T>) {
  return schema<Array<T>>((value) => {
    if (!Array.isArray(value)) return fail("not an array");
    const output: Array<T> = [];
    for (const entry of value) {
      const result = item["~standard"].validate(entry);
      if ("then" in result || result.issues) return fail("invalid item");
      output.push(result.value);
    }
    return { value: output };
  });
}

/** A schema whose validation is asynchronous, which `parse` cannot use. */
export const asyncSchema = schema<unknown>(async (value) => ({ value }));
