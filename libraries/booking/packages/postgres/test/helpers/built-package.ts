import { existsSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Tests that run or import the built package rely on the task graph to build it first
 * (`test:unit` and `test:integration` depend on `build`). Rebuilding here instead would
 * let parallel test files clean dist/ under each other.
 */
export function assertPackageBuilt(packageRoot: string): void {
  for (const file of ["dist/index.mjs", "dist/cli.mjs"]) {
    if (!existsSync(resolve(packageRoot, file))) {
      throw new Error(
        `Missing ${file}: run the tests through "vp run test:unit" (it builds first).`,
      );
    }
  }
}
