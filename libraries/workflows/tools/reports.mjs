import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
for (const name of readdirSync("packages"))
  execFileSync(
    process.execPath,
    [resolve("../../tools/standalone-api-report.mjs"), ...process.argv.slice(2)],
    { cwd: "packages/" + name, stdio: "inherit" },
  );
