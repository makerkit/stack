import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import manifest from "../../package.json" with { type: "json" };

export const root = fileURLToPath(new URL("../..", import.meta.url));
// A missing build must fail the packaged suite, even when source files are available.
const source = process.env.STACK_TEST_SOURCE === "1";
const bin = source ? manifest.bin : manifest.publishConfig.bin;
export const cli = resolve(root, bin["makerkit-booking"]);
const entry = manifest.exports["."];
export const runtime = resolve(root, source ? entry.source : entry.default);

for (const path of [cli, runtime]) {
  if (!existsSync(path)) throw new Error(`Missing package entry ${path}`);
}
