// Builds a throwaway repository root holding copies of the given tools, so a tool that reads its
// own root can run against fixture files.
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const toolsDir = dirname(dirname(fileURLToPath(import.meta.url)));
// Packages the tools import, linked from the repository so the copies resolve them. A link per
// package rather than to node_modules keeps the tools' caches out of the real node_modules.
const linkedPackages = ["yaml", "@babel/parser", "typescript", "@types/node"];

/**
 * @param {string[]} tools file names under tools/ to copy
 * @param {Record<string, string>} files paths relative to the root and their contents
 */
export function fakeRepository(tools, files) {
  const root = mkdtempSync(join(tmpdir(), "stack-tools-"));
  mkdirSync(join(root, "tools"));
  mkdirSync(join(root, "node_modules"));
  for (const name of linkedPackages) {
    mkdirSync(dirname(join(root, "node_modules", name)), { recursive: true });
    symlinkSync(
      join(dirname(toolsDir), "node_modules", name),
      join(root, "node_modules", name),
      "dir",
    );
  }
  for (const tool of tools) copyFileSync(join(toolsDir, tool), join(root, "tools", tool));
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  }
  return {
    root,
    run(tool) {
      return spawnSync(process.execPath, [join(root, "tools", tool)], {
        cwd: root,
        encoding: "utf8",
      });
    },
    remove() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
