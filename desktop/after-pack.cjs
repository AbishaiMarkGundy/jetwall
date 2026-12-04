// electron-builder afterPack hook (runs before code signing): copies the
// standalone Next.js server, node_modules included, into the app's resources.
// extraResources can't be used for this: it always drops node_modules folders.
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const SKIP = [/(^|[\\/])\.env[^\\/]*$/, /[\\/]node_modules[\\/](@img|sharp)([\\/]|$)/]; // secrets; unused native image libs

exports.default = async function afterPack(context) {
  const src = path.join(context.packager.projectDir, ".next", "standalone");
  if (!fs.existsSync(path.join(src, "server.js"))) throw new Error("Run `npm run desktop:prepare` first: .next/standalone/server.js is missing.");
  const resources =
    context.electronPlatformName === "darwin"
      ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, "Contents", "Resources")
      : path.join(context.appOutDir, "resources");
  const dest = path.join(resources, "server");
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(src, dest, {
    recursive: true,
    dereference: true,
    filter: (p) => !SKIP.some((re) => re.test(path.relative(src, p) ? `/${path.relative(src, p)}` : "")),
  });
  console.log(`  • copied server bundle  dest=${path.relative(context.packager.projectDir, dest)}`);
};
