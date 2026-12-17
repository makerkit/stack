import { readdir, readFile } from "node:fs/promises";
import { expect, it } from "vite-plus/test";

// Matches `import { x } from "@makerkit/forms"` and `export { x } from ...`, but not
// `import type`, which is erased from the browser bundle.
const runtimeServerImport = /^(?:import|export)\s+(?!type\b)[^;]*?from\s+"@makerkit\/forms"/gm;

it("does not import the server package at runtime from the browser client", async () => {
  const directory = new URL("../src/", import.meta.url);
  const offenders: string[] = [];

  for (const name of await readdir(directory)) {
    if (!name.endsWith(".ts")) continue;

    const source = await readFile(new URL(name, directory), "utf8");
    if (runtimeServerImport.test(source)) offenders.push(name);
    runtimeServerImport.lastIndex = 0;
  }

  expect(offenders).toEqual([]);
});
