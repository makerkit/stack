import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkWorkspace, formatViolation } from "./check.ts";
import { scanSources } from "./scan.ts";

const rootDir = process.argv[2]
  ? resolve(process.argv[2])
  : resolve(fileURLToPath(import.meta.url), "../../../..");

const workspaceRoot = resolve(rootDir, "../..");
const violations = process.argv[2]
  ? checkWorkspace(rootDir)
  : checkWorkspace(workspaceRoot, relative(workspaceRoot, rootDir));
const sourceViolations = scanSources(rootDir);
for (const v of violations) console.error(formatViolation(v));
for (const v of sourceViolations) {
  console.error(`${v.file}:${v.line}: ${v.kind}: ${v.message}`);
}
const total = violations.length + sourceViolations.length;
if (total > 0) {
  console.error(`check-deps: ${total} violation(s)`);
  process.exit(1);
}
console.log("check-deps: ok");
