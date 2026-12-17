import { describe, expect, it } from "vite-plus/test";
import { requiresChangeset } from "../src/requires-changeset.ts";

const CORE = "@makerkit/forms-core";
const FORMS = "@makerkit/forms";
const POSTGRES = "@makerkit/forms-postgres";
const DRIZZLE = "@makerkit/forms-drizzle";

describe("requiresChangeset", () => {
  it("fails when a published package changed without a changeset", () => {
    expect(requiresChangeset(["packages/core/src/index.ts"])).toEqual({
      ok: false,
      packages: [CORE],
    });
  });

  it("lists every published package touched, in declaration order", () => {
    expect(
      requiresChangeset([
        "packages/drizzle/src/a.ts",
        "packages/core/src/b.ts",
        "packages/forms/x.ts",
      ]),
    ).toEqual({ ok: false, packages: [CORE, FORMS, DRIZZLE] });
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
    expect(requiresChangeset(["packages/forms/src/x.ts", ".changeset/README.md"])).toEqual({
      ok: false,
      packages: [FORMS],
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
