import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeRepository } from "./fake-repository.mjs";

const tools = ["ci-coverage.mjs", "workflow-yaml.mjs", "workspace.mjs"];
const command = "pnpm --filter @x/demo run test:postgres";

function coverage(workflow) {
  const fake = fakeRepository(tools, {
    ".github/workflows/ci.yml": workflow,
    "libraries/demo/package.json": JSON.stringify({
      name: "@x/demo",
      scripts: { "test:postgres": "vp test" },
    }),
    "libraries/demo/src/env.ts": "export const url = process.env.STACK_TEST_DATABASE_URL;\n",
  });
  try {
    return fake.run("ci-coverage.mjs");
  } finally {
    fake.remove();
  }
}

/** A push workflow whose one job runs `lines` as a literal block. */
function runs(...lines) {
  return `on: push
env:
  STACK_TEST_DATABASE_URL: postgres://x
jobs:
  a:
    steps:
      - run: |
${lines.map((line) => `          ${line}`).join("\n")}
`;
}

function assertCovered(workflow, label) {
  const result = coverage(workflow);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.match(result.stdout, /1 database and lifecycle suites run in CI/, label);
}

function assertNotCovered(workflow, label) {
  const result = coverage(workflow);
  assert.equal(result.status, 1, `${label}: reported covered: ${result.stdout}`);
  assert.match(result.stderr, /no workflow runs @x\/demo \(libraries\/demo\) test:postgres/, label);
}

void test("shell comments are not commands", () => {
  assertNotCovered(runs("pnpm build", `# ${command}`), "comment");
  assertNotCovered(runs(`pnpm build # ${command}`), "trailing comment");
});

void test("a run block mentioning a suite next to << or a multi-line quote is refused", () => {
  const cases = {
    heredoc: runs("cat <<'EOF' > notes.txt", command, "EOF"),
    tabHeredoc: runs("cat <<-EOF", `\t${command}`, "\tEOF"),
    backslashHeredoc: runs("cat <<\\EOF", command, "EOF"),
    hereString: runs("tr a b <<<x", command),
    quotedHereString: runs('cat <<<"hello"', command),
    arithmeticShift: runs("echo $((1<<n))", command),
    multilineQuote: runs('echo "', command, '"'),
  };
  for (const [label, workflow] of Object.entries(cases)) {
    const result = coverage(workflow);
    assert.equal(result.status, 1, `${label}: ${result.stdout}`);
    assert.match(
      result.stderr,
      /\.github\/workflows\/ci\.yml job a: a run step mentions test:postgres next to .*; run the suite in its own plain step/,
      label,
    );
  }
});

void test("plain commands, quotes and continuations still count", () => {
  const cases = {
    trailingComment: runs(`${command} # the database suite`),
    hashInQuotes: runs(`echo "#1" && ${command}`),
    continuation: runs("pnpm --filter @x/demo \\", "  run test:postgres"),
    // << in a step that runs no suite is not refused.
    heredocElsewhere: `${runs(command)}      - run: |\n          cat <<EOF\n          notes\n          EOF\n`,
  };
  for (const [label, workflow] of Object.entries(cases)) assertCovered(workflow, label);
});

void test("a folded run is split where YAML keeps a line break", () => {
  const folded = (body) =>
    `on: push\nenv:\n  STACK_TEST_DATABASE_URL: postgres://x\njobs:\n  a:\n    steps:\n      - run: >\n${body}`;
  assertNotCovered(
    folded("          pnpm --filter @x/demo\n\n          run test:postgres\n"),
    "blank",
  );
  assertNotCovered(
    folded(
      "          pnpm build\n            pnpm --filter @x/demo\n          run test:postgres\n",
    ),
    "more indented",
  );
  assertCovered(folded("          pnpm --filter @x/demo\n          run test:postgres\n"), "joined");
});

void test("a job behind a job that cannot run is not covered unless it runs regardless", () => {
  const needs = (condition) => `on: push
env:
  STACK_TEST_DATABASE_URL: postgres://x
jobs:
  a:
    if: false
    steps:
      - run: echo
  b:
    needs: [a]
${condition ? `    if: ${condition}\n` : ""}    steps:
      - run: ${command}
`;
  assertNotCovered(needs(""), "needs a disabled job");
  assertNotCovered(needs("success()"), "success() after a skipped job");
  assertCovered(needs("always()"), "always()");
});

void test("only workflows triggered by pull_request or push count", () => {
  const body = `env:\n  STACK_TEST_DATABASE_URL: postgres://x\njobs:\n  a:\n    steps:\n      - run: ${command}\n`;
  assertNotCovered(
    `on:\n  workflow_dispatch:\n  schedule:\n    - cron: "0 3 * * *"\n${body}`,
    "schedule",
  );
  assertCovered(`on: [pull_request, push]\n${body}`, "list");
  assertCovered(`on:\n  pull_request:\n    branches: [main]\n${body}`, "mapping");
  // A push filtered only by tags never runs for a branch push.
  assertNotCovered(`on:\n  push:\n    tags: ['v*']\n${body}`, "tags only");
  assertNotCovered(
    `on:\n  push:\n    tags-ignore: ['v*']\n    paths: ['src/**']\n${body}`,
    "tags-ignore",
  );
  assertCovered(
    `on:\n  push:\n    branches: [main]\n    tags: ['v*']\n${body}`,
    "branches and tags",
  );
  assertCovered(`on:\n  push:\n    paths: ['src/**']\n${body}`, "paths");
});

void test("test:tools must list exactly tools/test/*.test.mjs", () => {
  const files = (script) => ({
    "package.json": JSON.stringify({ scripts: { "test:tools": script } }),
    "tools/test/a.test.mjs": "",
    "tools/test/b.test.mjs": "",
    "tools/test/helper.mjs": "",
    ".github/workflows/ci.yml": "on: push\njobs: {}\n",
    "libraries/demo/package.json": JSON.stringify({ name: "@x/demo" }),
  });
  const check = (script) => {
    const fake = fakeRepository(tools, files(script));
    try {
      return fake.run("ci-coverage.mjs");
    } finally {
      fake.remove();
    }
  };
  assert.equal(check("node --test tools/test/a.test.mjs tools/test/b.test.mjs").status, 0);
  const unlisted = check("node --test tools/test/a.test.mjs");
  assert.equal(unlisted.status, 1);
  assert.match(unlisted.stderr, /tools\/test\/b\.test\.mjs is not listed/);
  const glob = check('node --test "tools/test/*.test.mjs"');
  assert.equal(glob.status, 1);
  assert.match(glob.stderr, /"tools\/test\/\*\.test\.mjs" is not a test file/);
});
