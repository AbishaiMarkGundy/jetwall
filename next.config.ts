import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Self-contained server bundle for the Docker image / Kubernetes (the
  // Dockerfile sets JETWALL_STANDALONE=1). Local `npm start` keeps `next start`.
  output: process.env.JETWALL_STANDALONE === "1" ? "standalone" : undefined,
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
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
