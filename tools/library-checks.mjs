import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readJson } from "./workspace.mjs";

const [check, ...args] = process.argv.slice(2);

/**
 * Every library workspace manifest (libraries/<name>/package.json) owns the API reports of the
 * packages under it, so each one must define `api-report`. A missing script used to be skipped
 * silently by `--if-present`, which is how a library shipped without a report.
 */
function assertLibraryApiReportScripts() {
  const missing = readdirSync("libraries", { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join("libraries", entry.name, "package.json"))
    .filter(
      (path) => existsSync(path) && typeof readJson(path).scripts?.["api-report"] !== "string",
    );
  if (missing.length > 0) {
    for (const path of missing) console.error(`api-report: ${path} has no api-report script`);
    process.exit(1);
  }
}

const commands = {
  "api-report": [
    ["exec", "vpx", "libraries/booking/tools/api-report/src/cli.ts"],
    ["-r", "--filter", "./libraries/*", "run", "api-report"],
  ],
  changesets: [
    ["exec", "vpx", "libraries/booking/tools/check-changeset/src/cli.ts"],
    ["exec", "vpx", "libraries/forms/tools/check-changeset/src/cli.ts"],
  ],
}[check];

if (!commands) throw new Error(`Unknown library check: ${check}`);
if (check === "api-report") assertLibraryApiReportScripts();

for (const command of commands) {
  const result = spawnSync("pnpm", [...command, ...args], { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
