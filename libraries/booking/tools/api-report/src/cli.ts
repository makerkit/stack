import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BUILD_HINT, checkReports, generateReports } from "./api-report.ts";

const rootDir = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const check = process.argv.includes("--check");

if (check) {
  const problems = checkReports(rootDir);
  if (problems.length > 0) {
    for (const p of problems) console.error(`api-report: ${p.message}`);
    if (problems.some((p) => p.kind === "missing-build"))
      console.error(`api-report: ${BUILD_HINT}`);
    process.exit(1);
  }
  console.log("api-report: all reports up to date");
} else {
  const { written, problems } = generateReports(rootDir);
  for (const f of written) console.log(`wrote ${f}`);
  if (problems.length > 0) {
    for (const p of problems) console.error(`api-report: ${p.message}`);
    console.error(`api-report: ${BUILD_HINT}`);
    process.exit(1);
  }
}
