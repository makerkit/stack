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
      if (!files.has("package/" + target.replace(/^\.\//, ""))) {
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

export function packRelease(destination) {
  const paths = findPublishedManifests("libraries");
  const packages = new Map(
    paths.map((path) => {
      const manifest = readJson(path);
      return [manifest.name, { manifest, dir: dirname(path) }];
    }),
  );
  const manifests = [...packages.values()].map(({ manifest }) => manifest);
  const version = manifests[0]?.version;
  if (
    !/^\d+\.\d+\.\d+$/.test(version) ||
    (process.env.STACK_VERSION !== undefined && process.env.STACK_VERSION !== version)
  ) {
    throw new Error("Expected a stable version matching the Stack manifests");
  }
  const order = releaseOrder(manifests);
  for (const manifest of manifests) {
    if (manifest.version !== version) throw new Error("Mismatched version for " + manifest.name);
    if (!manifest.name.startsWith("@makerkit/"))
      throw new Error("Unexpected package " + manifest.name);
  }
  mkdirSync(destination, { recursive: true });
  return order.map((name) => {
    const { manifest, dir } = packages.get(name);
    return { name, version, tarball: pack(dir, destination, manifest) };
  });
}

if (import.meta.main) {
  const destination = process.argv[2] ?? join("dist", "release");
  const archives = packRelease(destination);
  console.log("Packed " + archives.length + " libraries into " + destination);
}
