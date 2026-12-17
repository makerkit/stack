import type { CustomFieldExtension, JsonValue } from "./custom.ts";

function domain(
  id: string,
  parse: (input: JsonValue) => number | string | undefined,
): CustomFieldExtension {
  return Object.freeze({
    id,
    version: 1,
    validateConfig: (config: JsonValue) => config === null,
    normalize: ({ value }: { value: JsonValue }) => {
      const normalized = parse(value);
      if (normalized === undefined) return { ok: false, reason: "invalid_format" } as const;
      return { ok: true, value: normalized } as const;
    },
  });
}

function code(length: number) {
  return (input: JsonValue) => {
    if (typeof input !== "string") return undefined;
    const text = input.trim();
    return text.length === length && /^[A-Za-z]+$/.test(text) ? text.toUpperCase() : undefined;
  };
}

/** Opt-in syntax checks. Country and currency codes do not check membership in a live registry. */
export const domainFields: readonly CustomFieldExtension[] = Object.freeze([
  domain("country_code", code(2)),
  domain("currency_code", code(3)),
  domain("phone_e164", (input) => {
    if (typeof input !== "string") return undefined;
    const phone = input.replace(/[ ()-]/g, "");
    return /^\+[1-9][0-9]{1,14}$/.test(phone) ? phone : undefined;
  }),
  domain("percentage", (input) =>
    typeof input === "number" && input >= 0 && input <= 100 ? input : undefined,
  ),
]);
