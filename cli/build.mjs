// Bundle the CLI (and the parts of Jetwall it uses) into one dependency-free file.
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
await build({
  entryPoints: [fileURLToPath(new URL("./src/main.ts", import.meta.url))],
  outfile: fileURLToPath(new URL("./dist/jetwall.mjs", import.meta.url)),
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  banner: { js: "#!/usr/bin/env node" },
  define: { __JETWALL_VERSION__: JSON.stringify(version) },
  legalComments: "none",
  logLevel: "warning",
});
console.log(`built cli/dist/jetwall.mjs (jetwall ${version})`);
