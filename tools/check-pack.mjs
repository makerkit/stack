// Packs every published package (the manifests tools/package-policy.mjs checks) into a temporary
// directory, so the checks see what npm would publish rather than the workspace:
// - publint and @arethetypeswrong/cli lint each tarball.
// - The tarballs are installed into a consumer workspace with one project per package, holding
//   only that tarball and its declared peers. tsc compiles a module per project that imports
//   every `exports` subpath, with skipLibCheck off, so each packed `.d.mts` is checked in full
//   the way a consumer's compiler reads it, and an import of anything the package does not
//   declare fails to resolve.
// Run after `pnpm build`: `pnpm check:pack`.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { publint } from "publint";
import { formatMessage } from "publint/utils";
import { parseAllDocuments } from "yaml";
import { checkNpmConsumer, pack } from "./release-pack.mjs";
import { findPublishedManifests, readJson } from "./workspace.mjs";

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const bin = (name) => join(rootDir, "node_modules/.bin", name);

// A package that takes the Workers types as a peer runs on Workers, not Node. It compiles in a
// tsc program of its own, because the Workers types replace Node's globals.
const WORKERS_TYPES = "@cloudflare/workers-types";

/** publint findings at every level, suggestions included, as printable lines. */
async function lintTarball(tarball) {
  const data = readFileSync(tarball);
  const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  const { messages, pkg } = await publint({ pack: { tarball: buffer }, level: "suggestion" });
  return messages.map((message) => `${message.type}: ${formatMessage(message, pkg)}`);
}

/** attw's report for the tarball, or undefined when it finds no problem. */
function checkTypes(tarball) {
  // The packages are ESM-only by design (`type: module`, `.mjs` entries, no `require`
  // condition). The esm-only profile skips the node10 and node16-from-CJS resolutions, where
  // attw would otherwise report that CommonJS consumers cannot resolve or require the package.
  const result = spawnSync(
    bin("attw"),
    [tarball, "--profile", "esm-only", "--format", "ascii", "--no-emoji", "--no-color"],
    { encoding: "utf8" },
  );
  if (result.error) throw result.error;
  return result.status === 0 ? undefined : `${result.stdout}${result.stderr}`.trim();
}

const PLAIN_VERSION = /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/;

/** The YAML documents in a file; pnpm 12 lockfiles hold several. */
function readDocuments(path) {
  return parseAllDocuments(readFileSync(path, "utf8")).map((document) => document.toJS());
}

/** Splits a lockfile key or version, `name@1.2.3(peer@4.5.6)`, into name and bare version. */
function splitKey(key) {
  const bare = key.split("(")[0] ?? key;
  const at = bare.lastIndexOf("@");
  return { name: bare.slice(0, at), version: bare.slice(at + 1) };
}

/** Every `name@version` the `packages` sections of a lockfile resolve, by name. */
function resolvedPackages(documents) {
  const versions = new Map();
  for (const document of documents) {
    for (const key of Object.keys(document?.packages ?? {})) {
      const { name, version } = splitKey(key);
      versions.set(name, new Set([...(versions.get(name) ?? []), version]));
    }
  }
  return versions;
}

/** For each resolved `name@version`, the versions its dependencies resolve to, by name. */
function resolvedDependencies(documents) {
  const parents = new Map();
  for (const document of documents) {
    for (const [key, snapshot] of Object.entries(document?.snapshots ?? {})) {
      const { name, version } = splitKey(key);
      const parent = parents.get(`${name}@${version}`) ?? new Map();
      const dependencies = {
        ...snapshot?.dependencies,
        ...snapshot?.optionalDependencies,
      };
      for (const [dependency, resolved] of Object.entries(dependencies)) {
        const bare = String(resolved).split("(")[0] ?? "";
        parent.set(dependency, new Set([...(parent.get(dependency) ?? []), bare]));
      }
      parents.set(`${name}@${version}`, parent);
    }
  }
  return parents;
}

const workspaceDocuments = readDocuments(join(rootDir, "pnpm-lock.yaml"));
const workspaceLockfile = workspaceDocuments.find((document) => document?.catalogs);
const workspacePackages = resolvedPackages(workspaceDocuments);
const workspaceDependencies = resolvedDependencies(workspaceDocuments);

/**
 * The exact version the workspace lockfile resolves for each catalog entry, and for every other
 * package it resolves to a single version, transitive ones such as pg-types included. The
 * consumer pins third-party packages to them, so it compiles against what the workspace tested,
 * including dependencies that different parents resolve to different versions.
 */
