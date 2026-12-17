// Packs @makerkit/limits and @makerkit/stack-kit, installs the tarballs into a fresh consumer,
// and checks the public entry points there. With STACK_TEST_DATABASE_URL set it also runs the
// SEO crawl example against PostgreSQL.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "limits-consumer-"));
try {
  for (const name of ["@makerkit/stack-kit", "@makerkit/limits"]) {
    execFileSync("pnpm", ["--filter", name, "pack", "--pack-destination", directory], {
      stdio: "inherit",
    });
  }
  const tarballs = readdirSync(directory).filter((file) => file.endsWith(".tgz"));
  const tarball = (prefix) => {
    const file = tarballs.find((name) => name.startsWith(prefix));
    if (!file) throw new Error(`The ${prefix} tarball is missing`);
    return `file:./${file}`;
  };
  const stackKit = tarball("makerkit-stack-kit-");
  const runPostgres = Boolean(process.env.STACK_TEST_DATABASE_URL);
  const dependencies = {
    "@makerkit/limits": tarball("makerkit-limits-"),
    "@makerkit/stack-kit": stackKit,
    "@electric-sql/pglite": "0.6.1",
    pg: "8.23.1",
  };
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({ private: true, type: "module", dependencies }),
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

  const consumer = `
    import assert from "node:assert/strict";
    import { existsSync, readFileSync } from "node:fs";
    import { createLimits, isLimitsError, windows } from "@makerkit/limits";
    import { migrations, postgresLimitsStore } from "@makerkit/limits/postgres";
    import { createTestLimits } from "@makerkit/limits/testing";
    const packageRoot = import.meta.resolve("@makerkit/limits/package.json");
    assert.match(readFileSync(new URL("./README.md", packageRoot), "utf8"), /transaction/i);
    assert.equal(existsSync(new URL("./LICENSE", packageRoot)), true);
    const limits = createLimits({ allowances: [{ source: "plan", limits: { pages: null } }] });
    assert.deepEqual(await limits.forTenant("acme").allowance("pages"), { cap: null, source: "plan" });
    assert.deepEqual(await limits.forTenant("acme").allowance("missing"), { cap: 0, source: "unset" });
    assert.equal(typeof postgresLimitsStore, "function");
    assert.equal(migrations.namespace, "limits");
    const test = await createTestLimits({
      allowances: [{ source: "plan", limits: { pages: 1 } }],
      meters: { pages: { window: windows.calendarMonth("UTC") } },
    });
    try {
      const pages = test.limits.forTenant("acme").meter("pages");
      assert.deepEqual(await pages.record({ key: "a", quantity: 1 }), { status: "settled", key: "a" });
      await assert.rejects(pages.record({ key: "b", quantity: 1 }), (error) => isLimitsError(error, "LIMIT_REACHED"));
    } finally {
      await test.close();
    }
  `;
  execFileSync(process.execPath, ["--input-type=module", "--eval", consumer], {
    cwd: directory,
    stdio: "inherit",
  });
  if (runPostgres) {
    copyFileSync("examples/seo-crawl/demo.mjs", join(directory, "demo.mjs"));
    execFileSync(process.execPath, ["demo.mjs"], { cwd: directory, stdio: "inherit" });
  } else if (process.env.CI) {
    throw new Error(
      "STACK_TEST_DATABASE_URL must point at a disposable PostgreSQL database in CI.",
    );
  } else {
    console.log("Skipping the PostgreSQL demo: set STACK_TEST_DATABASE_URL to run it.");
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
