import { describe, expect, it } from "vite-plus/test";

import { ipKey, sha256Key } from "../src/index.ts";

describe("ipKey", () => {
  it("keys IPv4 by address and IPv6 by its /64", () => {
    expect(ipKey("203.0.113.7")).toBe("ip:203.0.113.7");
    expect(ipKey(" 203.0.113.7 ")).toBe("ip:203.0.113.7");
    expect(ipKey("::ffff:203.0.113.7")).toBe("ip:203.0.113.7");
    expect(ipKey("2001:db8:85a3::8a2e:370:7334")).toBe("ip:2001:0db8:85a3:0000::/64");
    expect(ipKey("2001:DB8:1:2:3:4:5:6")).toBe("ip:2001:0db8:0001:0002::/64");
    expect(ipKey("::1")).toBe("ip:0000:0000:0000:0000::/64");
    expect(ipKey("fe80::1%eth0")).toBe("ip:fe80:0000:0000:0000::/64");
  });

  it("gives one shared key to a missing or malformed address", () => {
    for (const address of [
      null,
      "",
      "  ",
      "not-an-ip",
      "999.1.1.1",
      "1::2::3",
      "1:2:3",
      "12345::",
    ]) {
      expect(ipKey(address)).toBe("ip:unknown");
    }
  });

  it("puts two addresses in one /64 in the same bucket", () => {
    expect(ipKey("2001:db8:0:1::a")).toBe(ipKey("2001:db8:0:1:ffff:ffff:ffff:ffff"));
    expect(ipKey("2001:db8:0:1::a")).not.toBe(ipKey("2001:db8:0:2::a"));
  });
});

describe("sha256Key", () => {
  it("prefixes the hex SHA-256 of the value", async () => {
    expect(await sha256Key("contact-email", "abc")).toBe(
      "contact-email:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});
