import { NextRequest } from "next/server";
import { handlers } from "@/auth";
import { BASE_PATH } from "@/lib/basePath";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";

// Route handlers see the URL without Next's basePath, but Auth.js matches actions
// against its own basePath (which includes it), so put the prefix back.
function withBasePath(handler: (req: NextRequest) => Promise<Response>) {
  return (req: NextRequest) => {
    if (DEMO_ONLY) return Promise.resolve(demoOnlyResponse());
    if (!BASE_PATH) return handler(req);
    const url = new URL(req.url);
    if (!url.pathname.startsWith(`${BASE_PATH}/`)) url.pathname = BASE_PATH + url.pathname;
    return handler(new NextRequest(url, req));
  };
}

export const GET = withBasePath(handlers.GET);
export const POST = withBasePath(handlers.POST);
