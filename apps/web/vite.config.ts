import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";
import { fileURLToPath } from "node:url";

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: "autoUpdate",
      // Offline scope: app shell + trip data (IndexedDB lives outside the SW).
      // Map tiles are network-first and never pre-cached.
      workbox: {
        globPatterns: ["**/*.{js,css,html,svg,png,woff2}"],
        // Keep core app shell, maplibre, and solver.worker offline-capable,
        // but skip precaching on-demand sample trip chunks.
        globIgnores: ["**/sample-*.js"],
        navigateFallback: "index.html",
        // Never answer live-share API navigations with the app shell.
        navigateFallbackDenylist: [/^\/api\//],
        runtimeCaching: [
          {
            // Vector tiles: cache-first with a cap, but never precached.
            urlPattern: /^https:\/\/tiles\.openfreemap\.org\/.*/i,
            handler: "CacheFirst",
            options: {
              cacheName: "map-tiles",
              expiration: { maxEntries: 512, maxAgeSeconds: 60 * 60 * 24 * 14 },
            },
          },
          {
            // Google Fonts stylesheet: serve cached immediately, refresh in background.
            urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
            handler: "StaleWhileRevalidate",
            options: {
              cacheName: "google-fonts-stylesheets",
              expiration: { maxEntries: 8, maxAgeSeconds: 60 * 60 * 24 * 30 },
            },
          },
          {
            // Google Fonts font files (immutable hashed URLs): cache-first for 1 year.
            urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
            handler: "CacheFirst",
            options: {
              cacheName: "google-fonts-webfonts",
              cacheableResponse: { statuses: [0, 200] },
              expiration: { maxEntries: 32, maxAgeSeconds: 60 * 60 * 24 * 365 },
            },
          },
        ],
      },
      manifest: {
        name: "Travel Planner",
        short_name: "Trips",
        description: "Day-by-day trip planner with an itinerary solver",
        start_url: "/",
        display: "standalone",
        background_color: "#ffffff",
        theme_color: "#2563eb",
        icons: [
          { src: "icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "icon-512.png", sizes: "512x512", type: "image/png" },
          // NOTE: reuses the existing 512 icon; it does not have the ~40%
          // safe-zone padding a true maskable icon needs, so some OS masks
          // may crop it. Replace with a purpose-built asset when available.
          { src: "icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
        ],
      },
    }),
  ],
  resolve: {
    alias: [
      { find: "@app/domain", replacement: r("../../packages/domain/src/index.ts") },
      { find: "@app/geo/opening-hours", replacement: r("../../packages/geo/src/openingHours.ts") },
      { find: "@app/geo", replacement: r("../../packages/geo/src/index.ts") },
      { find: "@app/solver", replacement: r("../../packages/solver/src/index.ts") },
      { find: "@app/storage", replacement: r("../../packages/storage/src/index.ts") },
    ],
  },
  worker: { format: "es" },
  // Live-share API (apps/server) in dev: `pnpm dev:server` alongside `pnpm dev`.
  server: { proxy: { "/api": { target: "http://localhost:8787" } } },
  build: {
    target: "es2022",
    rollupOptions: {
      output: {
        // Split large lazy dependencies (`maplibre-gl`, `opening_hours`),
        // on-demand sample datasets (`sample-*`), and shared third-party
        // `vendor` code so routine app releases preserve browser/SW caches
        // and the initial boot payload stays small.
        manualChunks(id) {
          const sampleMatch = id.match(/\/src\/samples\/([^/]+)\.ts$/);
          if (sampleMatch) return `sample-${sampleMatch[1]}`;
          if (!id.includes("node_modules")) return undefined;
          if (id.includes("maplibre-gl")) return "maplibre";
          if (id.includes("/node_modules/opening_hours/")) return "opening-hours";
          return "vendor";
        },
      },
    },
  },
});
