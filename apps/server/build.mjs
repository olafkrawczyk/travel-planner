import * as esbuild from "esbuild";
import { fileURLToPath } from "node:url";

const r = (p) => fileURLToPath(new URL(p, import.meta.url));
const isWatch = process.argv.includes("--watch");
const options = {
  entryPoints: [r("./src/main.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile: r("./dist/main.js"),
  alias: { "@app/domain": r("../../packages/domain/src/index.ts") },
  // Bundled CJS deps (and tripStore's createRequire) need `require` in ESM output.
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  minify: !isWatch,
  keepNames: true,
  logLevel: "info",
};

if (isWatch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
} else {
  await esbuild.build(options);
}
