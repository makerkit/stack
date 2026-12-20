/**
 * The per-IP limiter key for a client address: `ip:<IPv4>`, or `ip:<first four groups>::/64`
 * for IPv6, since one subscriber usually holds a whole /64. An IPv4-mapped IPv6 address
 * (`::ffff:203.0.113.7`, also in hex) keys as its IPv4 address. A port or brackets, as some
 * proxies report them, are dropped. `null`, an empty or an unparsable address share
 * `ip:unknown`, so a missing header is never an unlimited bypass.
 *
 * A /64 is still a coarse bucket: a client holding a /48 can rotate through 65,536 of them.
 * Treat the per-IP limit as a flood brake, and key exact limits on verified values.
 */
export function ipKey(address: string | null): string {
  const value = stripPort(address?.trim() ?? "");
  if (value === "") {
    return "ip:unknown";
  }
  if (IPV4.test(value)) {
    return `ip:${value}`;
  }
  const groups = expandIpv6(value);
  if (!groups) {
    return "ip:unknown";
  }
  // ::ffff:a.b.c.d is an IPv4 client reaching a dual-stack socket
  if (groups.slice(0, 5).every((group) => group === "0000") && groups[5] === "ffff") {
    return `ip:${toIpv4(groups[6] ?? "", groups[7] ?? "")}`;
  }
  return `ip:${groups.slice(0, 4).join(":")}::/64`;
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

const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4 = new RegExp(`^(?:${OCTET}\\.){3}${OCTET}$`);
const GROUP = /^[0-9a-f]{1,4}$/;

/** `203.0.113.7:443` → `203.0.113.7`, `[2001:db8::1]:443` → `2001:db8::1`. */
function stripPort(value: string): string {
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(value);
  if (bracketed) {
    return bracketed[1] ?? "";
  }
  const v4WithPort = /^([\d.]+):\d{1,5}$/.exec(value);
  return v4WithPort ? (v4WithPort[1] ?? "") : value;
}

function expandIpv6(address: string): Array<string> | null {
  // drop a zone id (fe80::1%eth0); it names a local interface, not a network
  let bare = address.toLowerCase().split("%", 1)[0] ?? "";
  // an embedded IPv4 tail (::ffff:203.0.113.7) becomes its two hex groups
  const tail = /^(.*:)((?:\d{1,3}\.){3}\d{1,3})$/.exec(bare);
  if (tail) {
    const v4 = tail[2] ?? "";
    if (!IPV4.test(v4)) {
      return null;
    }
    const [a = 0, b = 0, c = 0, d = 0] = v4.split(".").map(Number);
    bare = `${tail[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = bare.split("::");
  if (halves.length > 2) {
    return null;
  }
  const [head = "", rest = ""] = halves;
  const left = head === "" ? [] : head.split(":");
  const right = rest === "" ? [] : rest.split(":");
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

function toIpv4(high: string, low: string): string {
  const h = Number.parseInt(high, 16);
  const l = Number.parseInt(low, 16);
  return [h >> 8, h & 0xff, l >> 8, l & 0xff].join(".");
}
