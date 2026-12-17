import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";

// The assigned workflow file is in the unit project; keep real database setup separate.
export default defineConfig({
  root: fileURLToPath(new URL("../../../", import.meta.url)),
  test: {
    name: "drizzle-kit-integration",
    include: ["test/fixtures/drizzle-kit/postgres.integration.ts"],
    globalSetup: ["@makerkit/booking-testing/integration"],
    testTimeout: 120_000,
  },
});
