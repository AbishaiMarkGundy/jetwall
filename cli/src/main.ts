// `jetwall todo`: what's waiting on you on GitHub, in the terminal.
//   Server mode (--server / JETWALL_URL): GET <server>/api/v1/me/actions with your GitHub token.
//   Direct mode: reads GitHub itself with the same rules Jetwall uses.
import { execFileSync } from "node:child_process";
import { actionItems, onlyBuckets, parseBuckets, type ActionsPayload } from "../../src/lib/actions";
import { createGitHubClient, fetchMyRepos, fetchScopedPullRequests } from "../../src/lib/github/fetchers";
import { viewerPerspective } from "../../src/lib/sections";
import type { RepoSlug } from "../../src/lib/types";
import { parseArgs, USAGE, type TodoArgs } from "./args";
import { renderActions } from "./render";

declare const __JETWALL_VERSION__: string;
const VERSION = typeof __JETWALL_VERSION__ === "string" ? __JETWALL_VERSION__ : "dev";

class CliError extends Error {}

/** $GITHUB_TOKEN (or $GH_TOKEN), else `gh auth token`. Never printed. */
function githubToken(): string {
  const env = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
  if (env) return env;
  try {
    const t = execFileSync("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (t) return t;
  } catch {
    /* no gh, or not signed in */
  }
  throw new CliError("No GitHub token. Set GITHUB_TOKEN, or install the GitHub CLI and run `gh auth login`.");
}

async function fromServer(a: TodoArgs, token: string): Promise<ActionsPayload> {
  const url = new URL(`${a.server!.replace(/\/+$/, "")}/api/v1/me/actions`);
  if (a.team) url.searchParams.set("team", a.team);
  if (a.buckets.length) url.searchParams.set("bucket", a.buckets.join(","));
  let res: Response;
  try {
    res = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: "application/json", "user-agent": `jetwall-cli/${VERSION}` } });
  } catch (err) {
    throw new CliError(`Couldn't reach ${url.origin}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const body = (await res.json().catch(() => null)) as (ActionsPayload & { error?: string }) | null;
  if (!res.ok || !body) throw new CliError(body?.error ?? `${url.origin} answered ${res.status}`);
  return body;
}

async function direct(a: TodoArgs, token: string): Promise<ActionsPayload> {
  const client = createGitHubClient(token);
  const repos = (a.repos.length ? a.repos : await fetchMyRepos(client, 25)) as RepoSlug[];
  const payload = await fetchScopedPullRequests(client, repos);
  if (!payload.viewer) throw new CliError(payload.errors[0] ?? "GitHub didn't say who you are");
  const list = onlyBuckets(actionItems(payload.pulls, viewerPerspective(payload.viewer)), parseBuckets(a.buckets));
  return {
    version: 1,
    login: payload.viewer.login,
    generatedAt: new Date().toISOString(),
    ...list,
    ...(payload.errors.length ? { warnings: payload.errors } : {}),
  };
}

async function once(a: TodoArgs, token: string): Promise<string> {
  const p = a.server ? await fromServer(a, token) : await direct(a, token);
  return a.json ? JSON.stringify(p, null, 2) : renderActions(p, { color: a.color, now: Date.now(), buckets: a.buckets });
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const a = parseArgs(argv, process.env, !!process.stdout.isTTY);
  if (a.command === "help") return void process.stdout.write(USAGE), 0;
  if (a.command === "version") return void process.stdout.write(`${VERSION}\n`), 0;
  if (a.command === "error") return void process.stderr.write(`jetwall: ${a.message}\n`), 2;
  try {
    const token = githubToken();
    if (!a.watch) {
      process.stdout.write(`${await once(a, token)}\n`);
      return 0;
    }
    for (;;) {
      let text: string;
      try {
        text = await once(a, token);
      } catch (err) {
        text = `jetwall: ${err instanceof Error ? err.message : String(err)}`;
      }
      if (!a.json && process.stdout.isTTY) process.stdout.write("\u001b[2J\u001b[H");
      process.stdout.write(`${text}\n${a.json ? "" : `\nRefreshing every ${a.watch}s · Ctrl+C to stop\n`}`);
      await new Promise((r) => setTimeout(r, a.watch! * 1000));
    }
  } catch (err) {
    process.stderr.write(`jetwall: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

if (!process.env.VITEST) void main().then((code) => process.exit(code));
