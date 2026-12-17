import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

// US005: the package-boundary lint rules in the root vite.config.ts must fire at real paths.
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");
const vp = join(repo, "node_modules/.bin/vp");

let sandbox: string;

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "lint-boundaries-"));
  for (const f of ["vite.config.ts", "tsconfig.base.json", "tsconfig.json", "package.json"]) {
    copyFileSync(join(repo, f), join(sandbox, f));
  }
  symlinkSync(join(repo, "node_modules"), join(sandbox, "node_modules"));
});

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

function lint(files: Record<string, string>): { status: number | null; out: string } {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(sandbox, path)), { recursive: true });
    writeFileSync(join(sandbox, path), content);
  }
  // Pin the format: without it oxlint picks `agent` only when it detects an AI-agent env, and a
  // graphical, coloured format elsewhere (CI, humans, `vp run`'s clean env).
  const r = spawnSync(vp, ["lint", "--format", "agent", ...Object.keys(files)], {
    cwd: sandbox,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" },
  });
  // TS2307 (unresolvable fixture modules) is irrelevant noise here; only rule hits matter.
  const out = `${r.stdout}${r.stderr}`
    .split("\n")
    .filter((l) => !l.includes("typescript(TS"))
    .join("\n");
  return { status: r.status, out };
}

const restricted = (file: string, text: string) =>
  expect.stringMatching(new RegExp(`${file}:\\d+:\\d+: .*${text}`));

