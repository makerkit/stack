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
      "evil:203.0.113.7",
      "[]",
    ]) {
      expect(ipKey(address)).toBe("ip:unknown");
    }
  });

  it("puts two addresses in one /64 in the same bucket", () => {
    expect(ipKey("2001:db8:0:1::a")).toBe(ipKey("2001:db8:0:1:ffff:ffff:ffff:ffff"));
    expect(ipKey("2001:db8:0:1::a")).not.toBe(ipKey("2001:db8:0:2::a"));
  });
});

describe("ipKey from proxy spellings", () => {
  it("drops a port or brackets", () => {
    expect(ipKey("203.0.113.7:54321")).toBe("ip:203.0.113.7");
    expect(ipKey("[2001:db8::1]")).toBe("ip:2001:0db8:0000:0000::/64");
    expect(ipKey("[2001:db8::1]:443")).toBe("ip:2001:0db8:0000:0000::/64");
  });

  it("keys an IPv4-mapped address as its IPv4 address, in either spelling", () => {
    expect(ipKey("::ffff:cb00:7107")).toBe("ip:203.0.113.7");
    expect(ipKey("::ffff:cb00:7108")).toBe("ip:203.0.113.8");
    expect(ipKey("::FFFF:203.0.113.7")).toBe("ip:203.0.113.7");
    expect(ipKey("::1")).not.toBe(ipKey("::ffff:cb00:7107"));
  });

  it("treats an embedded IPv4 tail on another prefix as IPv6", () => {
    expect(ipKey("64:ff9b::203.0.113.7")).toBe("ip:0064:ff9b:0000:0000::/64");
    expect(ipKey("2001:db8:1:2::203.0.113.7")).toBe("ip:2001:0db8:0001:0002::/64");
  });
});

describe("sha256Key", () => {
  it("prefixes the hex SHA-256 of the value", async () => {
    expect(await sha256Key("contact-email", "abc")).toBe(
      "contact-email:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});
