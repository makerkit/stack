import { defineConfig } from "vite-plus";
export default defineConfig({
  test: {
    projects: ["unit", "postgres"].map((name) => ({
      extends: true,
      test: {
        name,
        include: ["test/" + name + "/*.test.ts"],
        testTimeout: 60000,
        hookTimeout: 60000,
      },
    })),
  },
});
