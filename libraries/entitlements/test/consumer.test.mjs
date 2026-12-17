import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

void test("a packed consumer can use a pinned plan and fake clock without PGlite", () => {
  const directory = mkdtempSync(join(tmpdir(), "entitlements-consumer-"));
  try {
    for (const name of ["@makerkit/stack-kit", "@makerkit/entitlements"]) {
      execFileSync("pnpm", ["--filter", name, "pack", "--pack-destination", directory], {
        stdio: "inherit",
      });
    }
    const tarballs = readdirSync(directory).filter((file) => file.endsWith(".tgz"));
    const tarball = (prefix) => {
      const file = tarballs.find((name) => name.startsWith(prefix));
      assert(file, `The ${prefix} tarball is missing`);
      return `file:./${file}`;
    };
    const stackKit = tarball("makerkit-stack-kit-");
    writeFileSync(
      join(directory, "package.json"),
      JSON.stringify({
        private: true,
        type: "module",
        dependencies: {
          "@makerkit/entitlements": tarball("makerkit-entitlements-"),
          "@makerkit/stack-kit": stackKit,
        },
      }),
    );
    // stack-kit is not on a registry yet: resolve the library's dependency to the tarball.
    writeFileSync(
      join(directory, "pnpm-workspace.yaml"),
      `overrides:\n  "@makerkit/stack-kit": "${stackKit}"\n`,
    );
    execFileSync("pnpm", ["install", "--prefer-offline", "--ignore-scripts"], {
      cwd: directory,
      stdio: "inherit",
    });
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
      import assert from "node:assert/strict";
      import { existsSync, readFileSync } from "node:fs";
      import { createEntitlements, isEntitlementsError } from "@makerkit/entitlements";
      import { createTestEntitlements } from "@makerkit/entitlements/testing";
      const packageRoot = import.meta.resolve("@makerkit/entitlements/package.json");
      assert.match(readFileSync(new URL("./README.md", packageRoot), "utf8"), /forTenant/);
      assert.equal(existsSync(new URL("./LICENSE", packageRoot)), true);
      const plans = [
        { id: "team", revision: "1", allowances: { seats: 4 } },
        { id: "team", revision: "2", allowances: { seats: 8 } },
      ];
      const subscription = { tenantId: "acme", planId: "team", revision: "1", status: "active" };
      const acme = createEntitlements({ plans }).forTenant("acme");
      assert.deepEqual(acme.check({ feature: "seats", subscription }), {
        status: "allowed", feature: "seats", reason: "plan", cap: 4,
      });
      assert.throws(
        () => acme.check({ feature: "seats", subscription: { ...subscription, tenantId: "other" } }),
        (error) => isEntitlementsError(error, "INVALID_INPUT"),
      );
      const { entitlements, clock } = createTestEntitlements({ plans });
      clock.set("2026-01-01T00:00:00Z");
      const trial = { ...subscription, status: "trialing", endsAt: "2026-01-02T00:00:00Z" };
      assert.equal(entitlements.forTenant("acme").check({ feature: "seats", subscription: trial }).status, "allowed");
      clock.advance(86_400_000);
      assert.equal(entitlements.forTenant("acme").check({ feature: "seats", subscription: trial }).reason, "trial_expired");
    `,
      ],
      { cwd: directory, stdio: "inherit" },
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
