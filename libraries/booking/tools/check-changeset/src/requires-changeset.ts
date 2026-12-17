/**
 * Pure changeset policy (ADR-0014): a change under a published package needs a
 * new `.changeset/*.md` file. Private packages (`testing`, `tools/*`) and root
 * files are exempt. No git or filesystem access happens here.
 */

/** Published package directories (repo-relative, trailing slash) and their npm names. */
export const PUBLISHED_PACKAGE_DIRS: ReadonlyArray<{ dir: string; name: string }> = [
  { dir: "packages/core/", name: "@makerkit/booking-core" },
  { dir: "packages/booking/", name: "@makerkit/booking" },
  { dir: "packages/postgres/", name: "@makerkit/booking-postgres" },
  { dir: "packages/drizzle/", name: "@makerkit/booking-drizzle" },
  { dir: "packages/webhooks/", name: "@makerkit/booking-webhooks" },
];

export interface ChangesetRequirement {
  /** True when no published package changed, or a new changeset file is among the changes. */
  ok: boolean;
  /** Published packages with at least one changed file, in declaration order. */
  packages: string[];
}

const CHANGESET_FILE = /^\.changeset\/[^/]+\.md$/;

/** A changeset is a top-level `.changeset/*.md` file other than the generated README. */
export function isChangesetFile(path: string): boolean {
  return CHANGESET_FILE.test(path) && path !== ".changeset/README.md";
}

export function requiresChangeset(changedFiles: readonly string[]): ChangesetRequirement {
  const normalized = changedFiles.map((file) => file.replace(/\\/g, "/").replace(/^\.\//, ""));

  const packages = PUBLISHED_PACKAGE_DIRS.filter(({ dir }) =>
    normalized.some((file) => file.startsWith(dir)),
  ).map(({ name }) => name);

  if (packages.length === 0) {
    return { ok: true, packages };
  }

  const hasChangeset = normalized.some(isChangesetFile);
  return { ok: hasChangeset, packages };
}
