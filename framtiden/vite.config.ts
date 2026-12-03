import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";

/* Framtiden Byggutveckling planner: its own front end (own design, own port)
   on the SAME calculations and data code as the main planner. Everything under
   `@planner/` is imported straight from ../frontend/src - the simulations,
   Wikells, carbon, costs, the project store - so a fix there reaches both apps.
   Only the interface lives here. Packages come from the main planner's
   node_modules (linked), so there is one React. */
const PLANNER_SRC = path.resolve(process.cwd(), "..", "frontend", "src");
/* Framtiden runs its OWN backend from this branch (2026-12-03, like Poseidon on
   :8012): `backend/` of the Framtiden_Byggutveckling worktree on :8013, so every
   Framtiden endpoint lives on this branch and the main planner's backend stays
   untouched. On a server, point VITE_API_PROXY_TARGET (or a reverse proxy) at it. */
const API = process.env.VITE_API_PROXY_TARGET || "http://localhost:8013";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { "@planner": PLANNER_SRC },
    dedupe: ["react", "react-dom", "zustand", "react-router-dom", "leaflet", "react-leaflet"],
  },
  // The planner's logos and static files (Chalmers marks, org logos).
  publicDir: path.resolve(process.cwd(), "public"),
  server: {
    port: 5176,          // 5175 is taken on this machine by another planner instance
    strictPort: true,
    // As for Poseidon: native file events were missed on this Windows setup.
    watch: { usePolling: true, interval: 400 },
    fs: { strict: false },
    proxy: { "/api": { target: API, changeOrigin: true } },
  },
});