describe("lint package boundaries (US005)", () => {
  it("flags core importing drizzle-orm, node:fs, bare fs and @makerkit/booking", () => {
    const f = "libraries/booking/packages/core/src/bad-imports.ts";
    const { status, out } = lint({
      [f]: [
        'import "drizzle-orm";',
        'import "node:fs";',
        'import "fs";',
        'import "@makerkit/booking";',
        'import "@makerkit/booking-postgres";',
        "export {};",
      ].join("\n"),
    });
    expect(status).not.toBe(0);
    for (const m of ["drizzle-orm", "node:fs", "'fs'", "@makerkit/booking'", "booking-postgres"]) {
      expect(out).toEqual(restricted(f, `no-restricted-imports.*${m}`));
    }
    expect(out).toContain("AGENTS.md §1");
  });

  it("flags process and Buffer globals in core src", () => {
    const f = "libraries/booking/packages/core/src/bad-globals.ts";
    const { status, out } = lint({
      [f]: "export const a = process.env.X;\nexport const b = Buffer.from('');\n",
    });
    expect(status).not.toBe(0);
    expect(out).toEqual(restricted(f, "no-restricted-globals.*process"));
    expect(out).toEqual(restricted(f, "no-restricted-globals.*Buffer"));
  });

  it("does not flag process.env.TZ in a core test file", () => {
    const f = "libraries/booking/packages/core/test/tz.test.ts";
    const { status, out } = lint({ [f]: "export const tz = process.env.TZ;\n" });
    expect(out).not.toContain("no-restricted-globals");
    expect(status).toBe(0);
  });

  it("flags booking importing an adapter", () => {
    const f = "libraries/booking/packages/booking/src/bad-adapter.ts";
    const { status, out } = lint({
      [f]: 'import "@makerkit/booking-drizzle";\nimport "pg";\nexport {};\n',
    });
    expect(status).not.toBe(0);
    expect(out).toEqual(restricted(f, "no-restricted-imports.*booking-drizzle"));
    expect(out).toEqual(restricted(f, "no-restricted-imports.*'pg'"));
  });

  it.each([
    "pg/lib/client",
    "kysely/helpers/postgres",
    "drizzle-orm/pg-core",
    "postgres",
    "@makerkit/booking-postgres/adapter",
    "@makerkit/booking-drizzle/adapter",
    "@makerkit/booking-testing/conformance",
  ])("flags booking importing restricted subpaths: %s (CI9)", (specifier) => {
    const file = "libraries/booking/packages/booking/src/review-subpath.ts";
    const { out } = lint({ [file]: `import "${specifier}";\nexport {};\n` });

    expect(out).toEqual(restricted(file, "no-restricted-imports"));
  });

  it.each([
    "@makerkit/booking-postgres/adapter",
    "@makerkit/booking-drizzle/adapter",
    "@makerkit/booking-testing/conformance",
    "@makerkit/booking-core/internal",
  ])("flags core importing booking package subpaths: %s (CI9)", (specifier) => {
    const file = "libraries/booking/packages/core/src/review-subpath.ts";
    const { out } = lint({ [file]: `import "${specifier}";\nexport {};\n` });

    expect(out).toEqual(restricted(file, "no-restricted-imports"));
  });

  it.each([
    "Date.now()",
    "Temporal.Now.instant()",
    "globalThis.process.env.TZ",
    "globalThis.Buffer.from('')",
    "Intl.DateTimeFormat().resolvedOptions()",
  ])("flags nondeterministic core access: %s (CI8)", (expression) => {
    const file = "libraries/booking/packages/core/src/review-determinism.ts";
    const { out } = lint({ [file]: `export const value = ${expression};\n` });

    expect(out).toEqual(restricted(file, "no-restricted-properties"));
  });

  it("allows an explicit instant in the Date constructor (CI8)", () => {
    const file = "libraries/booking/packages/core/src/review-explicit-date.ts";
    const { status, out } = lint({ [file]: "export const value = new Date(0);\n" });

    expect(out).not.toContain("no-restricted");
    expect(status).toBe(0);
  });

  it("flags deep imports into another package's src", () => {
    const f = "libraries/booking/packages/booking/src/bad-deep.ts";
    const { status, out } = lint({
      [f]: 'import "@makerkit/booking-core/src/index.ts";\nimport "@makerkit/booking-core/dist/index.js";\nexport {};\n',
    });
    expect(status).not.toBe(0);
    expect(out).toEqual(restricted(f, "no-restricted-imports.*booking-core/src/index.ts"));
    expect(out).toEqual(restricted(f, "no-restricted-imports.*booking-core/dist/index.js"));
    expect(out).toContain("No deep imports");
  });

  it("flags deep imports from tools/*", () => {
    const f = "libraries/booking/tools/some-tool/src/bad-deep.ts";
    const { status, out } = lint({ [f]: 'import "@makerkit/booking/src/index.ts";\nexport {};\n' });
    expect(status).not.toBe(0);
    expect(out).toEqual(restricted(f, "no-restricted-imports"));
  });

  it("flags packages importing tools", () => {
    const files = {
      "libraries/booking/packages/core/src/bad-tool.ts":
        'import "@makerkit/booking-tool-check-deps";\nexport {};\n',
      "libraries/booking/packages/postgres/src/bad-tool.ts":
        'import "@makerkit/booking-tool-check-deps";\nexport {};\n',
    };
    const { status, out } = lint(files);
    expect(status).not.toBe(0);
    for (const f of Object.keys(files)) {
      expect(out).toEqual(restricted(f, "no-restricted-imports.*booking-tool-check-deps"));
    }
    expect(out).toContain("tools/*");
  });

  it("flags an import cycle within a package", () => {
    const { status, out } = lint({
      "libraries/booking/packages/booking/src/cycle-a.ts":
        'import { b } from "./cycle-b.ts";\nexport const a = (): unknown => b;\n',
      "libraries/booking/packages/booking/src/cycle-b.ts":
        'import { a } from "./cycle-a.ts";\nexport const b = (): unknown => a;\n',
    });
    expect(status).not.toBe(0);
    expect(out).toMatch(/import\(no-cycle\)/);
  });

  it("passes a clean file", () => {
    const { status, out } = lint({
      "libraries/booking/packages/core/src/clean.ts":
        "export const add = (a: number, b: number): number => a + b;\n",
    });
    expect(out).not.toContain("no-restricted");
    expect(status).toBe(0);
  });
});
