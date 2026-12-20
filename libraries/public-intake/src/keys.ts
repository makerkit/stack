/**
 * The per-IP limiter key for a client address: `ip:<IPv4>`, or `ip:<first four groups>::/64`
 * for IPv6, since one subscriber usually holds a whole /64. `null`, an empty or an unparsable
 * address share `ip:unknown`, so a missing header is never an unlimited bypass.
 */
export function ipKey(address: string | null): string {
  const value = address?.trim() ?? "";
  if (value === "") {
    return "ip:unknown";
  }
  // IPv4, including the IPv4-mapped IPv6 form ::ffff:203.0.113.7
  if (value.includes(".")) {
    const v4 = value.slice(value.lastIndexOf(":") + 1);
    return IPV4.test(v4) ? `ip:${v4}` : "ip:unknown";
  }
  const groups = expandIpv6(value);
  return groups ? `ip:${groups.slice(0, 4).join(":")}::/64` : "ip:unknown";
}

/**
 * A limiter key `<prefix>:<sha256 hex of value>`, for values the limiter's storage shouldn't hold
 * as they are, such as an email address. Normalize the value first (trim, lowercase) when two
 * spellings should share a budget.
 */
export async function sha256Key(prefix: string, value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  let hex = "";
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return `${prefix}:${hex}`;
}

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const GROUP = /^[0-9a-f]{1,4}$/;

function expandIpv6(address: string): Array<string> | null {
  // drop a zone id (fe80::1%eth0); it names a local interface, not a network
  const bare = address.toLowerCase().split("%", 1)[0] ?? "";
  const halves = bare.split("::");
  if (halves.length > 2) {
    return null;
  }
  const [head = "", tail = ""] = halves;
  const left = head === "" ? [] : head.split(":");
  const right = tail === "" ? [] : tail.split(":");
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) {
    return null;
  }
  const groups = [...left, ...Array<string>(halves.length === 1 ? 0 : missing).fill("0"), ...right];
  if (!groups.every((group) => GROUP.test(group))) {
    return null;
  }
  return groups.map((group) => group.padStart(4, "0"));
}
