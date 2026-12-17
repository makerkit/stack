import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeRepository } from "./fake-repository.mjs";

const readme =
  "# Demo\n<!-- snippet:tested-by test/readme.test.ts -->\n\n```ts\nconst broken: number = 'not compiled here';\n```\n";

function check(files) {
  const fake = fakeRepository(["check-readme-snippets.mjs", "workspace.mjs"], {
    "libraries/demo/package.json": JSON.stringify({ name: "@x/demo", private: true }),
    "libraries/demo/README.md": readme,
    ...files,
  });
  try {
    return fake.run("check-readme-snippets.mjs");
  } finally {
    fake.remove();
  }
}

void test("a valid README compiles with the workspace compiler outside pnpm", () => {
  const result = check({
    "libraries/demo/README.md": "```ts\nconst answer: number = 42;\n```\n",
    "pnpm-workspace.yaml": "peerDependencyRules:\n  allowAny: [vite]\n",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1 snippets and 0 preambles typecheck/);
});

void test("snippet:tested-by accepts a test whose imported helper reads the README", () => {
  const result = check({
    "libraries/demo/test/readme.test.ts":
      '// Reads the README through ./helpers/readme.ts.\nimport { readmeExamples } from "./helpers/readme.ts";\n\nreadmeExamples();\n',
    "libraries/demo/test/helpers/readme.ts":
      'import { readFileSync } from "node:fs";\n\nconst fence = /```ts\\n/g;\nexport const readmeExamples = () => readFileSync(new URL("../../README.md", import.meta.url), "utf8").split(fence);\n',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /libraries\/demo\/README\.md: 1 tested by test\/readme\.test\.ts/);
});

void test("snippet:tested-by is not satisfied by a test that never reads the README", () => {
  const cases = {
    // ../../README.md from the test is libraries/README.md, which merely ends the same way.
    longerPath: {
      "libraries/demo/test/readme.test.ts":
        'import { readFileSync } from "node:fs";\nreadFileSync(new URL("../../README.md", import.meta.url));\n',
      "libraries/README.md": "# root\n",
    },
    pathInComment: {
      "libraries/demo/test/readme.test.ts": 'import { add } from "../src/index.ts";\nadd(1, 2);\n',
      "libraries/demo/src/index.ts":
        "// Examples: see ../README.md\nexport const add = (a: number, b: number) => a + b;\n",
    },
    importInString: {
      "libraries/demo/test/readme.test.ts":
        "const sample = 'import { x } from \"./helper.ts\"';\nconsole.log(sample);\n",
      "libraries/demo/test/helper.ts":
        'export const u = new URL("../README.md", import.meta.url);\n',
    },
    // `/ 2; // ...` is a division and a comment, not a regular expression hiding a string.
    incrementDivision: {
      "libraries/demo/test/readme.test.ts":
        'let n = 1;\nconst half = n++ / 2; // readFileSync("../README.md") later\n',
    },
    commentedImport: {
      "libraries/demo/test/readme.test.ts":
        '// TODO: re-enable\n// import { examples } from "./helpers/readme.ts";\n',
      "libraries/demo/test/helpers/readme.ts":
        'export const examples = () => new URL("../../README.md", import.meta.url);\n',
    },
  };
  for (const [label, files] of Object.entries(cases)) {
    const result = check(files);
    assert.notEqual(result.status, 0, `${label}: exempted: ${result.stdout}`);
    assert.match(result.stderr, /libraries\/demo\/README\.md:5: error TS2322/, label);
    assert.match(result.stderr, /nor a module it imports refers to the README/, label);
  }
});
