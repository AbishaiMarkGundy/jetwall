#!/usr/bin/env node
// Cross-platform first-run setup (macOS, Windows, Linux): creates .env.local
// from .env.example with a freshly generated JETWALL_AUTH_SECRET. Safe to re-run: an
// existing .env.local is never overwritten.
//
//   npm run setup
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const example = join(root, ".env.example");
const target = join(root, ".env.local");

const [major] = process.versions.node.split(".").map(Number);
if (major < 20) {
  console.error(`jetwall needs Node.js 20 or newer (you have ${process.versions.node}).`);
  process.exit(1);
}

if (existsSync(target)) {
  console.log("✓ .env.local already exists; leaving it untouched.");
} else {
  copyFileSync(example, target);
  const secret = randomBytes(32).toString("base64");
  writeFileSync(target, readFileSync(target, "utf8").replace(/^JETWALL_AUTH_SECRET=.*$/m, `JETWALL_AUTH_SECRET=${secret}`));
  console.log("✓ Created .env.local with a generated JETWALL_AUTH_SECRET.");
}

console.log(`
Next steps
  1. (optional) Fill in GitHub OAuth or GITHUB_TOKEN, and Slack, in .env.local
  2. npm run dev      → http://localhost:3000  (starts in Demo Mode, no tokens needed)
     or npm run local → production build + server on http://localhost:3000
`);
