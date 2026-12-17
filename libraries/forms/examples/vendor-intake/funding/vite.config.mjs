import { defineConfig } from "vite-plus";
import { fundingApi } from "./server.mjs";

export default defineConfig({
  plugins: [fundingApi()],
  server: {
    host: "127.0.0.1",
    strictPort: true,
    port: Number(process.env.FUNDING_PORT ?? 4196),
  },
});
