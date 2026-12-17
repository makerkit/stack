import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { checkWorkspace } from "../src/check.ts";

type Pj = Record<string, unknown>;
const dirs: string[] = [];

function workspace(pkgs: Record<string, Pj>): string {
  const root = mkdtempSync(join(tmpdir(), "check-deps-"));
  dirs.push(root);
  writeFileSync(
    join(root, "pnpm-workspace.yaml"),
    "packages:\n  - packages/*\n  - tools/*\n  - examples/*\n\ncatalogMode: prefer\n",
  );
  for (const [dir, json] of Object.entries(pkgs)) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, "package.json"), JSON.stringify(json));
  }
  return root;
}

const base = (): Record<string, Pj> => ({
  "": { name: "@makerkit/booking-monorepo", devDependencies: { "vite-plus": "catalog:" } },
  "packages/core": {
    name: "@makerkit/booking-core",
    dependencies: { "temporal-polyfill": "catalog:" },
  },
  "packages/booking": {
    name: "@makerkit/booking",
    dependencies: { "@makerkit/booking-core": "workspace:^" },
  },
  "packages/testing": {
    name: "@makerkit/booking-testing",
    peerDependencies: { "@makerkit/booking": "workspace:^" },
    devDependencies: { "@makerkit/booking": "workspace:*" },
  },
  "tools/check-deps": {
    name: "tool",
    devDependencies: { "vite-plus": "catalog:", "@makerkit/booking": "workspace:*" },
  },
});

const messages = (root: string) =>
  checkWorkspace(root).map((v) => `${v.package}|${v.dependency}|${v.type}|${v.message}`);

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("checkWorkspace", () => {
  it("passes a valid workspace", () => {
    expect(checkWorkspace(workspace(base()))).toEqual([]);
  });

  it("flags a disallowed internal edge", () => {
    const w = base();
    w["packages/booking"] = {
      name: "@makerkit/booking",
      dependencies: {
        "@makerkit/booking-core": "workspace:^",
        "@makerkit/booking-postgres": "workspace:^",
      },
    };
    const v = checkWorkspace(workspace(w));
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({
      package: "@makerkit/booking",
      dependency: "@makerkit/booking-postgres",
      type: "dependencies",
    });
    expect(v[0]?.message).toContain("disallowed internal");
  });

  it("flags an unlisted third-party dependency", () => {
    const w = base();
    w["packages/core"] = {
      name: "@makerkit/booking-core",
      dependencies: { "temporal-polyfill": "catalog:", lodash: "catalog:" },
    };
    const v = checkWorkspace(workspace(w));
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ dependency: "lodash", type: "dependencies" });
    expect(v[0]?.message).toContain("unlisted third-party");
  });

  it("flags a dev dependency on testing from core as a cycle", () => {
    const w = base();
    w["packages/core"] = {
      name: "@makerkit/booking-core",
      dependencies: { "temporal-polyfill": "catalog:" },
      devDependencies: { "@makerkit/booking-testing": "workspace:*" },
    };
    const v = checkWorkspace(workspace(w));
    expect(v).toHaveLength(1);
    expect(v[0]?.message).toContain("devDependency cycle");
    expect(v[0]?.type).toBe("devDependencies");
  });

  it("flags booking depending on testing as a cycle", () => {
    const w = base();
    w["packages/booking"] = {
      name: "@makerkit/booking",
      dependencies: { "@makerkit/booking-core": "workspace:^" },
      devDependencies: { "@makerkit/booking-testing": "workspace:*" },
    };
    expect(messages(workspace(w)).join("\n")).toContain("devDependency cycle");
  });

  it("flags packages/* depending on tools/*", () => {
    const w = base();
    w["packages/testing"] = {
      name: "@makerkit/booking-testing",
      peerDependencies: { "@makerkit/booking": "workspace:^" },
      devDependencies: { "@makerkit/booking": "workspace:*", tool: "workspace:*" },
    };
    const v = checkWorkspace(workspace(w));
    expect(v).toHaveLength(1);
    expect(v[0]?.message).toContain("must not depend on tools/*");
  });

  it("flags wrong version protocols", () => {
    const w = base();
    w["packages/booking"] = {
      name: "@makerkit/booking",
      dependencies: { "@makerkit/booking-core": "^1.0.0" },
    };
    w["packages/core"] = {
      name: "@makerkit/booking-core",
      dependencies: { "temporal-polyfill": "^0.3.0" },
    };
    w["tools/check-deps"] = { name: "tool", devDependencies: { vitest: "^1.0.0" } };
    const m = messages(workspace(w)).join("\n");
    expect(m).toContain("must use the workspace: protocol");
    expect(m).toContain(
      "temporal-polyfill|dependencies|third-party dependency must use the catalog:",
    );
    expect(m).toContain("vitest|devDependencies|third-party dependency must use the catalog:");
  });

  it("flags unknown packages under packages/", () => {
    const w = base();
    w["packages/mystery"] = { name: "@makerkit/mystery" };
    const v = checkWorkspace(workspace(w));
    expect(v).toHaveLength(1);
    expect(v[0]?.message).toContain("not in allowed graph");
  });

  it("requires optional peers to be marked optional", () => {
    const w = base();
    w["packages/postgres"] = {
      name: "@makerkit/booking-postgres",
      peerDependencies: { "@makerkit/booking": "workspace:^", pg: "catalog:" },
    };
    const v = checkWorkspace(workspace(w));
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ dependency: "pg", type: "peerDependencies" });
    w["packages/postgres"] = {
      name: "@makerkit/booking-postgres",
      peerDependencies: { "@makerkit/booking": "workspace:^", pg: "catalog:" },
      peerDependenciesMeta: { pg: { optional: true } },
    };
    expect(checkWorkspace(workspace(w))).toEqual([]);
  });

  it("allows tools/* to depend on any internal package", () => {
    const w = base();
    w["tools/check-deps"] = {
      name: "tool",
      devDependencies: { "@makerkit/booking-core": "workspace:*", anything: "catalog:" },
    };
    expect(checkWorkspace(workspace(w))).toEqual([]);
  });

  it("has zero violations in the real repo", () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    expect(checkWorkspace(root)).toEqual([]);
  });
});
