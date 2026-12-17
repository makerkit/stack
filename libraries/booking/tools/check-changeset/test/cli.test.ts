import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
let root: string;

function git(...args: string[]): void {
  execFileSync("git", args, { cwd: root, stdio: "pipe" });
}

function write(path: string, content: string): void {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function check(): { status: number | null; stderr: string } {
  const output = join(root, "cli-output");
  const fd = openSync(output, "w");
  try {
    const result = spawnSync(process.execPath, [cli, "--base", "base"], {
      cwd: root,
      stdio: ["ignore", fd, fd],
    });
    return { status: result.status, stderr: readFileSync(output, "utf8") };
  } finally {
    closeSync(fd);
    rmSync(output);
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "check-changeset-"));
  git("init", "--quiet");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("config", "commit.gpgsign", "false");
  write("libraries/booking/packages/booking/src/x.ts", "export {};\n");
  write(".changeset/existing.md", "---\n---\nOriginal\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  git("tag", "base");

  write("libraries/booking/packages/booking/src/x.ts", "export const changed = true;\n");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("check-changeset CLI", () => {
  it.each([false, true])("rejects a modified existing changeset (committed: %s)", (committed) => {
    write(".changeset/existing.md", "---\n---\nModified\n");
    if (committed) {
      git("add", ".");
      git("commit", "--quiet", "-m", "modify existing changeset");
    }

    const result = check();
    expect(result.status).toBe(1);
    expect(String(result.stderr)).toContain("no new changeset was added");
  });

  it.each(["untracked", "staged", "committed"])("accepts an added %s changeset", (state) => {
    write(".changeset/new.md", "---\n---\nNew\n");
    if (state !== "untracked") git("add", ".");
    if (state === "committed") git("commit", "--quiet", "-m", "add changeset");

    expect(check().status).toBe(0);
  });

  it("rejects an added changeset deleted from the working tree", () => {
    write(".changeset/new.md", "---\n---\nNew\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "add changeset");
    rmSync(join(root, ".changeset/new.md"));

    expect(check().status).toBe(1);
  });
});
