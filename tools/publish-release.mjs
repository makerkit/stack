// Always pack from this checkout. Never publish unrelated or stale files in dist/release.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { checkNpmConsumer, packRelease } from "./release-pack.mjs";

// A legacy scoped mapping takes precedence over npm's default registry.
const registry = [
  "--registry=https://registry.npmjs.org/",
  "--@makerkit:registry=https://registry.npmjs.org/",
];

export function releaseOptions(args, selection) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      stage: { type: "boolean" },
      publish: { type: "boolean" },
      "dry-run": { type: "boolean" },
    },
  });
  if (positionals.length > 0 && selection?.trim())
    throw new Error("Choose package arguments or STACK_RELEASE, not both");
  selection = positionals.length > 0 ? positionals.join(" ") : selection;
  if (values.stage && values.publish) throw new Error("Choose either --stage or --publish");
  const dryRun = values["dry-run"] || (!values.stage && !values.publish);
  if (!dryRun && !selection?.trim())
    throw new Error("Pass reviewed @makerkit/package@version arguments or set STACK_RELEASE");
  return { stage: Boolean(values.stage), dryRun, selection };
}

function npm(args, capture = false) {
  return execFileSync("npm", [...args, ...registry], {
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
  });
}

// npm's Staged Packages page and stage list report the tarball's SHA-1 as shasum.
function shasum(tarball) {
  return createHash("sha1").update(readFileSync(tarball)).digest("hex");
}

export function release(archives, { stage, dryRun }, run = npm) {
  const flags = ["--access=public", "--ignore-scripts", "--tag=latest"];
  if (dryRun) flags.push("--dry-run", "--offline");

  if (stage) {
    const existing = dryRun ? [] : JSON.parse(run(["stage", "list", "--json"], true));
    // Check the complete batch before uploading anything on a retry.
    const pending = archives.filter(({ name, version, tarball }) => {
      const matches = existing.filter(
        (item) => item.packageName === name && item.version === version,
      );
      if (!matches.length) return true;
      const [item] = matches;
      if (matches.length !== 1 || item.tag !== "latest" || item.shasum !== shasum(tarball)) {
        throw new Error(
          "Conflicting staged version of " +
            name +
            "@" +
            version +
            ". Review it on npm before retrying.",
        );
      }
      console.log("Already staged " + name + "@" + version);
      return false;
    });
    for (const { tarball } of pending) {
      run(["stage", "publish", tarball, ...flags]);
    }
    if (dryRun) {
      console.log("Offline staging preview complete. Nothing was uploaded.");
    } else {
      console.log(
        "Review " + archives.length + " versions in npm → Staged Packages before approving.",
      );
    }
    return;
  }

  for (const { name, version, tarball } of archives) {
    try {
      run(["publish", tarball, ...flags]);
    } catch (error) {
      if (dryRun) throw error;
      // Resume an interrupted publish only when the existing bytes match exactly.
      const integrity =
        "sha512-" + createHash("sha512").update(readFileSync(tarball)).digest("base64");
      const published = run(["view", name + "@" + version, "dist.integrity"], true).trim();
      if (published !== integrity) throw error;
      console.log("Already published identical " + name + "@" + version);
    }
  }
}

if (import.meta.main) {
  const options = releaseOptions(process.argv.slice(2), process.env.STACK_RELEASE);
  await import("./package-policy.mjs");
  const archives = packRelease("dist/release", options.selection);
  console.log("Release order", archives.map(({ name, version }) => `${name}@${version}`).join(" "));
  if (!options.dryRun) checkNpmConsumer(archives);
  release(archives, options);
}
