/**
 * The allowed dependency graph (AGENTS.md section 1-2, ARCHITECTURE.md 2.4).
 * This is the single source of truth enforced by `check-deps`.
 */
export type DepType = "dependencies" | "peerDependencies" | "optionalPeers" | "devDependencies";

export interface AllowedDeps {
  readonly dependencies?: readonly string[];
  /** Peer dependencies that must be declared required (not optional). */
  readonly peerDependencies?: readonly string[];
  /** Peer dependencies that must be marked optional in peerDependenciesMeta. */
  readonly optionalPeers?: readonly string[];
  readonly devDependencies?: readonly string[];
}

export const ALLOWED: Readonly<Record<string, AllowedDeps>> = {
  "@makerkit/forms-core": {},
  "@makerkit/forms-yjs": {
    dependencies: ["@makerkit/forms-core"],
    peerDependencies: ["yjs"],
    devDependencies: ["yjs"],
  },
  "@makerkit/forms-yjs-cloudflare": {
    dependencies: ["@makerkit/forms-yjs", "@makerkit/forms-core"],
    peerDependencies: ["yjs"],
    // The declarations extend `DurableObject` from `cloudflare:workers`, which only the Workers
    // types declare.
    optionalPeers: ["@cloudflare/workers-types"],
    devDependencies: [
      "@cloudflare/workers-types",
      "@makerkit/forms",
      "@makerkit/forms-postgres",
      "@makerkit/stack-kit",
      "esbuild",
      "miniflare",
      "pg",
      "yjs",
    ],
  },
  "@makerkit/forms-client": { dependencies: ["@makerkit/forms", "@makerkit/forms-core"] },
  "@makerkit/forms": { dependencies: ["@makerkit/forms-core", "@makerkit/stack-kit"] },
  "@makerkit/forms-postgres": {
    dependencies: ["@makerkit/forms", "@makerkit/stack-kit"],
    optionalPeers: ["pg"],
    devDependencies: ["pg", "@types/pg"],
  },
  "@makerkit/forms-drizzle": {
    // Depends on forms for its public types, so its declarations import them instead of
    // inlining copies.
    dependencies: ["@makerkit/forms", "@makerkit/forms-postgres", "@makerkit/stack-kit"],
    peerDependencies: ["drizzle-orm"],
    devDependencies: ["drizzle-orm", "pg", "@types/pg", "postgres"],
  },
  "@makerkit/forms-testing": {
    dependencies: ["@makerkit/stack-kit"],
    // Peers, so the consumer's tests and the helper share one copy of each Forms package
    // and `instanceof` checks hold (docs/conventions.md section 9).
    peerDependencies: ["@electric-sql/pglite", "@makerkit/forms", "@makerkit/forms-postgres"],
    // The submit handler tests drive the real client transport end to end.
    devDependencies: [
      "@electric-sql/pglite",
      "@makerkit/forms",
      "@makerkit/forms-client",
      "@makerkit/forms-postgres",
    ],
  },
  "@makerkit/forms-example-vendor-intake": {
    dependencies: [
      "@makerkit/forms",
      "@makerkit/forms-client",
      "@makerkit/forms-postgres",
      "@makerkit/stack-kit",
      "@tanstack/react-form",
      "pg",
      "react",
      "react-dom",
      "react-hook-form",
    ],
    devDependencies: [
      "@playwright/test",
      "@types/pg",
      "@types/react",
      "@types/react-dom",
      "vite-plus",
    ],
  },
  "@makerkit/forms-monorepo": {
    devDependencies: [
      "vite-plus",
      "typescript",
      "@types/node",
      "publint",
      "@arethetypeswrong/core",
      "@changesets/cli",
      "@vitest/coverage-v8",
    ],
  },
};

/** Packages that must never (dev)depend on `@makerkit/forms-testing`. */
export const NO_TESTING_DEP: readonly string[] = ["@makerkit/forms-core", "@makerkit/forms"];
export const TESTING_PACKAGE = "@makerkit/forms-testing";
