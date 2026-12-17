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
  "@makerkit/booking-core": {
    // stack-kit's root entry is dependency-free and platform-neutral; it supplies StackError.
    dependencies: ["temporal-polyfill", "@makerkit/stack-kit"],
    devDependencies: ["fast-check", "vite-plus"],
  },
  "@makerkit/booking": {
    dependencies: ["@makerkit/booking-core", "@standard-schema/spec"],
    // fast-check: founder-approved 2026-11-16 for service-level S1 property tests (PRD 11 US021).
    devDependencies: ["vite-plus", "fast-check"],
  },
  "@makerkit/booking-postgres": {
    // stack-kit supplies SqlExecutor, the driver executors, the migrator and createTestDatabase.
    dependencies: ["kysely", "@makerkit/stack-kit"],
    peerDependencies: ["@makerkit/booking"],
    // PGlite is needed only by the `./testing` subpath (createTestBooking).
    optionalPeers: ["pg", "@electric-sql/pglite"],
    devDependencies: [
      "@makerkit/booking",
      "@makerkit/booking-testing",
      "pg",
      "@types/pg",
      "vite-plus",
      // Founder-approved 2026-11-16 (PRD 09): driver recipes and the Workers smoke test.
      "postgres",
      "@electric-sql/pglite",
      "wrangler",
    ],
  },
  "@makerkit/booking-drizzle": {
    dependencies: ["@makerkit/booking-postgres", "@makerkit/stack-kit"],
    peerDependencies: ["@makerkit/booking", "drizzle-orm"],
    devDependencies: [
      "@makerkit/booking",
      "@makerkit/booking-testing",
      "@makerkit/booking-postgres",
      "drizzle-orm",
      "pg",
      "@types/pg",
      "vite-plus",
      // Founder-approved 2026-11-16 (PRD 10 DEC002): drizzle-kit workflow, driver and Workers tests.
      "drizzle-kit",
      "@electric-sql/pglite",
      "postgres",
      "wrangler",
    ],
  },
  "@makerkit/booking-webhooks": {
    devDependencies: [
      "@makerkit/booking-postgres",
      "@makerkit/booking-testing",
      "@makerkit/stack-kit",
      "pg",
      "@types/pg",
    ],
  },
  "@makerkit/booking-testing": {
    // fast-check approved for the conformance properties (PRD 12 DEC008, Q001).
    dependencies: ["@makerkit/booking-core", "fast-check"],
    // The suite registers tests with the host's runner, and only `./integration` needs pg.
    // `@makerkit/booking` is a peer so the suite and the adapter under test share one copy
    // (and one BookingError class). `./integration`'s declarations name pg's types, which pg
    // itself does not ship, so `@types/pg` is an optional peer beside it.
    peerDependencies: ["@makerkit/booking", "vite-plus"],
    optionalPeers: ["pg", "@types/pg"],
    devDependencies: ["@makerkit/booking", "pg", "@types/pg", "vite-plus"],
  },
  "@makerkit/booking-monorepo": {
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

/** Packages that must never (dev)depend on `@makerkit/booking-testing`. */
export const NO_TESTING_DEP: readonly string[] = ["@makerkit/booking-core", "@makerkit/booking"];
export const TESTING_PACKAGE = "@makerkit/booking-testing";
