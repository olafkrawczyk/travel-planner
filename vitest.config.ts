import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

const r = (p: string) => resolve(__dirname, p);

export default defineConfig({
  resolve: {
    alias: [
      { find: "@app/domain", replacement: r("packages/domain/src/index.ts") },
      { find: "@app/geo/opening-hours", replacement: r("packages/geo/src/openingHours.ts") },
      { find: "@app/geo", replacement: r("packages/geo/src/index.ts") },
      { find: "@app/solver", replacement: r("packages/solver/src/index.ts") },
      { find: "@app/storage", replacement: r("packages/storage/src/index.ts") },
    ],
  },
  test: {
    include: ["packages/*/src/**/*.test.ts", "packages/*/test/**/*.test.ts", "apps/web/src/**/*.test.ts", "apps/server/src/**/*.test.ts", "apps/web/test/**/*.test.ts"],
    environment: "node",
  },
});
