import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  ALLOWED,
  NO_TESTING_DEP,
  TESTING_PACKAGE,
  type AllowedDeps,
  type DepType,
} from "./allowed.ts";

export interface Violation {
  readonly package: string;
  readonly dependency: string;
  readonly type: DepType | "optionalDependencies";
  readonly message: string;
}

interface PackageJson {
  name?: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

interface WorkspacePackage {
  readonly name: string;
  /** Posix path relative to the repo root; "" for the root package. */
  readonly dir: string;
  readonly json: PackageJson;
}

export function parseWorkspaceGlobs(yaml: string): string[] {
  const globs: string[] = [];
  let inPackages = false;
  for (const raw of yaml.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "").trimEnd();
    if (/^packages\s*:/.test(line)) {
      inPackages = true;
      continue;
    }
    if (!inPackages) continue;
    const m = /^\s+-\s*(.+?)\s*$/.exec(line);
    if (m?.[1]) globs.push(m[1].replace(/^["']|["']$/g, ""));
    else if (line.trim() !== "" && !/^\s/.test(line)) inPackages = false;
  }
  return globs;
}

function readPackage(rootDir: string, dir: string): WorkspacePackage | undefined {
  const file = join(rootDir, dir, "package.json");
  if (!existsSync(file)) return undefined;

  const json = JSON.parse(readFileSync(file, "utf8")) as PackageJson;
  return { name: json.name ?? dir, dir, json };
}

/** Workspace package directories, in the order the globs list them (only `dir/*` globs). */
function workspaceDirs(rootDir: string, familyDir?: string): string[] {
  const workspaceRoot = familyDir === undefined ? rootDir : join(rootDir, "../..");
  const workspaceFile = join(workspaceRoot, "pnpm-workspace.yaml");
  if (!existsSync(workspaceFile)) return [];

  const dirs: string[] = [];
  for (const pattern of parseWorkspaceGlobs(readFileSync(workspaceFile, "utf8"))) {
    if (familyDir !== undefined && !pattern.startsWith(`${familyDir}/`)) continue;
    const glob = familyDir === undefined ? pattern : pattern.slice(familyDir.length + 1);
    if (!glob.endsWith("/*")) continue;

    const base = glob.slice(0, -2);
    const abs = join(rootDir, base);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) continue;

    for (const entry of readdirSync(abs).sort()) {
      dirs.push(`${base}/${entry}`);
    }
  }
  return dirs;
}

/** The root package first, then every workspace package that has a package.json. */
function discover(rootDir: string, familyDir?: string): WorkspacePackage[] {
  const packages: WorkspacePackage[] = [];
  for (const dir of ["", ...workspaceDirs(rootDir, familyDir)]) {
    const pkg = readPackage(rootDir, dir);
    if (pkg) packages.push(pkg);
  }
  return packages;
}

type Area = "root" | "packages" | "tools" | "other";

function area(pkg: WorkspacePackage): Area {
  if (pkg.dir === "") return "root";
  if (pkg.dir.startsWith("packages/")) return "packages";
  if (pkg.dir.startsWith("tools/")) return "tools";
  return "other";
}

type DependencyGroup = [Violation["type"], Record<string, string>];

/** Groups a manifest's dependencies; each peer is classified as required or optional. */
function dependencyGroups(json: PackageJson): DependencyGroup[] {
  const groups: DependencyGroup[] = [
    ["dependencies", json.dependencies ?? {}],
    ["devDependencies", json.devDependencies ?? {}],
    ["optionalDependencies", json.optionalDependencies ?? {}],
  ];

  const optionalMeta = json.peerDependenciesMeta ?? {};
  for (const [name, range] of Object.entries(json.peerDependencies ?? {})) {
    const type = optionalMeta[name]?.optional ? "optionalPeers" : "peerDependencies";
    groups.push([type, { [name]: range }]);
  }
  return groups;
}

/** Message for a dependency missing from the allowed list, or undefined when it is listed. */
function unlistedDependencyMessage(
  allowed: AllowedDeps,
  type: Violation["type"],
  dep: string,
  internal: boolean,
): string | undefined {
  const list =
    type === "optionalDependencies" ? [] : ((allowed[type] as readonly string[] | undefined) ?? []);
  if (list.includes(dep)) return undefined;

  const wrongPeerStatus =
    (type === "peerDependencies" && allowed.optionalPeers?.includes(dep)) ||
    (type === "optionalPeers" && allowed.peerDependencies?.includes(dep));
  const hint = wrongPeerStatus ? " (wrong optional/required peer status)" : "";

  return internal
    ? `disallowed internal dependency edge${hint}`
    : `unlisted third-party dependency${hint}`;
}

/** Internal dependencies must use `workspace:`, third-party ones `catalog:`. */
function versionProtocolMessage(range: string, internal: boolean): string | undefined {
  if (internal) {
    return range.startsWith("workspace:")
      ? undefined
      : `internal dependency must use the workspace: protocol (found "${range}")`;
  }

  return range.startsWith("catalog:")
    ? undefined
    : `third-party dependency must use the catalog: protocol (found "${range}")`;
}

export function checkWorkspace(rootDir: string, familyDir?: string): Violation[] {
  const violations: Violation[] = [];
  const pkgs = discover(rootDir, familyDir);
  const byName = new Map(pkgs.map((p) => [p.name, p]));

  for (const pkg of pkgs) {
    const kind = area(pkg);
    const strict = kind === "root" || kind === "packages";
    const allowed = ALLOWED[pkg.name];
    const fail = (dependency: string, type: Violation["type"], message: string) =>
      violations.push({ package: pkg.name, dependency, type, message });

    if (strict && !allowed) {
      fail(pkg.name, "dependencies", `package "${pkg.name}" is not in allowed graph`);
    }

    for (const [type, deps] of dependencyGroups(pkg.json)) {
      for (const [dep, range] of Object.entries(deps)) {
        const target = byName.get(dep);
        const internal = target !== undefined || dep.startsWith("@makerkit/");

        // Graph rules
        if (kind === "packages" && target && area(target) === "tools") {
          fail(dep, type, `packages/* must not depend on tools/* package "${dep}"`);
        } else if (NO_TESTING_DEP.includes(pkg.name) && dep === TESTING_PACKAGE) {
          fail(
            dep,
            type,
            `"${pkg.name}" must not depend on "${TESTING_PACKAGE}" (devDependency cycle)`,
          );
        } else if (strict && allowed) {
          const message = unlistedDependencyMessage(allowed, type, dep, internal);
          if (message) fail(dep, type, message);
        }

        // Version protocol rules
        if (kind !== "other") {
          const message = versionProtocolMessage(range, internal);
          if (message) fail(dep, type, message);
        }
      }
    }
  }
  return violations;
}

export function formatViolation(v: Violation): string {
  return `${v.package}: ${v.type} "${v.dependency}": ${v.message}`;
}
