import { connection } from "next/server";
import { meActions } from "@/lib/server/apiV1";

/**
 * What's waiting on the caller: { version: 1, login, counts, items: { review, respond,
 * update, ship } }. Authorization: Bearer $(gh auth token). See README → HTTP API.
 */
export async function GET(req: Request) {
  await connection();
  return meActions(req);
}
