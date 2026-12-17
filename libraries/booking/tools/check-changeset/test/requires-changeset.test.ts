import { describe, expect, it } from "vite-plus/test";
import { requiresChangeset } from "../src/requires-changeset.ts";

const CORE = "@makerkit/booking-core";
const BOOKING = "@makerkit/booking";
const POSTGRES = "@makerkit/booking-postgres";
const DRIZZLE = "@makerkit/booking-drizzle";

describe("requiresChangeset", () => {
  it("fails when a published package changed without a changeset", () => {
    expect(requiresChangeset(["packages/core/src/index.ts"])).toEqual({
      ok: false,
      packages: [CORE],
    });
  });

  it.each([false, true])(
    "requires a new changeset for a webhook-only change (present=%s)",
    (present) => {
      const files = ["packages/webhooks/src/store.ts"];
      if (present) files.push(".changeset/webhook-fix.md");
      expect(requiresChangeset(files)).toEqual({
        ok: present,
        packages: ["@makerkit/booking-webhooks"],
      });
    },
  );

  it("lists every published package touched, in declaration order", () => {
    expect(
      requiresChangeset([
        "packages/drizzle/src/a.ts",
        "packages/core/src/b.ts",
        "packages/booking/x.ts",
      ]),
    ).toEqual({ ok: false, packages: [CORE, BOOKING, DRIZZLE] });
  });

  it("passes when a new changeset accompanies the published change", () => {
    expect(
      requiresChangeset(["packages/postgres/src/adapter.ts", ".changeset/brave-owls-sing.md"]),
    ).toEqual({ ok: true, packages: [POSTGRES] });
  });

  it("passes for an empty changeset (changeset --empty)", () => {
    const empty = ".changeset/quiet-foxes-rest.md";
    expect(requiresChangeset(["packages/core/src/internal.ts", empty])).toEqual({
      ok: true,
      packages: [CORE],
    });
  });

  it("does not count .changeset/README.md as a changeset", () => {
    expect(requiresChangeset(["packages/booking/src/x.ts", ".changeset/README.md"])).toEqual({
      ok: false,
      packages: [BOOKING],
    });
  });

  it("does not count changeset config changes or nested markdown as a changeset", () => {
    expect(requiresChangeset(["packages/core/src/x.ts", ".changeset/config.json"]).ok).toBe(false);
    expect(requiresChangeset(["packages/core/src/x.ts", ".changeset/old/nested.md"]).ok).toBe(
      false,
    );
  });

  it("passes when only the private testing package and tools changed", () => {
    expect(
      requiresChangeset([
        "packages/testing/src/conformance.ts",
        "tools/check-deps/src/cli.ts",
        "tools/api-report/test/api-report.test.ts",
      ]),
    ).toEqual({ ok: true, packages: [] });
  });

  it("passes when only root files changed", () => {
    expect(
      requiresChangeset(["package.json", "pnpm-lock.yaml", "AGENTS.md", "docs/adr/0014.md"]),
    ).toEqual({ ok: true, packages: [] });
  });

  it("does not match a sibling directory that only shares a prefix", () => {
    expect(requiresChangeset(["packages/core-extras/src/x.ts"])).toEqual({
      ok: true,
      packages: [],
    });
  });

  it("accepts ./-prefixed and backslash paths", () => {
    expect(requiresChangeset(["./packages/core/src/x.ts"]).ok).toBe(false);
    expect(requiresChangeset(["packages\\core\\src\\x.ts"]).packages).toEqual([CORE]);
  });

  it("passes for an empty file list", () => {
    expect(requiresChangeset([])).toEqual({ ok: true, packages: [] });
  });
});
