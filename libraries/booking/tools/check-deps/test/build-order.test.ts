import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";

const root = fileURLToPath(new URL("../../../../../", import.meta.url));
const require = createRequire(import.meta.url);
// Reuse the installed transitive YAML parser without adding a dependency.
const yaml = require(require.resolve("yaml", { paths: [join(root, "node_modules/.pnpm")] })) as {
  parse(source: string): {
    jobs: Record<string, { steps: { run?: string }[] }>;
  };
};

describe("build before cross-package type resolution (DEC013)", () => {
  it("runs build before check and unit tests in ready", () => {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      scripts: { ready: string };
    };
    const commands = manifest.scripts.ready.split("&&").map((command) => command.trim());
    expect(commands.indexOf("pnpm build")).toBe(0);
    expect(commands).toEqual(expect.arrayContaining(["pnpm check", "pnpm test"]));
  });

  const workflow = yaml.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"));
  it("runs source tests without a build and tests the packaged CLI after building", () => {
    const source = workflow.jobs.source!.steps.map((step) => step.run);
    expect(source).toContain("vp run -r test:unit");
    expect(source).not.toContain("vp run -r build");

    const commands = workflow.jobs.unit!.steps.map((step) => step.run);
    const build = commands.indexOf("vp run -r build");
    expect(build).toBeGreaterThanOrEqual(0);
    expect(commands.slice(build + 1)).toContain("vp run -r test:unit:built");
  });

  for (const [name, job] of Object.entries(workflow.jobs)) {
    const commands = job.steps.map((step) => step.run ?? "");
    const needsBuild = commands
      .map((command, index) => ({ command, index }))
      .filter(({ command }) => /\bvp check\b|\btest:(?:unit:built|integration)\b/.test(command));

    for (const { command, index } of needsBuild) {
      it(`builds before ${command} in CI job ${name}`, () => {
        expect(commands.slice(0, index)).toContain("vp run -r build");
      });
    }
  }
});
