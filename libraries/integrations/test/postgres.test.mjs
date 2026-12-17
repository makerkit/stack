// Entry for the PostgreSQL suite. The suite opens pools at module load, so it is imported only
// when STACK_TEST_DATABASE_URL is set. Locally a missing variable skips with a hint; CI must run it.
import { test } from "node:test";

if (process.env.STACK_TEST_DATABASE_URL) {
  await import("./postgres.suite.mjs");
} else if (process.env.CI) {
  throw new Error("CI requires STACK_TEST_DATABASE_URL");
} else {
  const skip = "Set STACK_TEST_DATABASE_URL to a disposable PostgreSQL database";
  console.log(`SKIP: ${skip}`);
  void test("PostgreSQL suite", { skip }, () => {});
}