function lockedVersionsFor(lockfile) {
  const catalog = Object.entries(lockfile?.catalogs?.default ?? {});
  if (catalog.length === 0) throw new Error("pnpm-lock.yaml has no resolved catalog");
  const single = [...workspacePackages]
    .filter(([, versions]) => versions.size === 1)
    .map(([name, versions]) => [name, [...versions][0]]);
  const fromCatalog = catalog.map(([name, { version }]) => [name, String(version)]);
  const overrides = Object.fromEntries(
    [...single, ...fromCatalog]
      // Aliases such as vite's npm:… entry are not plain versions; nothing here installs them.
      .filter(([name, version]) => !name.startsWith("@makerkit/") && PLAIN_VERSION.test(version)),
  );

  // A global pin for a package like ws would force one version on incompatible
  // parents. Pin only unambiguous parent/version pairs across all peer contexts.
  for (const [parent, dependencies] of workspaceDependencies) {
    if (parent.startsWith("@makerkit/") || !PLAIN_VERSION.test(splitKey(parent).version)) continue;

    for (const [name, versions] of dependencies) {
      if (Object.hasOwn(overrides, name) || name.startsWith("@makerkit/")) continue;
      if (!workspacePackages.has(name) || versions.size !== 1) continue;

      const [version] = versions;
      if (PLAIN_VERSION.test(version)) overrides[`${parent}>${name}`] = version;
    }
  }
  return overrides;
}

const lockedVersions = lockedVersionsFor(workspaceLockfile);

/**
 * Where the consumer's resolution differs from the workspace lockfile: a third-party version the
 * workspace never resolved, or a third-party package whose dependency resolves to a version the
 * workspace does not resolve for that same parent. The second catches a package locked at several
 * versions landing under the wrong parent. A @makerkit parent's third-party dependencies are
 * catalog entries, which the overrides pin to their single catalog version.
 */
function driftFromLockfile(directory) {
  const documents = readDocuments(join(directory, "pnpm-lock.yaml"));
  const drift = [];
  for (const [name, versions] of resolvedPackages(documents)) {
    if (name.startsWith("@makerkit/")) continue;
    for (const version of versions) {
      if (!workspacePackages.get(name)?.has(version)) {
        drift.push(`installed ${name}@${version}, which the workspace lockfile does not resolve`);
      }
    }
  }
  for (const [parent, dependencies] of resolvedDependencies(documents)) {
    if (parent.startsWith("@makerkit/")) continue;
    const locked = workspaceDependencies.get(parent);
    if (locked === undefined) continue; // Reported above as a version the workspace lacks.
    for (const [dependency, versions] of dependencies) {
      if (dependency.startsWith("@makerkit/")) continue;
      for (const version of versions) {
        if (!locked.get(dependency)?.has(version)) {
          drift.push(
            `${parent} resolved ${dependency}@${version}; the workspace lockfile does not resolve that for it`,
          );
        }
      }
    }
  }
  return drift;
}

// The consumer's resolution starts from no lockfile, so it keeps the workspace's release-age
// floor too.
const { minimumReleaseAge } = readDocuments(join(rootDir, "pnpm-workspace.yaml"))[0];

/** The locked version of a third-party package a consumer project installs directly. */
function lockedVersion(name) {
  const version = lockedVersions[name];
  if (version === undefined) throw new Error(`The workspace lockfile resolves no ${name}`);
  return version;
}

/** Whether a tsc diagnostic belongs to a generated consumer module or a packed @makerkit package. */
function ownDiagnostic(file) {
  return !file.includes("node_modules/") || /node_modules\/@makerkit\/[^/]+\/dist\//.test(file);
}

/** tsc's diagnostics, each with the related-information lines that follow it. */
function parseDiagnostics(output) {
  const diagnostics = [];
  for (const line of output.split("\n")) {
    const file = /^(.+?)\(\d+,\d+\): error /.exec(line)?.[1];
    if (file !== undefined) diagnostics.push({ file, lines: [line] });
    else if (line.trim() !== "") diagnostics.at(-1)?.lines.push(line);
  }
  return diagnostics;
}

/**
 * The platform a package builds for, from the `pack.platform` its vite.config.ts gives tsdown:
 * `neutral` packages must not need Node's types, `node` packages may.
 */
