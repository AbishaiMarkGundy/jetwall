import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Self-contained server bundle for the Docker image / Kubernetes (the
  // Dockerfile sets JETWALL_STANDALONE=1). Local `npm start` keeps `next start`.
  output: process.env.JETWALL_STANDALONE === "1" ? "standalone" : undefined,
  // Serve under a sub-path (e.g. https://host/jetwall). Build-time only.
  basePath: process.env.NEXT_PUBLIC_BASE_PATH?.replace(/\/$/, "") || undefined,
  // Trace from this project, not a parent folder that happens to have a lockfile,
  // so the standalone bundle always has server.js at its root.
  outputFileTracingRoot: process.cwd(),
  cacheComponents: true,
  // Per-user data: never let a shared proxy, ingress or CDN cache API responses.
  async headers() {
    return [
      {
        source: "/api/:path*",
        headers: [
          { key: "Cache-Control", value: "private, no-store, max-age=0" },
          { key: "Vary", value: "Cookie, Authorization" },
        ],
      },
    ];
  },
  partialPrefetching: true,
  turbopack: {
    root: process.cwd(),
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
