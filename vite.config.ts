import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  root: "src/web",
  plugins: [react(), tailwindcss()],
  server: {
    port: 20241,
    strictPort: true,
    proxy: {
      "/api": "http://localhost:20128",
      "/v1": "http://localhost:20128",
    },
  },
  build: { outDir: "../../dist/web", emptyOutDir: true },
});
