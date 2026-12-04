/**
 * Sub-path the app is served under (e.g. "/jetwall"), or "" at the domain root.
 * Inlined at build time, like Next's own `basePath` (see next.config.ts).
 * `next/link`, `router.push`, `redirect()` and `NextURL` add it automatically; raw `fetch`,
 * `<a href>`, `window.location` and Auth.js redirect targets need `withBase`.
 */
export const BASE_PATH = (process.env.NEXT_PUBLIC_BASE_PATH ?? "").replace(/\/$/, "");

export const withBase = (path: string) => `${BASE_PATH}${path}`;
