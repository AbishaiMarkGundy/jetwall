// `jetwall` command-line arguments. Pure (tested).

export interface TodoArgs {
  command: "todo";
  json: boolean;
  /** Seconds between refreshes; null = run once. */
  watch: number | null;
  team: string | null;
  server: string | null;
  repos: string[];
  buckets: string[];
  color: boolean;
}

export type Parsed = TodoArgs | { command: "help" } | { command: "version" } | { command: "error"; message: string };

export const USAGE = `jetwall: your GitHub pull request to-do list

Usage:
  jetwall todo [options]

What's waiting on you, in four buckets:
  review   reviews requested from you or your team, and new commits since you reviewed
  respond  your PRs with changes requested or review threads waiting on your reply
  update   your PRs with merge conflicts, failing CI, a branch behind, or evicted from the queue
  ship     your PRs that are approved and green

Options:
  --server <url>     Ask a Jetwall server (GET /api/v1/me/actions). Default: $JETWALL_URL.
                     Without one, jetwall reads GitHub directly.
  --repos <list>     Direct mode: owner/repo,owner/repo (default: $JETWALL_REPOS, else the
                     repos you're most involved in)
  --team <name>      A Jetwall team's view instead of yours (server mode)
  --bucket <list>    Only these buckets, e.g. review,update
  --json             Print JSON (the API's shape) instead of a list
  --watch[=<secs>]   Refresh every <secs> seconds (default 60)
  --no-color         Plain output
  -h, --help         This help
  -v, --version      The version

GitHub token: $GITHUB_TOKEN, else \`gh auth token\` (GitHub CLI).
`;

const BUCKETS = ["review", "respond", "update", "ship"];

export function parseArgs(argv: readonly string[], env: Record<string, string | undefined> = {}, isTTY = false): Parsed {
  const out: TodoArgs = {
    command: "todo",
    json: false,
    watch: null,
    team: null,
    server: env.JETWALL_URL?.trim() || null,
    repos: (env.JETWALL_REPOS ?? "").split(/[\s,]+/).filter(Boolean),
    buckets: [],
    color: isTTY && !env.NO_COLOR,
  };
  const args = [...argv];
  const cmd = args[0] && !args[0].startsWith("-") ? args.shift() : "todo";
  if (cmd === "help") return { command: "help" };
  if (cmd !== "todo") return { command: "error", message: `Unknown command "${cmd}". Try: jetwall todo` };
  const value = (flag: string, inline: string | undefined): string | { error: string } => {
    const v = inline ?? args.shift();
    return v === undefined || v.startsWith("--") ? { error: `${flag} needs a value` } : v;
  };
  while (args.length) {
    const a = args.shift()!;
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
    switch (flag) {
      case "-h":
      case "--help":
        return { command: "help" };
      case "-v":
      case "--version":
        return { command: "version" };
      case "--json":
        out.json = true;
        break;
      case "--no-color":
        out.color = false;
        break;
      case "--watch": {
        const secs = inline === undefined ? 60 : Number(inline);
        if (!Number.isFinite(secs) || secs < 10) return { command: "error", message: "--watch needs at least 10 seconds" };
        out.watch = Math.round(secs);
        break;
      }
      case "--team":
      case "--server":
      case "--repos":
      case "--bucket": {
        const v = value(flag, inline);
        if (typeof v !== "string") return { command: "error", message: v.error };
        if (flag === "--team") out.team = v;
        if (flag === "--server") out.server = v;
        if (flag === "--repos") out.repos = v.split(/[\s,]+/).filter(Boolean);
        if (flag === "--bucket") {
          const list = v.split(",").map((b) => b.trim().toLowerCase()).filter(Boolean);
          const bad = list.find((b) => !BUCKETS.includes(b));
          if (bad) return { command: "error", message: `Unknown bucket "${bad}" (review, respond, update, ship)` };
          out.buckets = list;
        }
        break;
      }
      default:
        return { command: "error", message: `Unknown option ${a}. Try: jetwall --help` };
    }
  }
  if (out.server && !/^https?:\/\//.test(out.server)) return { command: "error", message: "--server must be an http(s) URL" };
  if (out.team && !out.server) return { command: "error", message: "--team needs a Jetwall server (--server or JETWALL_URL)" };
  const badRepo = out.repos.find((r) => !/^[\w.-]+\/[\w.-]+$/.test(r));
  if (badRepo) return { command: "error", message: `"${badRepo}" isn't owner/repo` };
  return out;
}
