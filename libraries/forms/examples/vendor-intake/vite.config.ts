import { defineConfig } from "vite-plus";
import { vendorApi } from "./src/api.ts";

export default defineConfig({
  plugins: [vendorApi()],
  server: { host: "127.0.0.1", strictPort: true, port: Number(process.env.FIELDWORK_PORT ?? 4175) },
});
