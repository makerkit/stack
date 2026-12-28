// Always pack from this checkout. Never publish unrelated or stale files in dist/release.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { checkNpmConsumer, packRelease } from "./release-pack.mjs";
import { findPublishedManifests, readJson } from "./workspace.mjs";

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
      unpublished: { type: "boolean" },
      "dry-run": { type: "boolean" },
    },
  });
  if (positionals.length > 0 && selection?.trim())
    throw new Error("Choose package arguments or STACK_RELEASE, not both");
  selection = positionals.length > 0 ? positionals.join(" ") : selection;
  if (values.unpublished && selection?.trim())
    throw new Error("Choose --unpublished or an explicit selection, not both");
  if (values.stage && values.publish) throw new Error("Choose either --stage or --publish");
  const dryRun = values["dry-run"] || (!values.stage && !values.publish);
  if (!dryRun && !values.unpublished && !selection?.trim())
    throw new Error(
      "Pass --unpublished, reviewed @makerkit/package arguments, or set STACK_RELEASE",
    );
  return {
    stage: Boolean(values.stage),
    dryRun,
    unpublished: Boolean(values.unpublished),
    selection,
  };
}

// Before versioning, changed packages still carry versions that npm already has.
// Selecting by version would silently leave them out.
export function checkVersioned(changesetFiles) {
  const pending = changesetFiles.filter((file) => file.endsWith(".md") && file !== "README.md");
  if (pending.length > 0)
    throw new Error(
      "Run pnpm exec changeset version first. Pending changesets: " + pending.join(", "),
    );
}

async function publishedVersions(name) {
  const response = await fetch("https://registry.npmjs.org/" + name.replace("/", "%2f"), {
    headers: { accept: "application/vnd.npm.install-v1+json" },
  });
  if (response.status === 404) return [];
  // Never mistake a registry failure for an unpublished package.
  if (!response.ok) throw new Error("npm returned " + response.status + " for " + name);
  return Object.keys((await response.json()).versions);
}

export async function findUnpublished(manifests, versionsOf = publishedVersions) {
  const published = await Promise.all(manifests.map(({ name }) => versionsOf(name)));
  return manifests
    .filter(({ version }, index) => !published[index].includes(version))
    .map(({ name, version }) => name + "@" + version);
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
  let { selection } = options;
  let unpublished;
  if (options.unpublished) {
    checkVersioned(readdirSync(".changeset"));
    unpublished = await findUnpublished(findPublishedManifests("libraries").map(readJson));
    if (unpublished.length === 0) {
      console.log("Every package version in this checkout is already on npm.");
      process.exit();
    }
    selection = unpublished.join(" ");
  }
  const archives = packRelease("dist/release", selection);
  // A fixed group expands to every member, including any that npm already has
  // after a partly approved release.
  const uploads = unpublished
    ? archives.filter(({ name, version }) => unpublished.includes(name + "@" + version))
    : archives;
  console.log("Release order", uploads.map(({ name, version }) => `${name}@${version}`).join(" "));
  if (!options.dryRun) checkNpmConsumer(archives);
  release(uploads, options);
}
