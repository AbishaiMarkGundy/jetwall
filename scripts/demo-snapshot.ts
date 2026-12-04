// Refreshes the read-only snapshot of real public PRs that Demo Mode shows next to
// its sample data. It only reads from GitHub. Run it with any GitHub token, e.g.:
//   GITHUB_TOKEN=$(gh auth token) npx -y tsx scripts/demo-snapshot.ts
// Writes src/lib/demo-snapshot/{meta,data}.json. Commit both.
import { writeFileSync, mkdirSync } from "node:fs";
import { createGitHubClient, fetchMergedHistory } from "@/lib/github/fetchers";
import { mapPullRequest } from "@/lib/github/mappers";
import { PR_FIELDS } from "@/lib/github/queries";
import type { MergedPullRequest, PullRequest, RepoSlug } from "@/lib/types";

const REPOS: RepoSlug[] = [
  "facebook/react",
  "vercel/next.js",
  "microsoft/vscode",
  "rust-lang/rust",
  "python/cpython",
  "nodejs/node",
  "kubernetes/kubernetes",
  "hashicorp/terraform",
  // Not torvalds/linux: it has no pull requests on GitHub (kernel patches go by email).
];
const OPEN_PER_REPO = 15; // fetched; bot-authored PRs are then dropped
const MERGED_PER_REPO = 40;
const HISTORY_DAYS = 30;
const OUT = new URL("../src/lib/demo-snapshot/", import.meta.url);

// The app's PR fragment, trimmed: the full one (40 threads x 25 comments) times out on very busy repos.
const SLIM_FIELDS = PR_FIELDS.replace("reviewRequests(first: 20)", "reviewRequests(first: 10)")
  .replace("reviews(last: 40)", "reviews(last: 12)")
  .replace("reviewThreads(first: 40)", "reviewThreads(first: 6)")
  .replace("comments(first: 25)", "comments(first: 3)");
const OPEN_QUERY = `query DemoOpen($o: String!, $n: String!) {
  repository(owner: $o, name: $n) {
    pullRequests(states: OPEN, first: ${OPEN_PER_REPO}, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ...JetwallPr } }
  }
}
${SLIM_FIELDS}`;

/** Automation accounts: kept out so the demo's people, leaderboard and teams are humans. */
const BOT = /\[bot\]$|bot$|^bors$|^rust-timer$|^rustbot$|copilot|^vercel(-fleet-prod)?$|^miss-islington$|^dependabot|^renovate|^github-actions|^k8s-ci-robot$|^netlify$/i;
const human = (login: string) => !!login && login !== "ghost" && !BOT.test(login);

/** Up to n items spread evenly through a list (keeps the 30-day history even, not just the last week). */
function spread<T>(items: T[], n: number): T[] {
  if (items.length <= n) return items;
  return Array.from({ length: n }, (_, i) => items[Math.floor((i * items.length) / n)]);
}

const excerpt = (s: string, n = 160) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** Only what the demo renders: no emails, no avatar URLs (the demo makes no outbound requests), short comment excerpts. */
function slimPull(p: PullRequest): PullRequest {
  return {
    ...p,
    author: { login: p.author.login, avatarUrl: "" },
    reviewRequests: p.reviewRequests.filter((r) => r.kind === "team" || human(r.login)),
    reviews: p.reviews.filter((r) => human(r.author)).slice(-12),
    reviewThreads: p.reviewThreads.slice(0, 6).map((t) => ({
      ...t,
      comments: t.comments.slice(0, 3).map((c) => ({ ...c, body: excerpt(c.body.replace(/\s+/g, " ")) })),
    })),
  };
}

function slimMerged(m: MergedPullRequest): MergedPullRequest {
  return { ...m, reviews: m.reviews.filter((r) => human(r.author)).slice(0, 8) };
}

async function main() {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("Set GITHUB_TOKEN (e.g. GITHUB_TOKEN=$(gh auth token)).");
  const client = createGitHubClient(token);
  const capturedAt = new Date().toISOString();

  const errors: string[] = [];
  const open: PullRequest[] = [];
  for (const repo of REPOS) {
    const [o, n] = repo.split("/");
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const data: any = await client(OPEN_QUERY, { o, n }); // eslint-disable-line @typescript-eslint/no-explicit-any
        const nodes = (data?.repository?.pullRequests?.nodes ?? []).filter(Boolean);
        open.push(...nodes.map((raw: unknown) => slimPull(mapPullRequest(raw, repo))).filter((p: PullRequest) => human(p.author.login)));
        break;
      } catch (err) {
        if (attempt === 3) errors.push(`${repo}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  const history = await fetchMergedHistory(client, REPOS, HISTORY_DAYS, 4);
  errors.push(...history.errors);
  const merged: MergedPullRequest[] = REPOS.flatMap((repo) => spread(history.merged.filter((m) => m.repo === repo && human(m.author)), MERGED_PER_REPO).map(slimMerged));

  const repos = REPOS.filter((r) => open.some((p) => p.repo === r) || merged.some((m) => m.repo === r));
  const authors = [...new Set([...open.map((p) => p.author.login), ...merged.map((m) => m.author)])]
    .filter(human)
    .sort((a, b) => a.localeCompare(b));

  mkdirSync(OUT, { recursive: true });
  writeFileSync(new URL("meta.json", OUT), `${JSON.stringify({ capturedAt, repos, authors }, null, 2)}\n`);
  writeFileSync(new URL("data.json", OUT), `${JSON.stringify({ capturedAt, pulls: open, merged })}\n`);
  console.log(`Saved ${open.length} open and ${merged.length} merged PRs from ${repos.length} repos (${authors.length} authors).`);
  if (errors.length) console.warn(`GitHub reported:\n- ${errors.join("\n- ")}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
