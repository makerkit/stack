import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { scanSources } from "../src/scan.ts";

const dirs: string[] = [];

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "check-deps-scan-"));
  dirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

const summary = (root: string) => scanSources(root).map((v) => `${v.file}:${v.line}|${v.kind}`);

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("scanSources", () => {
  it("flags a relative import escaping the package with the correct line (C-escape)", () => {
    const root = repo({
      "packages/booking/src/a.ts": `// header\nexport const a = 1;\nexport { b } from '../../core/src/index.ts';\n`,
    });
    const v = scanSources(root);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({
      file: "packages/booking/src/a.ts",
      line: 3,
      kind: "relative-escape",
    });
    expect(v[0]?.message).toContain("../../core/src/index.ts");
  });

  it("allows an in-package relative import from test/", () => {
    const root = repo({
      "packages/booking/test/x.test.ts": `import { a } from '../src/index.ts';\nexport {};\n`,
    });
    expect(scanSources(root)).toEqual([]);
  });

  it("flags an oxlint-disable-next-line of no-restricted-imports", () => {
    const root = repo({
      "packages/booking/src/a.ts": `const x = 1;\n// oxlint-disable-next-line no-restricted-imports\nimport { b } from '@makerkit/booking-postgres';\n`,
    });
    expect(summary(root)).toEqual(["packages/booking/src/a.ts:2|boundary-disable"]);
  });

  it("flags a block eslint-disable of import/no-cycle", () => {
    const root = repo({
      "packages/core/src/a.ts": `const x = 1;\n/* eslint-disable import/no-cycle */\nexport const y = x;\n`,
    });
    expect(summary(root)).toEqual(["packages/core/src/a.ts:2|boundary-disable"]);
  });

  it("flags a bare oxlint-disable-next-line with no rule list", () => {
    const root = repo({
      "packages/core/src/a.ts": `const x = 1;\n// oxlint-disable-next-line\nexport const y = x;\n`,
    });
    const v = scanSources(root);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ line: 2, kind: "boundary-disable" });
    expect(v[0]?.message).toContain("bare");
  });

  it("flags a rule of a prefixed plugin namespace", () => {
    const root = repo({
      "packages/core/src/a.ts": `// eslint-disable-next-line @typescript-eslint/no-restricted-imports\nexport const y = 1;\n`,
    });
    expect(summary(root)).toEqual(["packages/core/src/a.ts:1|boundary-disable"]);
  });

  it("passes a disable of an unrelated rule", () => {
    const root = repo({
      "packages/core/src/a.ts": `const x = 1;\n// oxlint-disable-next-line no-console\nconsole.log(x);\n`,
    });
    expect(scanSources(root)).toEqual([]);
  });

  it("does not treat disable text inside a string literal as a directive", () => {
    const root = repo({
      "packages/core/src/a.ts": `export const s = "// oxlint-disable-next-line";\nexport const t = "packages/*/src";\n`,
    });
    expect(scanSources(root)).toEqual([]);
  });

  it("flags a dynamic import escaping the package", () => {
    const root = repo({
      "packages/booking/src/a.ts": `export const load = async () => {\n  return import('../../testing/src/index.ts');\n};\n`,
    });
    expect(summary(root)).toEqual(["packages/booking/src/a.ts:2|relative-escape"]);
  });

  it("ignores commented-out imports", () => {
    const root = repo({
      "packages/booking/src/a.ts": `// import { x } from '../../core/src/index.ts';\nexport const a = 1;\n`,
    });
    expect(scanSources(root)).toEqual([]);
  });

  it("ignores files under dist/ and node_modules/", () => {
    const root = repo({
      "packages/booking/dist/x.ts": `import '../../core/src/index.ts';\n// oxlint-disable-next-line\n`,
      "packages/booking/src/dist/bad.ts": `import '../../core/src/index.ts';\n`,
      "packages/booking/src/node_modules/y/z.ts": `// eslint-disable\n`,
    });
    // dist/ and node_modules/ are skipped at any depth, not only at the package root.
    expect(summary(root)).toEqual([]);
  });

  it.each(["node_modules/@makerkit/booking-core/src", "src/linked"])(
    "rejects imports through symlinks at %s (CI3a)",
    (link) => {
      const root = repo({
        "packages/core/src/index.ts": "export {};\n",
        "packages/booking/src/a.ts": `import "../${link}/index.ts";\n`,
      });
      const linkPath = join(root, "packages/booking", link);
      mkdirSync(dirname(linkPath), { recursive: true });
      symlinkSync(join(root, "packages/core/src"), linkPath);

      expect(summary(root)).toEqual(["packages/booking/src/a.ts:1|relative-escape"]);
    },
  );

  it("rejects a node_modules segment even when its target does not exist (CI3a)", () => {
    const root = repo({
      "packages/booking/src/a.ts": 'import "../node_modules/missing/index.ts";\n',
    });

    expect(summary(root)).toEqual(["packages/booking/src/a.ts:1|relative-escape"]);
  });

  it.each([
    "import(`../../core/src/index.ts`);",
    'require("../../core/src/index.ts");',
    'import core = require("../../core/src/index.ts");',
  ])("rejects additional module-loading syntax: %s (CI3b)", (code) => {
    const root = repo({ "packages/booking/src/a.ts": `// header\n${code}\n` });

    expect(summary(root)).toEqual(["packages/booking/src/a.ts:2|relative-escape"]);
  });

  it.each(["cts", "tsx", "js", "mjs", "cjs", "jsx"])(
    "scans .%s source files (CI3c)",
    (extension) => {
      const file = `packages/booking/src/a.${extension}`;
      const root = repo({ [file]: 'import "../../core/src/index.ts";\n' });

      expect(summary(root)).toEqual([`${file}:1|relative-escape`]);
    },
  );

  it.each(["scripts/a.ts", "examples/a.ts", "index.ts"])(
    "scans package files outside src and test: %s (CI3d)",
    (path) => {
      const file = `packages/booking/${path}`;
      const root = repo({ [file]: 'import "../../../tools/private.ts";\n' });

      expect(summary(root)).toEqual([`${file}:1|relative-escape`]);
    },
  );

  it("skips coverage directories at every depth (CI3d)", () => {
    const root = repo({
      "packages/booking/coverage/a.js": 'import "../../core/src/index.ts";\n',
      "packages/booking/examples/coverage/a.ts": "// oxlint-disable\n",
    });

    expect(scanSources(root)).toEqual([]);
  });

  it("has zero source violations in the real repo", () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    expect(scanSources(root)).toEqual([]);
  });
});
