import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { findPublishedManifests, readJson } from "./workspace.mjs";
import { releaseOrder } from "./release-order.mjs";

// An unbuilt checkout can produce a valid archive with only a README, license and manifest.
export function checkEntrypoints(manifest, files) {
  function check(target) {
    if (typeof target === "string") {
      const path = target.replace(/^\.\//, "");
      if (path.startsWith("src/")) {
        throw new Error(manifest.name + " exposes workspace source " + target);
      }
      if (!files.has("package/" + path)) {
        throw new Error(manifest.name + " is missing " + target + ". Run pnpm build first.");
      }
      return;
    }
    for (const entry of Object.values(target ?? {})) check(entry);
  }
  check(manifest.exports);
  check(manifest.bin);
}

// A workspace install can resolve these protocols, but npm consumers cannot.
// Check the packed manifest, not the source manifest (pnpm pack resolves them).
export function checkPackedDependencies(manifest) {
  for (const group of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
    "devDependencies",
  ]) {
    for (const [name, specifier] of Object.entries(manifest[group] ?? {})) {
      if (/^(workspace:|catalog:)/.test(specifier)) {
        throw new Error(
          `Unresolved dependency specifier in ${manifest.name}: ${group}.${name} = ${specifier}`,
        );
      }
    }
  }
}

// No workspace, overrides, or lockfile: test what an npm consumer will resolve.
// Install the full release together so unpublished internal versions resolve to the tarballs.
export function checkNpmConsumer(archives) {
  const directory = mkdtempSync(join(tmpdir(), "stack-npm-consumer-"));
  try {
    writeFileSync(join(directory, "package.json"), JSON.stringify({ private: true }));
    execFileSync(
      "npm",
      [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--registry=https://registry.npmjs.org/",
        "--@makerkit:registry=https://registry.npmjs.org/",
        ...archives.map(({ tarball }) => resolve(tarball)),
      ],
      { cwd: directory, stdio: "inherit" },
    );
    for (const { name, version } of archives) {
      const installed = readJson(join(directory, "node_modules", name, "package.json"));
      if (installed.version !== version)
        throw new Error(`npm consumer installed the wrong version of ${name}`);
    }
    console.log(`Fresh npm consumer installed ${archives.length} packed packages.`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function pack(packageDir, destination, manifest) {
  const filename = manifest.name.slice(1).replace("/", "-") + "-" + manifest.version + ".tgz";
  const tarball = resolve(destination, filename);
  execFileSync("pnpm", ["pack", "--out", tarball], {
    cwd: packageDir,
    stdio: ["ignore", "ignore", "inherit"],
  });
  const extract = (file) =>
    execFileSync("tar", ["-xOf", tarball, "package/" + file], { encoding: "utf8" });
  const packed = JSON.parse(extract("package.json"));
  if (
    packed.name !== manifest.name ||
    packed.version !== manifest.version ||
    packed.private ||
    packed.license !== "MIT" ||
    extract("LICENSE") !== readFileSync("LICENSE", "utf8")
  ) {
    throw new Error("Unexpected package identity or license in " + filename);
  }
  checkPackedDependencies(packed);
  const files = execFileSync("tar", ["-tf", tarball], { encoding: "utf8" });
  checkEntrypoints(packed, new Set(files.split("\n")));
  return tarball;
}

// Validate the whole graph before filtering. Dependencies outside the selection
// must resolve from npm during the clean install, never from stale local archives.
export function releasePlan(manifests, fixed, selection) {
  const order = releaseOrder(manifests);
  const versions = new Map();
  for (const { name, version } of manifests) {
    if (!name.startsWith("@makerkit/") || versions.has(name))
      throw new Error("Unexpected package " + name);
    if (
      typeof version !== "string" ||
      !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)
    ) {
      throw new Error("Expected a stable version for " + name);
    }
    versions.set(name, version);
  }
  for (const group of fixed) {
    const version = versions.get(group[0]);
    if (!version || group.some((name) => versions.get(name) !== version)) {
      throw new Error("Missing or mismatched fixed group member in " + group.join(", "));
    }
  }
  if (selection === undefined) return order;
  const selected = new Set();
  for (const spec of selection.trim().split(/\s+/)) {
    const at = spec.lastIndexOf("@");
    const name = at > 0 ? spec.slice(0, at) : spec;
    const version = at > 0 ? spec.slice(at + 1) : versions.get(name);
    if (!versions.has(name) || versions.get(name) !== version) {
      throw new Error(
        "Expected a known @makerkit/package or exact @makerkit/package@version from this checkout, received " +
          spec,
      );
    }
    const family = fixed.find((group) => group.includes(name));
    for (const member of family ?? [name]) selected.add(member);
  }
  return order.filter((name) => selected.has(name));
}

export function packRelease(destination, selection) {
  const paths = findPublishedManifests("libraries");
  const manifests = paths.map(readJson);
  const packages = new Map(
    manifests.map((manifest, index) => [manifest.name, { manifest, dir: dirname(paths[index]) }]),
  );
  const { fixed } = readJson(".changeset/config.json");
  const order = releasePlan(manifests, fixed, selection);
  mkdirSync(destination, { recursive: true });
  return order.map((name) => {
    const { manifest, dir } = packages.get(name);
    return { name, version: manifest.version, tarball: pack(dir, destination, manifest) };
  });
}

if (import.meta.main) {
  const destination = process.argv[2] ?? join("dist", "release");
  const archives = packRelease(destination, process.env.STACK_RELEASE);
  console.log("Packed " + archives.length + " libraries into " + destination);
}
