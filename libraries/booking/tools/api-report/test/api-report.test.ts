import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  checkReports,
  generateReports,
  normalizeDeclarations,
  reportFileName,
} from "../src/api-report.ts";

let root: string;

function write(rel: string, content: string): void {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}

function makePkg(dts: Record<string, string>): void {
  write(
    "packages/demo/package.json",
    JSON.stringify({
      name: "@x/demo",
      exports: {
        ".": { types: "./dist/index.d.mts", default: "./dist/index.mjs" },
        "./memory": { types: "./dist/memory.d.mts", default: "./dist/memory.mjs" },
        "./package.json": "./package.json",
      },
    }),
  );
  for (const [f, c] of Object.entries(dts)) write(`packages/demo/dist/${f}`, c);
}

const base = {
  "index.d.mts": "export declare function a(): string;\n",
  "memory.d.mts": "export declare const m: number;\n",
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "api-report-"));
  write(
    "packages/priv/package.json",
    JSON.stringify({ name: "priv", private: true, exports: { ".": { types: "./x.d.mts" } } }),
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("api-report", () => {
  it("names report files", () => {
    expect(reportFileName(".")).toBe("index.api.md");
    expect(reportFileName("./memory")).toBe("memory.api.md");
  });

  it("generates one report per types entry and skips private packages", () => {
    makePkg(base);
    const { written, problems } = generateReports(root);
    expect(problems).toEqual([]);
    expect(written).toEqual(["packages/demo/api/index.api.md", "packages/demo/api/memory.api.md"]);
    expect(readFileSync(join(root, "packages/demo/api/memory.api.md"), "utf8")).toContain(
      "# API report: @x/demo/memory",
    );
  });

  it("passes when nothing changed", () => {
    makePkg(base);
    generateReports(root);
    expect(checkReports(root)).toEqual([]);
  });

  it("fails when a signature changed", () => {
    makePkg(base);
    generateReports(root);
    write("packages/demo/dist/index.d.mts", "export declare function a(x: number): string;\n");
    const problems = checkReports(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.kind).toBe("changed");
    expect(problems[0]?.message).toContain("@x/demo");
  });

  it("fails when an entry was added", () => {
    makePkg(base);
    generateReports(root);
    write(
      "packages/demo/package.json",
      JSON.stringify({
        name: "@x/demo",
        exports: {
          ".": { types: "./dist/index.d.mts" },
          "./memory": { types: "./dist/memory.d.mts" },
          "./extra": { types: "./dist/extra.d.mts" },
        },
      }),
    );
    write("packages/demo/dist/extra.d.mts", "export {};\n");
    const problems = checkReports(root);
    expect(problems.map((p) => p.kind)).toEqual(["added"]);
    expect(problems[0]?.entry).toBe("@x/demo/extra");
  });

  it("fails when an entry was removed", () => {
    makePkg(base);
    generateReports(root);
    write(
      "packages/demo/package.json",
      JSON.stringify({ name: "@x/demo", exports: { ".": { types: "./dist/index.d.mts" } } }),
    );
    const problems = checkReports(root);
    expect(problems.map((p) => p.kind)).toEqual(["removed"]);
    expect(problems[0]?.message).toContain("memory.api.md");
  });

  it("fails with a build hint when dist is missing", () => {
    makePkg(base);
    generateReports(root);
    rmSync(join(root, "packages/demo/dist/memory.d.mts"));
    const problems = checkReports(root);
    expect(problems.map((p) => p.kind)).toEqual(["missing-build"]);
    expect(problems[0]?.message).toContain("run `vp run -r build` first");
  });

  it("normalizes sourcemaps, chunk hashes and line endings", () => {
    const out = normalizeDeclarations(
      'import { T } from "./chunk-AbC12345.mjs";\r\nexport * from "./index-D4f9xQ.d.mts";\r\nexport const x = "./keep-me.mjs";\r\n//# sourceMappingURL=index.d.mts.map',
    );
    expect(out).toBe(
      'import { T } from "./chunk-[hash].mjs";\nexport * from "./index-[hash].d.mts";\nexport const x = "./keep-me.mjs";\n',
    );
  });

  it("detects signature changes in transitively imported chunks", () => {
    makePkg({
      ...base,
      "index.d.mts": 'import { A } from "./adapter-AbC12345.mjs";\nexport { A };\n',
      "adapter-AbC12345.d.mts": 'export { A } from "./shared-Zz123456.mjs";\n',
      "shared-Zz123456.d.mts": "export interface A { read(): string; }\n",
    });
    generateReports(root);

    write("packages/demo/dist/shared-Zz123456.d.mts", "export interface A { read(): number; }\n");

    expect(checkReports(root).map((problem) => problem.kind)).toEqual(["changed"]);
  });

  it("keeps dashed lowercase module names that look like an eight-character hash", () => {
    const source =
      'export * from "./bulk-run-step.mjs";\nexport * from "./bulk-operations.d.mts";\nexport * from "./run-ab_cd-ef.mjs";\n';
    expect(normalizeDeclarations(source)).toBe(source);
    expect(normalizeDeclarations('export * from "./bulk-run-St3p.mjs";\n')).toBe(
      'export * from "./bulk-[hash].mjs";\n',
    );
  });

  it("normalizes base64url hashes containing a dash without eating dashed chunk names", () => {
    expect(
      normalizeDeclarations(
        'export * from "./errors-Dw7e-G_K.mjs";\nexport * from "./repeat-edit-AbC12345.d.mts";\n',
      ),
    ).toBe('export * from "./errors-[hash].mjs";\nexport * from "./repeat-edit-[hash].d.mts";\n');
  });

  it("includes chunks once despite cycles and normalizes rebuilt hashes", () => {
    const chunks = (hash: string): Record<string, string> => ({
      ...base,
      "index.d.mts": `export * from "./adapter-${hash}.mjs";\nexport * from "./shared-${hash}.mjs";\n`,
      [`adapter-${hash}.d.mts`]: `import "./shared-${hash}.mjs";\nexport interface A {}\n`,
      [`shared-${hash}.d.mts`]: 'import "./index.mjs";\nexport interface Shared {}\n',
    });
    makePkg(chunks("AbC12345"));
    generateReports(root);
    const report = readFileSync(join(root, "packages/demo/api/index.api.md"), "utf8");
    expect(report.match(/export interface Shared/g)).toHaveLength(1);
    expect(report).toContain('chunk: "./adapter-[hash].d.mts"');
    expect(report.indexOf('chunk: "./adapter-')).toBeLessThan(report.indexOf('chunk: "./shared-'));

    makePkg(chunks("Zz987654"));
    expect(checkReports(root)).toEqual([]);
  });

  it("reports a missing imported declaration chunk", () => {
    makePkg({ ...base, "index.d.mts": 'export * from "./missing-AbC12345.mjs";\n' });
    expect(checkReports(root).map((problem) => problem.kind)).toEqual(["missing-build", "added"]);
  });

  it.each(["import", "default"])("handles nested %s conditions carrying types", (condition) => {
    makePkg(base);
    write(
      "packages/demo/package.json",
      JSON.stringify({
        name: "@x/demo",
        exports: { ".": { [condition]: { default: { types: "./dist/index.d.mts" } } } },
      }),
    );

    expect(generateReports(root).written).toEqual(["packages/demo/api/index.api.md"]);
    expect(checkReports(root)).toEqual([]);
  });

  const unsupportedTargets = [
    "./dist/index.mjs",
    { default: "./dist/index.mjs" },
    { require: { types: "./dist/index.d.mts" } },
    { types: 123 },
    null,
    ["./dist/index.mjs"],
  ];

  it.each(unsupportedTargets.map((target) => ({ target })))(
    "rejects unsupported export target $target",
    ({ target }) => {
      makePkg(base);
      write(
        "packages/demo/package.json",
        JSON.stringify({
          name: "@x/demo",
          exports: { ".": target, "./package.json": "./package.json" },
        }),
      );

      expect(() => generateReports(root)).toThrow(/@x\/demo.*unsupported export.*\./);
      expect(() => checkReports(root)).toThrow(/unsupported export/);
    },
  );

  it("is deterministic", () => {
    makePkg({
      ...base,
      "index.d.mts": 'export * from "./chunk-Zz9Yy8Xx.d.mts";\n',
      "chunk-Zz9Yy8Xx.d.mts": "export interface Chunk {}\n",
    });
    generateReports(root);
    const first = readFileSync(join(root, "packages/demo/api/index.api.md"), "utf8");
    generateReports(root);
    expect(readFileSync(join(root, "packages/demo/api/index.api.md"), "utf8")).toBe(first);
    expect(first).toContain("chunk-[hash].d.mts");
  });
});
