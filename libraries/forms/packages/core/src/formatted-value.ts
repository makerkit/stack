export type StringFormat = "email" | "url" | "date" | "time";

export function isChronologicalFormat(value: unknown): value is "date" | "time" {
  return value === "date" || value === "time";
}

export function isStringFormat(value: unknown): value is StringFormat {
  return isChronologicalFormat(value) || value === "email" || value === "url";
}

function isDate(value: string): boolean {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value) || value.length !== 10) return false;

  const [year = 0, month = 0, day = 0] = value.split("-").map(Number);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;

  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= (days[month - 1] ?? 0);
}

function isEmail(value: string): boolean {
  if (value.length > 254) return false;

  const [local, domain, extra] = value.split("@");
  if (!local || !domain || extra !== undefined || local.length > 64) return false;

  const atom = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+$/i;
  if (!local.split(".").every((part) => atom.test(part))) return false;

  const labels = domain.split(".");
  return (
    labels.length >= 2 &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  );
}

export function isFormattedValue(format: StringFormat, value: string): boolean {
  if (/\s/.test(value)) return false;
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 32 || code === 127) return false;
  }

  switch (format) {
    case "date":
      return isDate(value);
    case "time":
      return value.length === 5 && /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(value);
    case "email":
      return isEmail(value);
    case "url":
      if (!/^https?:\/\/[^/?#]/i.test(value) || value.includes("\\")) return false;
      try {
        const url = new URL(value);
        return Boolean(url.hostname) && !url.username && !url.password;
      } catch {
        return false;
      }
  }
}
