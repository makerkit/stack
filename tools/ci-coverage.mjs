// Fails when a database or lifecycle suite exists in a package but no workflow runs it. A suite
// is a package.json script or a Vite+ task named below. A workflow runs it when an enabled step's
// `run` command names the suite with a `--filter` that selects the package. A step is enabled
// when neither it nor its job has an `if:` other than an always-true status check, every job its
// job `needs` can run, and the workflow runs on `pull_request` or on `push` to branches.
// Commented-out steps and shell comments are not commands. A suite whose package reads
// STACK_TEST_DATABASE_URL must also get that variable from the step, job or workflow `env`, or it
// skips instead of running.
//
// This does not parse shell. A `run` block that mentions a suite and also holds a heredoc or
// here-string (`<<`) or a quoted string spanning lines is refused: move the suite command into
// its own plain step.
//
// It also fails when the files `pnpm test:tools` lists differ from tools/test/*.test.mjs:
// `node --test` passes when a pattern matches nothing, and an unlisted test never runs.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { findFiles, findManifests, readJson } from "./workspace.mjs";
import { parseWorkflow } from "./workflow-yaml.mjs";

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const SUITES = ["test:postgres", "test:lifecycle", "test:integration", "test:workers"];
const TASK_PATTERN = new RegExp(`["'](${SUITES.join("|")})["']\\s*:\\s*\\{`, "g");
const DATABASE_VARIABLE = "STACK_TEST_DATABASE_URL";
// Conditions that hold on every run that reaches the step.
const ALWAYS = /^(?:\$\{\{\s*)?(?:true|always\(\)|success\(\)|!\s*cancelled\(\))(?:\s*\}\})?$/;

function toPosix(path) {
  return path.split(sep).join("/");
}