function buildPlatform(packageDir) {
  const config = readFileSync(join(packageDir, "vite.config.ts"), "utf8");
  const platform = /\bplatform:\s*["'](node|neutral|browser)["']/.exec(config)?.[1];
  if (platform === undefined) {
    throw new Error(`${relative(rootDir, packageDir)}/vite.config.ts sets no pack platform`);
  }
  return platform;
}

// Optional peers a package's root entry genuinely needs, so its root-only project keeps them.
const ROOT_OPTIONAL_PEERS = {
  // The root entry is the package's only entry: a Durable Object class over `cloudflare:workers`,
  // which only the Workers types declare.
  "@makerkit/forms-yjs-cloudflare": [WORKERS_TYPES],
  "@makerkit/workflows-cloudflare": [WORKERS_TYPES],
};

/**
 * The consumer projects for one package. The first holds the tarball and every declared peer (a
 * @makerkit peer as its tarball, any other at the locked version) and imports every `exports`
 * subpath. A package with optional peers gets a second project, with only its required peers,
 * that imports the root entry alone, so an optional peer cannot leak into `.`.
 */
function consumerProjects({ name, manifest, platform }, tarballs) {
  const optional = Object.entries(manifest.peerDependenciesMeta ?? {})
    .filter(([, meta]) => meta?.optional === true)
    .map(([peer]) => peer);
  const peers = Object.keys(manifest.peerDependencies ?? {});
  const subpaths = Object.keys(manifest.exports ?? {}).filter((path) => path !== "./package.json");
  const slug = name.replace("@makerkit/", "");
  const projects = [{ slug, peers, subpaths }];
  if (optional.length > 0) {
    const kept = ROOT_OPTIONAL_PEERS[name] ?? [];
    projects.push({
      slug: `${slug}--root`,
      peers: peers.filter((peer) => !optional.includes(peer) || kept.includes(peer)),
      subpaths: ["."],
    });
  }
  return projects.map((project) => {
    const dependencies = { [name]: tarballs[name] };
    for (const peer of project.peers) dependencies[peer] = tarballs[peer] ?? lockedVersion(peer);
    // Workers types replace Node's globals; a neutral package must compile without either.
    const kind = dependencies[WORKERS_TYPES] !== undefined ? "workers" : platform;
    if (kind === "node") dependencies["@types/node"] = lockedVersion("@types/node");
    const specifiers = project.subpaths.map((path) =>
      path === "." ? name : `${name}${path.slice(1)}`,
    );
    return { ...project, kind, dependencies, specifiers };
  });
}

// The ambient types and libraries each kind of program compiles with. A neutral package runs on
// any runtime with the web platform APIs, which TypeScript's `dom` library declares.
const PROGRAM_KINDS = {
  node: { reference: "node", lib: ["es2023"] },
  workers: { reference: WORKERS_TYPES, lib: ["es2023"] },
  neutral: { reference: undefined, lib: ["es2023", "dom"] },
};

/** Writes a tsconfig for one tsc program and returns its path. */
function writeConfig(directory, program, kind, files) {
  const config = join(directory, `tsconfig.${program}.json`);
  writeFileSync(
    config,
    JSON.stringify({
      compilerOptions: {
        strict: true,
        exactOptionalPropertyTypes: true,
        noUncheckedIndexedAccess: true,
        verbatimModuleSyntax: true,
        module: "nodenext",
        moduleResolution: "nodenext",
        target: "es2023",
        lib: PROGRAM_KINDS[kind].lib,
        // Each entry references its own project's ambient types.
        types: [],
        skipLibCheck: false,
        noEmit: true,
      },
      files,
    }),
  );
  return config;
}

const OWN_PACKAGE_ROOT = /^(.*\/node_modules\/@makerkit\/[^/]+)\/dist\//;
// tsc exits 0 without errors and 1 or 2 with them; anything else means it did not finish.
const TSC_FINISHED = new Set([0, 1, 2]);

/**
 * Every bare module name a packed @makerkit declaration asks tsc to resolve, by the installed
 * package root it asks from, read from tsc's own resolution trace: imports, re-exports, type
 * queries, `import x = require()`, reference directives and `declare module` augmentations alike.
 * Each entry imports its package, so a trace that shows no request from some entry means tsc
 * did not trace it, and the probes would check nothing.
 */
function traceModuleRequests(directory, config, entries) {
  const result = spawnSync(bin("tsc"), ["-p", config, "--traceResolution", "--pretty", "false"], {
    cwd: directory,
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (!TSC_FINISHED.has(result.status ?? -1)) {
    throw new Error(
      `tsc's trace pass for ${config} exited with ${result.status ?? result.signal}:\n${result.stderr}`,
    );
  }
  const requests = new Map();
  const tracedEntries = new Set();
  for (const [, name, from] of result.stdout.matchAll(
    /^======== Resolving (?:module|type reference directive) '([^']+)' from '([^']+)'/gm,
  )) {
    const entry = entries.find((file) => from?.endsWith(`/${file}`));
    if (entry !== undefined) tracedEntries.add(entry);
    const root = OWN_PACKAGE_ROOT.exec(from ?? "")?.[1];
    if (root === undefined || name === undefined || name.startsWith(".")) continue;
    requests.set(root, new Set([...(requests.get(root) ?? []), name]));
  }
  const untraced = entries.filter((entry) => !tracedEntries.has(entry));
  if (untraced.length > 0) {
    throw new Error(`tsc's trace pass shows no module request from ${untraced.join(", ")}`);
  }
  return requests;
}

/**
 * Writes a probe declaration into each installed package that imports every module name the
 * package's declarations requested, and returns the probes' paths. tsc reports an unresolvable
 * name in an import as TS2307, but a `declare module "x"` augmentation of a module it cannot
 * find passes silently in a declaration file; the probe asks the same question from the same
 * place as an import. A name an ambient declaration provides, such as `cloudflare:workers` from
 * the Workers types, resolves in the probe as it did in the package.
 */
function writeProbes(requests) {
  const probes = [];
  for (const [root, names] of requests) {
    const source = [...names].map(
      (name, index) =>
        `import type * as probe${index} from ${JSON.stringify(name)};\n` +
        `export type Probe${index} = typeof probe${index};\n`,
    );
    const probe = join(root, "dist", "check-pack-probe.d.mts");
    writeFileSync(probe, source.join(""));
    probes.push(probe);
  }
  return probes;
}

/** Directories above `directory` that hold a node_modules folder module lookup would reach. */
function enclosingNodeModules(directory) {
  const found = [];
  for (let parent = dirname(directory); ; parent = dirname(parent)) {
    if (existsSync(join(parent, "node_modules"))) found.push(join(parent, "node_modules"));
    if (dirname(parent) === parent) return found;
  }
}

// What the consumer's layout relies on, passed on the command line too, because a user's
// .npmrc or an `npm_config_*` variable outranks pnpm-workspace.yaml.
const LAYOUT_FLAGS = [
  "--config.node-linker=isolated",
  "--config.hoist=false",
  "--config.shamefully-hoist=false",
  "--config.public-hoist-pattern=",
  "--config.hoist-pattern=",
  "--config.auto-install-peers=false",
  "--config.dedupe-peer-dependents=false",
];

/**
 * Installs the tarballs into a consumer workspace with projects per package and compiles a
 * module per project that imports its `exports` subpaths. The root holds no dependencies, the
 * layout is isolated and nothing is hoisted, so the only packages above a tarball's installed
 * path are the ones its manifest declares: any other import fails to resolve with TS2307,
 * whatever its syntax. Returns the problems found. Diagnostics in third-party declarations are
 * dropped: some (PGlite's, for one) only compile with DOM and Emscripten types loaded, and a
 * consumer's own skipLibCheck hides them. Syntax errors are kept wherever they are.
 *
 * Node programs share one tsc run. Each neutral or Workers project compiles alone, because
 * ambient types are program-wide: a neighbour's dependency that loads Node's types (pg's do)
 * would otherwise give a neutral package Node's globals.
 */
function compileConsumer(directory, packages) {
  const outside = enclosingNodeModules(directory);
  if (outside.length > 0) {
    return [
      `node_modules above the consumer would resolve undeclared imports: ${outside.join(", ")}; set TMPDIR to a directory without one`,
    ];
  }
  const tarballs = Object.fromEntries(
    packages.map(({ name, tarball }) => [name, `file:${tarball}`]),
  );
  writeFileSync(join(directory, "package.json"), JSON.stringify({ private: true }));
  // Unpublished: resolve each package's @makerkit dependencies to their tarballs too.
  writeFileSync(
    join(directory, "pnpm-workspace.yaml"),
    JSON.stringify({
      packages: ["p/*"],
      nodeLinker: "isolated",
      hoist: false,
      shamefullyHoist: false,
      hoistPattern: [],
      publicHoistPattern: [],
      // A consumer installs peers itself. With either setting on, pnpm gives a root-only
      // project the same package instance as a project that installs the optional peers, so
      // the root entry would see them.
      autoInstallPeers: false,
      dedupePeerDependents: false,
      minimumReleaseAge,
      overrides: { ...lockedVersions, ...tarballs },
    }),
  );

  const programs = new Map();
  for (const pkg of packages) {
    for (const project of consumerProjects(pkg, tarballs)) {
      const projectDir = join(directory, "p", project.slug);
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(
        join(projectDir, "package.json"),
        JSON.stringify({
          name: `consumer-${project.slug}`,
          private: true,
          type: "module",
          dependencies: project.dependencies,
        }),
      );
      const { reference } = PROGRAM_KINDS[project.kind];
      const source = project.specifiers.map(
        (specifier, index) =>
          `import type * as entry${index} from ${JSON.stringify(specifier)};\n` +
          `export type Entry${index} = typeof entry${index};\n`,
      );
      // The project's own copy of the ambient types, as its compiler would load them.
      const header = reference === undefined ? "" : `/// <reference types="${reference}" />\n`;
      writeFileSync(join(projectDir, "entry.mts"), `${header}${source.join("")}`);
      const program = project.kind === "node" ? "node" : project.slug;
      const entry = `p/${project.slug}/entry.mts`;
      const files = [...(programs.get(program)?.files ?? []), entry];
      programs.set(program, { kind: project.kind, files });
    }
  }

  execFileSync(
    "pnpm",
    ["install", "--ignore-scripts", "--prefer-offline", "--silent", ...LAYOUT_FLAGS],
    { cwd: directory, stdio: ["ignore", "ignore", "inherit"] },
  );
  const problems = driftFromLockfile(directory);

  for (const [program, { kind, files: entries }] of programs) {
    const config = (files) => writeConfig(directory, program, kind, files);
    const probes = writeProbes(traceModuleRequests(directory, config(entries), entries));
    const result = spawnSync(
      bin("tsc"),
      ["-p", config([...entries, ...probes]), "--pretty", "false"],
      { cwd: directory, encoding: "utf8" },
    );
    if (result.error) throw result.error;
    const diagnostics = parseDiagnostics(result.stdout);
    // A TS1xxx diagnostic means tsc could not parse a file, and it then skips semantic checks,
    // which would hide errors in our own declarations: keep those even for third-party files.
    const kept = diagnostics.filter(
      ({ file, lines }) => ownDiagnostic(file) || /\): error TS1\d{3}:/.test(lines[0] ?? ""),
    );
    for (const { lines } of kept) problems.push(`${program}: tsc ${lines.join("\n")}`);
    if (
      !TSC_FINISHED.has(result.status ?? -1) ||
      (result.status !== 0 && diagnostics.length === 0)
    ) {
      problems.push(`tsc failed without a diagnostic:\n${result.stdout}${result.stderr}`);
    }
  }
  return problems;
}

const scratch = mkdtempSync(join(tmpdir(), "stack-pack-"));
const archives = join(scratch, "archives");
const consumer = join(scratch, "consumer");
mkdirSync(archives);
mkdirSync(consumer);
let failures = 0;
let unbuilt = false;
try {
  const packages = [];
  for (const manifestPath of findPublishedManifests(join(rootDir, "libraries"))) {
    const packageDir = dirname(manifestPath);
    const manifest = readJson(manifestPath);
    const label = `${manifest.name} (${relative(rootDir, packageDir)})`;
    if ((manifest.files ?? []).includes("dist") && !existsSync(join(packageDir, "dist"))) {
      unbuilt = true;
    }
    const tarball = pack(packageDir, archives, manifest);
    packages.push({ name: manifest.name, manifest, tarball, platform: buildPlatform(packageDir) });
    for (const line of await lintTarball(tarball)) {
      console.error(`check-pack: ${label}: publint ${line}`);
      failures++;
    }
    const typesReport = checkTypes(tarball);
    if (typesReport !== undefined) {
      console.error(`check-pack: ${label}: attw found problems\n${typesReport}`);
      failures++;
    }
  }
  checkNpmConsumer(
    packages.map(({ name, manifest, tarball }) => ({ name, version: manifest.version, tarball })),
  );
  for (const problem of compileConsumer(consumer, packages)) {
    console.error(`check-pack: consumer ${problem}`);
    failures++;
  }
  if (failures === 0) {
    console.log(
      `check-pack: ${packages.length} packed tarballs pass publint and attw, and their declarations compile with only their declared dependencies`,
    );
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

if (failures > 0) {
  const hint = unbuilt ? "; some packages have no dist, so run `pnpm build` first" : "";
  console.error(`check-pack: ${failures} problem(s) in packed tarballs${hint}`);
  process.exit(1);
}
