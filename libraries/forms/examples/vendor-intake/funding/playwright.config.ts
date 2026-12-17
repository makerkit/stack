import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: "funding.spec.ts",
  workers: 1,
  use: {
    baseURL: `http://127.0.0.1:${process.env.FUNDING_PORT ?? 4196}`,
    trace: "retain-on-failure",
  },
});
