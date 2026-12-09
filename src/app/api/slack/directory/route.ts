import { connection } from "next/server";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";
import { directoryGet, directoryPost } from "@/lib/server/directoryApi";

/** The Slack directory index's status (?teamId= for a team's own Slack app). */
export async function GET(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  await connection();
  return directoryGet(req);
}

/** Approvers: rebuild the Slack directory index now (once per 10 minutes). */
export async function POST(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  return directoryPost(req);
}
