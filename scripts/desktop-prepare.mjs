#!/usr/bin/env node
// Builds the self-contained Next.js server that the desktop app (desktop/main.cjs)
// runs: `next build` with standalone output, plus the static assets it serves.
// No .env file is ever bundled; the desktop app passes settings at runtime.
//
//   npm run desktop:prepare
import { execSync } from "node:child_process";
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const standalone = join(root, ".next", "standalone");

rmSync(join(root, ".next"), { recursive: true, force: true });
execSync("npx next build", {
  stdio: "inherit",
  env: { ...process.env, JETWALL_STANDALONE: "1", NEXT_TELEMETRY_DISABLED: "1" },
});

if (!existsSync(join(standalone, "server.js"))) {
  console.error("✗ .next/standalone/server.js is missing; is outputFileTracingRoot set to the project root?");
  process.exit(1);
}
cpSync(join(root, ".next", "static"), join(standalone, ".next", "static"), { recursive: true });
if (existsSync(join(root, "public"))) cpSync(join(root, "public"), join(standalone, "public"), { recursive: true });

// Never ship local secrets.
for (const f of readdirSync(standalone)) {
  if (f.startsWith(".env")) {
    rmSync(join(standalone, f));
    console.log(`  removed ${f} from the bundle`);
  }
}

// Keep the desktop app's version in step with the web app's.
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const desktopPkg = join(root, "desktop", "package.json");
const pkg = JSON.parse(readFileSync(desktopPkg, "utf8"));
if (pkg.version !== version) {
  pkg.version = version;
  writeFileSync(desktopPkg, JSON.stringify(pkg, null, 2) + "\n");
}
console.log(`✓ Desktop server bundle ready in .next/standalone (v${version}).`);
