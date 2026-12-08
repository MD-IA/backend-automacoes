import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// O build vai direto para dist/painel do hub, que serve o painel na mesma origem da API.
// Em desenvolvimento, /api é repassado para o hub local (npm run dev na raiz).
export default defineConfig({
  plugins: [react()],
  build: { outDir: "../dist/painel", emptyOutDir: true },
  server: {
    proxy: { "/api": process.env.HUB_URL ?? "http://127.0.0.1:3000" },
  },
});
