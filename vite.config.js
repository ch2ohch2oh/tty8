import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  server: { port: 1428, strictPort: true },
  build: { target: "safari15", outDir: "dist" },
});