function packageSuites(manifestPath, manifest) {
  const suites = new Set(SUITES.filter((suite) => typeof manifest.scripts?.[suite] === "string"));
  const viteConfig = join(dirname(manifestPath), "vite.config.ts");
  try {
    for (const match of readFileSync(viteConfig, "utf8").matchAll(TASK_PATTERN)) {
      suites.add(match[1]);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return [...suites];
}

/** Whether any source, test or config file of the package mentions the database variable. */
function readsDatabaseVariable(packageDir) {
  return findFiles(packageDir, (name) => /\.(?:[cm]?[jt]s|json)$/.test(name)).some((path) =>
    readFileSync(path, "utf8").includes(DATABASE_VARIABLE),
  );
}

function globToRegExp(glob) {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
  return new RegExp(`^${escaped}$`);
}

function filterSelects(filter, pkg) {
  const value = filter.replace(/^["']|["']$/g, "");
  if (value.startsWith("./") || value.startsWith("{./")) {
    const path = value.replace(/^\{?\.\//, "").replace(/\}$/, "");
    return globToRegExp(path).test(pkg.dir);
  }
  return globToRegExp(value).test(pkg.name);
}

function suiteMentioned(line, suite) {
  return new RegExp(`(^|[^\\w:-])${suite}($|[^\\w:-])`).test(line);
}

/**
 * One shell line's command text, without a trailing comment (a `#` that starts a word outside
 * quotes), and whether the line ends inside a quoted string.
 */
function scanShellLine(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quote === "'") {
      if (char === "'") quote = null;
    } else if (quote === '"') {
      if (char === "\\") i++;
      else if (char === '"') quote = null;
    } else if (char === "\\") {
      i++;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "#" && (i === 0 || /\s/.test(line[i - 1] ?? ""))) {
      return { command: line.slice(0, i), open: false };
    }
  }
  return { command: line, open: quote !== null };
}

/**
 * The command lines of a `run` script, with backslash-newline continuations joined, or the
 * reason the script cannot be read line by line.
 */
function readScript(script) {
  const scanned = script.replaceAll("\\\n", " ").split("\n").map(scanShellLine);
  if (script.includes("<<")) return { refusal: "a heredoc or here-string (<<)" };
  if (scanned.some(({ open }) => open)) return { refusal: "a quoted string spanning lines" };
  return { lines: scanned.map(({ command }) => command) };
}

function enabled(condition) {
  return condition === undefined || ALWAYS.test(String(condition).trim());
}

// Job conditions under which a job runs even when a job it needs was skipped.
const REGARDLESS = /^(?:\$\{\{\s*)?(?:always\(\)|!\s*cancelled\(\))(?:\s*\}\})?$/;

function asObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
}

function asList(value) {
  if (Array.isArray(value)) return value;
  return typeof value === "string" && value !== "" ? [value] : [];
}

/**
 * Whether pull requests or branch pushes trigger the workflow, so its jobs gate changes. A
 * `push` filtered by `tags` or `tags-ignore` without `branches` or `branches-ignore` runs only
 * for tags, as GitHub ignores the ref type a push filter leaves undefined.
 */
function gatesChanges(workflow) {
  const on = workflow.on;
  if (typeof on !== "object" || on === null || Array.isArray(on)) {
    const events = asList(on);
    return events.includes("pull_request") || events.includes("push");
  }
  if ("pull_request" in on) return true;
  if (!("push" in on)) return false;
  const filters = asObject(on.push);
  const tagsOnly =
    ("tags" in filters || "tags-ignore" in filters) &&
    !("branches" in filters || "branches-ignore" in filters);
  return !tagsOnly;
}

/**
 * The jobs that can run: a job's own `if` must hold, and every job it `needs` must be able to
 * run, unless its `if` runs it regardless (`always()`, `!cancelled()`).
 */
function runnableJobs(jobs) {
  const runnable = new Map();
  const visiting = new Set();
  function canRun(id) {
    if (runnable.has(id)) return runnable.get(id);
    const job = jobs[id];
    // A missing or cyclic dependency fails the workflow, so nothing behind it runs.
    if (job === undefined || visiting.has(id)) return false;
    visiting.add(id);
    const { if: condition, needs } = asObject(job);
    const regardless = condition !== undefined && REGARDLESS.test(String(condition).trim());
    const result =
      enabled(condition) && (regardless || asList(needs).every((need) => canRun(need)));
    visiting.delete(id);
    runnable.set(id, result);
    return result;
  }
  return Object.keys(jobs).filter((id) => canRun(id));
}

const refusals = [];

/** Every runnable step's command lines with the environment variables it receives. */
function workflowSteps(path) {
  const workflow = asObject(parseWorkflow(readFileSync(path, "utf8")));
  if (!gatesChanges(workflow)) return [];
  const jobs = asObject(workflow.jobs);
  const steps = [];
  for (const id of runnableJobs(jobs)) {
    const { env: jobEnv, steps: jobSteps } = asObject(jobs[id]);
    if (!Array.isArray(jobSteps)) continue;
    for (const step of jobSteps) {
      const { if: stepIf, env: stepEnv, run } = asObject(step);
      if (!enabled(stepIf) || typeof run !== "string") continue;
      const env = { ...asObject(workflow.env), ...asObject(jobEnv), ...asObject(stepEnv) };
      const script = readScript(run);
      if (script.refusal !== undefined) {
        const suite = SUITES.find((name) => suiteMentioned(run, name));
        if (suite !== undefined) {
          refusals.push(
            `${toPosix(relative(rootDir, path))} job ${id}: a run step mentions ${suite} next to ${script.refusal}; run the suite in its own plain step`,
          );
        }
        continue;
      }
      for (const line of script.lines) steps.push({ line, env });
    }
  }
  return steps;
}

const workflowDir = join(rootDir, ".github/workflows");
const commands = readdirSync(workflowDir)
  .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
  .flatMap((name) => workflowSteps(join(workflowDir, name)));

const packages = findManifests(join(rootDir, "libraries")).map((path) => {
  const manifest = readJson(path);
  return {
    name: manifest.name,
    dir: toPosix(relative(rootDir, dirname(path))),
    suites: packageSuites(path, manifest),
    readsDatabase: readsDatabaseVariable(dirname(path)),
  };
});

const missing = [];
let covered = 0;
for (const pkg of packages) {
  for (const suite of pkg.suites) {
    const runners = commands.filter(
      ({ line }) =>
        suiteMentioned(line, suite) &&
        [...line.matchAll(/--filter[=\s]+("[^"]+"|'[^']+'|\S+)/g)].some((match) =>
          filterSelects(match[1], pkg),
        ),
    );
    const withDatabase = runners.filter(
      ({ env }) => !pkg.readsDatabase || typeof env[DATABASE_VARIABLE] === "string",
    );
    if (withDatabase.length > 0) covered++;
    else if (runners.length > 0) {
      missing.push(`${pkg.name} (${pkg.dir}) ${suite} with ${DATABASE_VARIABLE} set`);
    } else missing.push(`${pkg.name} (${pkg.dir}) ${suite}`);
  }
}

/** Differences between the files `pnpm test:tools` lists and tools/test/*.test.mjs. */
function toolsTestDrift() {
  let script = "";
  try {
    script = readJson(join(rootDir, "package.json")).scripts?.["test:tools"] ?? "";
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const listed = script.split(/\s+/).filter((word) => word.includes(".test.mjs"));
  let present = [];
  try {
    present = readdirSync(join(rootDir, "tools/test"))
      .filter((name) => name.endsWith(".test.mjs"))
      .map((name) => `tools/test/${name}`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return [
    ...present.filter((file) => !listed.includes(file)).map((file) => `${file} is not listed`),
    ...listed.filter((file) => !present.includes(file)).map((file) => `${file} is not a test file`),
  ];
}

const drift = toolsTestDrift();
for (const entry of drift) {
  console.error(
    `ci-coverage: test:tools in package.json: ${entry}; list each tools/test/*.test.mjs`,
  );
}
for (const refusal of refusals) console.error(`ci-coverage: ${refusal}`);

if (missing.length > 0) {
  for (const entry of missing) console.error(`ci-coverage: no workflow runs ${entry}`);
  console.error(
    `ci-coverage: add an enabled step with \`--filter <package> run <suite>\` to .github/workflows, with ${DATABASE_VARIABLE} in its env when the package reads it`,
  );
  process.exit(1);
}
if (drift.length > 0 || refusals.length > 0) process.exit(1);
console.log(`ci-coverage: ${covered} database and lifecycle suites run in CI`);
