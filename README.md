# jetwall

A Tron-inspired, team-first PR workspace for GitHub. It combines a PR inbox, a Jira- and ADO-style sprint board, a live merge-queue view, team insights, and Slack nudges and daily digests.

It's free and open source, and it is built directly on GitHub's GraphQL API with **zero database**.

![The PR inbox: sections for you or your team](docs/screenshots/inbox.png)

## Download the desktop app

The quickest way to try it. No Node.js, Docker or tokens needed.

| | |
|---|---|
| **macOS, Apple silicon (M1 and later)** | [jetwall-mac-arm64.dmg](https://github.com/AbishaiMarkGundy/jetwall/releases/latest/download/jetwall-mac-arm64.dmg) |
| **macOS, Intel** | [jetwall-mac-x64.dmg](https://github.com/AbishaiMarkGundy/jetwall/releases/latest/download/jetwall-mac-x64.dmg) |
| **Windows 10/11** | [jetwall-windows-x64-setup.exe](https://github.com/AbishaiMarkGundy/jetwall/releases/latest/download/jetwall-windows-x64-setup.exe) |

- **It opens in Demo Mode.** If the [GitHub CLI](https://cli.github.com) is installed and signed in (`gh auth login`), jetwall uses that login and shows your real repos. Signed in after launching? Use **Jetwall → Restart Server**.
- **Everything stays on your machine.** The app runs jetwall's server on `127.0.0.1` only. Your teams are saved in the app's data folder. Slack and other settings go in **Jetwall → Open Settings File…** (`jetwall.env`).
- **The builds aren't signed with an Apple or Microsoft certificate yet.**
  - **macOS:** drag jetwall to Applications. The first time, right-click it → **Open**, or go to System Settings → Privacy & Security → **Open Anyway**.
  - **Windows:** if SmartScreen appears, click **More info → Run anyway**.

All versions are on the [Releases](https://github.com/AbishaiMarkGundy/jetwall/releases) page.

## Run it from source

| Where | How |
|---|---|
| **macOS / Linux** | `npm install && npm run setup && npm run dev` |
| **Windows (PowerShell or cmd)** | `npm install; npm run setup; npm run dev` |
| **Docker (any OS)** | `npm run setup` then `docker compose up --build` |
| **Kubernetes** | `kubectl apply -k deploy/k8s/overlays/<yours>` (see [Kubernetes](#kubernetes)) |

Requires Node.js 20+ (22 recommended). Open http://localhost:3000.

jetwall starts in **Demo Mode**: two sample teams and three sample repos with a 4-PR merge train, a blocked queue, an active sprint, and 30 days of history, plus a read-only snapshot of real open and merged PRs from eight well-known open-source repos (React, Next.js, VS Code, Rust, CPython, Node.js, Kubernetes, Terraform). Pick **Open source (public PRs)** under *Viewing as* to see them. The snapshot is static data in the app: nothing is fetched from or sent to those repos, and timestamps are shifted so it always reads as current. Refresh it with `GITHUB_TOKEN=$(gh auth token) npx -y tsx scripts/demo-snapshot.ts`. You don't need any tokens. `npm run setup` creates `.env.local` with a generated `JETWALL_AUTH_SECRET` and works on every OS. `npm run local` runs a production build locally.

## What's inside

### Inbox: for you, or for a team · `/inbox`
- **Inbox sections, for you or a team.** The defaults are *Your changes*, *Needs your review*, *Returned to you*, *Approved*, *Waiting for reviewers*, *Drafts*, *Merging and recently merged*, and *Waiting for author*. A PR can appear in several sections.
- **Viewing as.** Switch between **You** and any **team**. Every section is recomputed for the team's members and GitHub team, so "Needs your review" becomes "Needs Platform's review".
- **+ Add section.** Build your own filter section from these parts:
  - **Role:** authored by, review requested from, reviewed by, or involving.
  - **Statuses:** draft, needs review, changes requested, approved, CI failing, in queue, recently merged, returned, waiting on author, ready to merge, or stale.
  - **Repos and sort order.** Every section also has its own sort menu and settings gear.
- **Repos and filtering.** The "N repos selected" picker narrows which repos are shown. The search box accepts `@author`, `repo:api`, `is:failing`, `is:ready`, `is:merged`, and `#123`.
- **Team sprint strip.** When viewing a team, a banner shows the current sprint and links to the board.

![Viewing the inbox as the Platform team](docs/screenshots/inbox-team.png)

### Sprint board (Jira / ADO style) · `/board`
- **Columns:** **Draft → Needs Review → In Review → Approved → Merging → Done**. They are derived from live PR state, so the board never drifts from GitHub.
- **Sprints.** Each team has its own iteration cadence (length, start date, and name). Use ◀ ▶ to step through past sprints, and look for the carried-over marker on older work.
- **Board controls.**
  - **WIP limits** per column; the column header turns red when a limit is exceeded.
  - **Swimlanes** by person or by repo.
  - **Quick filters:** *Only my PRs* and *Blocked*.
- **Cards.**
  - **Size badge** (XS–XL), like story points.
  - **Days-in-column dots.**
  - **Flags:** a red flag for CI failures, conflicts, or queue blockers, plus stale and unresolved-thread markers.
  - **People and queue:** reviewer and author avatars, and the queue position.
- **Drag to act on GitHub:**
  - Draft → Needs Review marks the PR *ready for review*.
  - Needs Review, In Review, or Approved → Draft *converts it to a draft*.
  - Approved → Merging *enqueues* the PR. Repos without a merge queue *merge* it instead, after a confirmation.
  - Moves with no GitHub equivalent are refused.
- **Sprint burnup.** A chart of scope versus merged work, so scope creep stays visible.

![Sprint board with WIP limits and people swimlanes](docs/screenshots/board.png)

### Merge Queue · `/queue`
One ranked list that answers "what should merge next, in order", for the open, non-draft PRs in your repos. Filter it by team (PRs their members wrote) and by repo; rank numbers stay the same for everyone.

- **Prioritized** comes first: PRs someone moved up, in the order the team arranged them. Each shows a *Prioritized* pill with its reason; click it to see who moved it, when, and every reason.
- **Auto-ranked** is everything else, by stage: in GitHub's native merge queue (shown as *In queue #N*, in GitHub's order) → ready to merge (approved, green CI, no conflicts) → approved but blocked by CI or conflicts → awaiting review → waiting on the author (changes requested or CI failing). Within a stage, the longest-waiting PR comes first: since its approval or last push when ready, otherwise since it was opened.

**Move up** asks for a reason (15–500 characters, shown to everyone) and where to put it: the top of Prioritized or just above another prioritized PR. Anyone signed in can move a PR up. **Move down** and **Remove priority** need a short reason and are open to whoever moved it up last, the PR's author, or an approver (`JETWALL_ADMINS`). PRs in GitHub's own merge queue can't be moved: GitHub decides that order. The server enforces all of this and checks with GitHub that the PR is open and in a shared repo.

The order lives in the shared registry (next to teams), so it survives restarts and every replica sees it. Like team saves, each change names the list revision it started from: if someone else changed it first, you get the current list and are asked to submit again. Every change is written to an audit log (the last 200: who, when, which PR, the reason). Prioritized PRs that merge or close drop out on their own and show under *Recently merged* with their reasons. Ranking uses the PRs the page already loaded, so it costs no extra GitHub requests. Rows still offer Merge or Enqueue, Nudge, and Open PR. Keys: `j`/`k` to move, `u` to move up, `Enter` to open.

Teams can opt in (Settings → Teams → *Post when someone prioritizes a team PR*) to a plain-text Slack message on each bump, through the same team webhook or channel as nudges: `quorra prioritized encom/grid#7 to #2: <reason>`.

![The Merge Queue: prioritized PRs with their reasons, then everything else by stage](docs/screenshots/queue.png)


### Team Insights · `/insights`
Median time to first review, median time to merge, merge queue wait, throughput, PR size distribution, cycle-time trend, review-load leaderboard, and a bottleneck breakdown.
- **Viewing as** Everyone or a team (the team's authored PRs; leaderboard limited to its members).
- **Time range** defaults to **Past 3 Weeks**. Click it for a Datadog-style picker: type `45m`, `12 hours`, `2 weeks`, `last month`, `yesterday`, `Dec 1 - Dec 2`, `12/1`, `since 12/1`, `Dec 2 12pm to now`, `1:00 pm - 7:00 pm` or unix timestamps; or pick a preset (1d … 3mo, Month to Date) or dates from a calendar. ◀ ▶ step the window. Up to 92 days. A relative range is pinned to dates when you pick it (shown as *Past 3 Weeks · Nov 13 – Dec 4*), so the charts don't shift or reload as time passes; **Refresh** brings it up to now, and so does reloading the page.
- Your last scope and range are remembered (per GitHub login), as are the inbox's **Viewing as** and the board's team.

<p>
  <img src="docs/screenshots/insights.png" alt="Team insights: review and merge times, throughput, cycle time" width="49%">
  <img src="docs/screenshots/insights-range.png" alt="Datadog-style time range picker" width="49%">
</p>

### Slack
- **Nudges.** Four types: Stale PR, Unaddressed Comments, Reviewer Follow-Up, and Merge Queue Blocker/Eviction.
  - **Sending:** press `n` on any row to see a preview first. A nudge goes to the PR's team first (see [Slack routing](#slack-routing)): through a bot, **one post in the team's channel** that leads with every recipient as a real `<@ID>` mention (people without a Slack ID appear as plain `@handle`), plus optional DMs; or one post to the team's webhook. Otherwise it goes to your Slack delivery settings. The nudge dialog shows where it goes and why (*Goes to Platform because it owns acme/api*) before you send. That team's notification toggles apply. Workflow Builder webhooks get one readable plain-text post (no Slack markup, links on their own lines) that tags up to five recipients (see [Slack identities](#slack-identities-and-mentions)).
  - **Cooldowns:** manual nudges have a per-PR cooldown.
  - **Review requested from a GitHub team:** Slack tags the team's *people*, never `@org/team`. The server looks the team up with the same GitHub token (needs `read:org`; cached for an hour per team), drops the PR author and `[bot]` accounts, and lists individually requested reviewers first. If any of the team's members are in the Jetwall team the nudge goes to, only those are tagged; otherwise everyone on it. At most 15 people are tagged; the rest become one line, *+N more on the requested team(s)*, with no handles. A team GitHub won't describe (403/404, no `read:org`) is skipped with one server warning; if that leaves nobody to tag, the nudge still posts, with *Review requested from a GitHub team; no members could be resolved.* The API result includes `teamExpansion: [{ team, members, error? }]`, and the nudge dialog shows each team as *org/team (expands to N people)*.
- **Daily team digest.** A post to each team's channel covering the team's own repos (or, for a team that owns none, its members' PRs), titled with that scope (*Platform (24 repos) · daily digest*): sprint progress, needs-review (with @mentions of the people asked, team requests expanded the same way, and stale markers), blockers, ready-to-merge, and WIP-limit breaches. Preview it or post it from **Settings → Teams**.
- **Per-team preferences.** Each team can switch off individual nudge types, and can mirror queue blockers into its team channel.
- **Scheduled runs.** `/api/cron/nudges` and `/api/cron/digest`, both stateless and authenticated with `CRON_SECRET`, run by the in-cluster CronJobs or the included GitHub Actions:
  - **Each team's daily digest and stale-PR reminders, at that team's own time** (Settings → Teams → *team* → Daily digest & reminders; teams without one use Settings → Default daily schedule, 9:30 AM every day, America/Chicago). The stale reminder covers *every* PR that's stale right then (`{"kinds": ["STALE_PR"], "stale": "all"}`). See [Changing when the daily digest and reminders go out](#changing-when-the-daily-digest-and-reminders-go-out).
  - **Everything else hourly on weekdays:** unaddressed comments, reviewer follow-ups and merge-queue blockers (`excludeKinds=STALE_PR`).
  - The endpoints take `schedule=teams` (each team's own schedule), `schedule=saved` (the default schedule only), or `cron` + `timeZone`; the nudges endpoint also takes `kinds`, `excludeKinds` (comma-separated in the query, or arrays in the body) and `stale=all`. With a schedule, they send only for what came up in the last `windowMinutes` in its zone, and otherwise answer `{"skipped": true}` without calling GitHub. A bad cron or zone is a 400 with the reason.

### Appearance
Material Design 3 styling: tonal surfaces, pill buttons with state layers, and a nav-rail indicator. Pick a theme in **Settings → Appearance**, from the palette button in the nav rail, or from the command palette ("Theme: …"). The choice is saved per browser.

| Theme | |
|---|---|
| **Dark · Protanopia & Deuteranopia** (default) | GitHub-style dark. Success and additions are blue, danger and deletions are orange, never green against red. |
| Light · Protanopia & Deuteranopia | The same colorblind-safe mapping on a light surface. |
| Dark / Light | Material 3 with standard green and red status colors. |
| Grid | The original neon look. |
| Match system | Follows the OS light/dark setting, using the colorblind-safe pair. |

The status colors and chart series in each colorblind theme were checked for protanopia, deuteranopia, and normal-vision separation, and for WCAG contrast. Status is never shown by color alone: icons and labels always accompany it. Add `?theme=light-cb` (or any theme id) to a URL to switch.

Every page also works on a phone-sized screen.

<p>
  <img src="docs/screenshots/light.png" alt="Light, colorblind-safe theme" width="73%">
  <img src="docs/screenshots/mobile.png" alt="The inbox on a narrow screen" width="24%">
</p>

### Keyboard
`j`/`k` move · `Enter` open · `o`/`Space` preview · `n` nudge · `e` enqueue/merge · `x` collapse · `f` filter · `[` toggle the section sidebar · `i` `b` `q` `a` `,` jump to Inbox/Board/Queue/Insights/Settings · `/` or `⌘K` command palette · `?` help.

![Command palette](docs/screenshots/palette.png)

## What's waiting on me: CLI, API and MCP

One list of what to do next, from the same rules everywhere (the app's inbox sections, the board's blocked flags and the nudge rules), longest-waiting first:

| Bucket | What's in it |
| --- | --- |
| **review** | Reviews requested from you or your GitHub team; PRs with new commits since you reviewed |
| **respond** | Your PRs with changes requested, or review threads where a reviewer spoke last |
| **update** | Your PRs with merge conflicts, failing CI, a branch behind its base, or evicted from the merge queue |
| **ship** | Your PRs that are approved and green but not merged or queued |

Each item says why it's there and the next step ("Resolve the conflicts with main", "Reply to 2 threads (src/api.ts)").

**CLI.** `jetwall todo` prints the four buckets with clickable links. It reads GitHub directly with `gh auth token` (or `GITHUB_TOKEN`), across `--repos` or the repos you're most involved in, or asks your Jetwall server with `--server https://<host>` (or `JETWALL_URL`), which also allows `--team <name>`. `--json` prints the API's JSON, `--bucket review,update` narrows it, and `--watch` refreshes every minute. See [cli/README.md](cli/README.md).

```bash
npx jetwall todo
npx jetwall todo --server https://jetwall.example.com --watch
```

**HTTP API.** `GET /api/v1/me/actions` (optional `?team=<name>` and `?bucket=review,update`), with `Authorization: Bearer $(gh auth token)` or a signed-in browser session. Versioned JSON (fields are only ever added):

```bash
curl -s https://<host>/api/v1/me/actions -H "Authorization: Bearer $(gh auth token)"
# {"version":1,"login":"octocat","generatedAt":"…","counts":{"review":2,"respond":1,"update":0,"ship":1},"total":4,
#  "items":{"review":[{"repo":"org/app","number":42,"title":"…","url":"…","author":"…","isDraft":false,
#            "reasons":["Review requested from you"],"nextStep":"Review it","since":"…"}], "respond":[…], …}}
```

Same identity, limits and safety as the MCP endpoint below: 401 for a bad token, 429 past 60 calls a minute, cross-site requests refused, no secrets in responses. `JETWALL_API=false` turns it off.

## AI agents (MCP)

Jetwall is an [MCP](https://modelcontextprotocol.io) server at `/api/mcp` (Streamable HTTP, stateless), so an AI agent can work with the same PRs, nudges and priorities as the app.

```bash
# Claude Code
claude mcp add --transport http jetwall https://<host>/api/mcp --header "Authorization: Bearer $(gh auth token)"
```

```json
// Cursor (~/.cursor/mcp.json) or VS Code (.vscode/mcp.json, under "servers")
{ "mcpServers": { "jetwall": { "url": "https://<host>/api/mcp", "headers": { "Authorization": "Bearer <gh auth token>" } } } }
```

| Tool | What it does |
| --- | --- |
| `whoami` | The GitHub user the agent acts as, approver or not, and their Jetwall teams |
| `my_action_items` | "What should I do next?": the review / respond / update / ship list above, for the user or a `team`, optionally one `bucket` |
| `list_teams` | Teams: members, GitHub team, owned repos, Slack destination kind, notification settings |
| `list_pull_requests` | Open PRs, filtered by `team`, `repo` and `section` (`review_requested`, `authored`, `stale`, `changes_requested`, `ready_to_merge`, `in_queue`) |
| `get_pull_request` | One PR: reviews, CI, requested reviewers, unresolved threads, queue state, suggested nudge |
| `get_merge_queue` | The shared priority list (who moved what up, and why) and GitHub's merge queues |
| `team_digest` | A team's daily digest as plain text (nothing posted) |
| `preview_nudge` | The Slack message a nudge would post, who it tags (teams expanded into people) and where it goes. Sends nothing |
| `send_nudge` | Sends that nudge. Needs `confirm: true`; one per PR and kind per `nudgeCooldownHours` |
| `prioritize_pr` | Moves an open PR to the top of the shared priority list, or `above` another, with a reason everyone sees |

- **Identity:** the bearer GitHub token (`repo`, `read:org`) is checked with GitHub (cached 10 minutes by hash; the token isn't stored) and is what PRs are read with, so an agent sees only what that user can. A signed-in browser session works too, and a local instance with no sign-in configured acts as the local user.
- **Safety:** read-only tools are annotated as such; the two writes are not. Nudges go through the same routing, team expansion and team preferences as the app, using the server's Slack setup. Tool output never includes Slack tokens, webhook URLs or GitHub tokens. Cross-site browser requests are refused, and calls are limited to 60 a minute per user.
- **Off switch:** `JETWALL_MCP=false`. Demo-only deployments don't serve it.

## Configuration

All configuration lives in your browser (`localStorage`) or in the server environment. There is no database. **Settings** covers:

- **Repositories, repo groups, and teams.** Teams have members (importable from a GitHub team), the repos they own, a sprint cadence, WIP limits, an optional Slack channel, webhook or their own Slack app, and notification toggles.
- **Repo ownership.** Each repo can belong to one team (Settings → Teams → *team* → Repos, or the owner column in Settings → Repositories). A team's views (Inbox, Board, Insights, Merge Queue) show PRs in its repos, plus PRs by or waiting on its members.
- **Slack identities:** each person's Slack member ID per Slack workspace, shared by everyone on the instance (Settings → Teams, or **My Slack ID** in the sidebar). The old browser-only map is read-only and can be imported.
- **SLA timers and Slack delivery mode.**
- **Export and import** as JSON. Secrets are never exported.

**Team defaults.** Set `JETWALL_CONFIG` (exported workspace JSON) on the server. Every teammate's browser then starts from the shared repos, teams, and sections, and the scheduled jobs use the same config.

### GitHub
- **OAuth (recommended, and required for a shared instance).** Create a GitHub OAuth App with the callback `https://<host>/api/auth/callback/github`. Set `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET`, and `JETWALL_AUTH_SECRET` (the old name `AUTH_SECRET` still works). The token lives in an encrypted HTTP-only cookie and never reaches the browser. The shared `GITHUB_TOKEN` is then used only by the scheduled jobs (opt out with `JETWALL_ALLOW_ANONYMOUS=true`).
- **Connect with gh (no OAuth app to register).** Set `JETWALL_AUTH_SECRET` and `JETWALL_TOKEN_LOGIN=true`. Users open `/connect` and run the one command it shows, for example `open "https://<host>/connect#token=$(gh auth token)"` on macOS. The token travels in the URL fragment (never sent to servers), is wiped from browser history, is checked with GitHub, and after a "Continue as @login" click is stored only in that user's encrypted session cookie. Needs the `repo` and `read:org` scopes, which `gh` has by default. Can be combined with OAuth.

  ![The /connect page: one command signs you in with your gh login](docs/screenshots/connect.png)

- **`GITHUB_TOKEN` only (single user or a trusted network).** All requests use this token. Put the app behind your own access control if it isn't localhost.

### Public demo (demo only)
To host a public showcase that nobody can point at real data, build and run with `NEXT_PUBLIC_JETWALL_DEMO_ONLY=true`. Demo Mode is then always on and can't be switched off. Every API route except `/api/healthz` answers 404, so the server never accepts a token, never calls GitHub or Slack, and never writes team data. The sign-in and `/connect` pages redirect home. Leave the GitHub, Slack and auth variables unset on that deployment.

### Shared teams that survive restarts
Each organization runs **its own** jetwall, and its teams (members, sprint cadence, WIP limits, Slack channel, notifications) are stored **inside that deployment**, shared by everyone who uses it. Anyone can **propose** a new team or a change; an approver (`JETWALL_ADMINS`, or everyone if empty) accepts or rejects it in **Settings → Teams**. Saves never overwrite someone else's edits: each team has a revision number, Settings sends only the fields you changed, and a save based on an old revision is refused with *This team changed since you opened it* (reload, or review both sets of changes and keep yours on top). A blank webhook field never clears a stored webhook; approvers remove one with **Remove webhook**. Slack channels must be a channel ID (`C…`/`G…`) or `#name`. **Settings → Teams → History** shows the last 200 changes: when, who, which team and which fields (never secret values).

| Where jetwall runs | Teams are stored in | Survives restarts | Replicas |
|---|---|---|---|
| **Kubernetes** | the `jetwall-teams` **Secret** in its namespace, written through the Kubernetes API | ✅ etcd | any |
| Docker Compose | `/data/teams.json` on the `jetwall-data` volume | ✅ volume | 1 |
| `npm run dev` / `npm run local` | `./.jetwall/teams.json` | ✅ disk | 1 |
| Desktop app | `teams.json` in the app's data folder (`~/Library/Application Support/jetwall/data` or `%APPDATA%\jetwall\data`) | ✅ disk | 1 |

![Settings → Teams, with where teams are stored](docs/screenshots/teams.png)

![Settings → Teams → Platform → Slack app: manifest, setup steps, token, Verify and Send test message](docs/screenshots/team-slack-app.png)

**Why a Secret written through the API (not a ConfigMap or a PVC):**
- A ConfigMap you deploy is **read-only** to the pod, and `kubectl apply` would reset it; teams are edited *in the app*.
- A PVC is usually ReadWriteOnce, which pins you to **one replica** (ReadWriteMany depends on your storage class), and needs backups of its own.
- A dedicated Secret lives in **etcd** (so it's in your cluster backups), works with **any number of replicas** (every write is a compare-and-swap on `resourceVersion`, retried on conflict), and can hold the Slack webhook URLs and Slack app tokens teams may carry. It ships **without data**, so re-running `kubectl apply -k` never wipes it. RBAC (`base/rbac.yaml`) lets the pods `get`/`update` that one Secret and nothing else.

Back up or move teams: `kubectl -n jetwall get secret jetwall-teams -o yaml > teams-backup.yaml`. `kubectl delete -k <overlay>` removes the Secret too.

### Shared repositories
The same store holds the instance's **shared repo list**. Repos anyone adds in **Settings → Repositories** (paste a list, one per line, no limit) are there for **every user, now and later**: someone who joins after 1,000 repos were onboarded sees them all without adding anything. Any signed-in user can add; only `JETWALL_ADMINS` (or everyone if empty) can remove. Anyone can hide a repo just for themselves with the repo picker.

- **Private repos stay private.** Each person only sees the shared repos their own GitHub access can see. Before serving a repo, the server checks it with their token (one cheap query per 100 repos, remembered for 30 minutes). A new repo is added only if the person adding it can see it.
- **Fetched once, for everyone.** PR data is cached per repo on the server, not per user, so 20 people watching the same 500 repos cost about as much GitHub API budget as one. Refreshes are incremental (one search per batch of repos, then details for only the PRs that changed), and a cold start is spread over a few minutes to stay under GitHub's per-minute limits. Merge history for Insights and the board is cached the same way: merged PRs never change, so a request searches only what isn't cached yet (usually just "merged since last time"), up to 20 repos per search and at most 20 searches a minute per token. Repos that don't fit come back on the next request, and the page says how many are still loading.
- With `JETWALL_TEAM_STORE=none`, repos are saved in each browser, as before.

#### Which team owns a repo
A repo belongs to **at most one team**. That team gets its PRs' Slack posts, counts them in its digest, and shows them in its team views.

- **When adding repos**, pick a team (it defaults to your primary team) or *No team yet*. One request adds the repo to the shared list and gives it to the team.
- **Settings → Teams → *team* → Repos** lists the team's repos. Add one from the shared list; if another team owns it, jetwall asks *owned by Web, move it here?* and moves it when the team is saved.
- **Settings → Repositories** shows each repo's team as a dropdown you can change in place, with an *Unassigned* filter and a count of repos with no team.
- Giving a repo to a team takes it off its old team **in the same write**: both teams' revisions bump and History gets an entry for each (*repos (+1 −0)*, *repos (+0 −1)*). If either team changed since you loaded it, the move is refused. Only repos on the shared list (or the server's `JETWALL_CONFIG`) can be assigned, and removing a repo from the shared list takes it off its team.
- Permissions are the same as other team edits: approvers save directly, and everyone else's change becomes a proposal. Removing a repo from the shared list is still approvers-only.
- **Primary team.** Someone on several teams can pick a primary team (Settings → Teams → member row, stored with their Slack ID, same edit rules). It's used when no team owns the PR's repo.

A ConfigMap (`JETWALL_CONFIG`) remains the place for **read-only defaults** (repos, sections, SLAs). Slack webhook URLs are never sent to browsers. The scheduled jobs and **Post digest now** read teams from the same store.

### Many users on one instance
When OAuth is configured, jetwall is multi-user out of the box:

1. **Automatic sign-in.** Any page visit without a session goes straight to GitHub's *Authorize jetwall* screen. There is no login form. Each person clicks **Authorize** once. After that, GitHub signs them in silently on every visit.
2. **Their token, their view.** Every request runs with the signed-in person's own GitHub token, so they see exactly the repos and PRs *they* can access. "You", "Needs your review", and the board's *Only my PRs* filter are computed for them.
3. **Nothing personal on the server.** Sessions are stateless encrypted cookies, so any replica can serve anyone. The only shared data is the team and repo lists (above) and an in-memory cache of repo PR data, served to a person only for repos their own token can see; one person signing in, signing out, or changing their own settings never affects anyone else.
4. **Private caching.** API responses are sent with `Cache-Control: private, no-store` and `Vary: Cookie`, so an ingress or CDN can't serve one user's data to another.
5. **Personal workspaces.** Each person's sections, hidden repos and remembered views are saved in their own browser, keyed by their GitHub login. Teams and the repo list are shared (see above), filtered to what each person's GitHub access can see. A newcomer starts from the server's `JETWALL_CONFIG` if one is set. Otherwise they start from the repos they're actually involved in: open PRs they authored or were asked to review, and recent contributions.

> **Why not the `gh` CLI token?** A website can't read the token that `gh auth login` stored on someone's laptop. The OAuth *Authorize* click is the browser equivalent: same GitHub identity, same permissions, approved by the user.
>
> **Organizations with OAuth App restrictions:** an org owner must approve the jetwall OAuth App once (*Org settings → Third-party access*). Until then, members see only that org's public repos.

### Slack
Slack is optional: with no Slack destination, jetwall works the same and nudges and digests report *no Slack destination* instead of an error. Setup is complete without it.

Choose a mode under **Settings → Slack delivery**. The default is **Server env**, which uses `SLACK_BOT_TOKEN` (scopes `chat:write`, `users:read`, `users:read.email`) or `SLACK_WEBHOOK_URL`. Alternatively, use your own bot token or webhook. Teams can set their own channel or webhook for digests, queue-blocker mirrors and manual nudges. In production, sending with the server's credentials, a team's webhook or a team's Slack app requires a signed-in session.

#### A team's own Slack app
Each team can bring its own Jetwall bot, in its own Slack workspace (**Settings → Teams → *team* → Slack app**):

1. **Copy manifest** and create the app at api.slack.com/apps → *From a manifest*. It's named *Jetwall – &lt;team&gt;* and asks for `chat:write`, `users:read` and `users:read.email` only. Some organizations require an admin to approve new apps.
2. Install it, copy the **Bot User OAuth Token** (`xoxb-…`), and `/invite @<bot>` to the team's channel.
3. Paste the token, **Verify** (runs `auth.test` and shows the workspace and bot user), **Send test message** (*Jetwall is connected to this channel*), then Save or propose the team.

The token is a secret, like a team webhook: it's stored only in the shared team store, browsers see a placeholder, it's never logged, and Slack error text is redacted (`xoxb-…`). History records only *Slack bot (set)* / *Slack bot (removed)*. Only the team's members or an approver can set, replace or remove it, and a new token is checked with Slack before it's saved. Slack errors come back with what to do: *Invite the app with `/invite @bot`* (`not_in_channel`, `channel_not_found`), *Reinstall the app and paste the new token* (`invalid_auth`, `token_revoked`), or the scope a `missing_scope` needs. With no token of its own, a team in the server bot's workspace shows *Using Jetwall's shared Slack app*.

Every bot post (the team's app or the shared one) is **one `chat.postMessage` per nudge** in the team's channel, tagging everyone, uncapped and de-duplicated. **Also DM each tagged person** (`notify.dmRecipients`, off by default) adds DMs. A team with no channel gets no DMs unless it turns that on. The delivery result has one entry per recipient (`mentioned` true when tagged), sharing the post's outcome.

#### Slack routing
Every post about a PR (manual and scheduled nudges, queue-blocker mirrors, *prioritized* posts) goes to one team, chosen in this order:

1. The team that **owns the PR's repo**.
2. The author's **primary team**, if they set one and are on it.
3. The **author's team**: their only team, or, if they're on several, the first that has a Slack channel or webhook.
4. Otherwise the **default** Slack settings (server or your own).

Then, for that team, the first destination that works (nudges, digests, queue-blocker mirrors and *prioritized* posts alike):

1. The team's **own Slack app** + its channel (`route.kind: "team-bot"`).
2. The **server bot** (`SLACK_BOT_TOKEN`) + its channel (`team-channel`), only if the team has no verified workspace or it's the server bot's.
3. The team's **webhook** (`team-webhook`).
4. The **default** destination, or *no Slack destination*.

That team's notification toggles decide whether the post is sent. The nudge API reports the choice as `route.rule`: `repo-owner`, `primary-team`, `author-team` or `default`. Scheduled nudges use the same routing; a queue-blocker mirror is skipped when the nudge already went to that team's channel or webhook.

#### Slack identities and mentions
jetwall needs each person's Slack **member ID** to tag them. It is stored in the shared team store, keyed by GitHub login **and Slack workspace** (member IDs only mean something in their own workspace): a team with its own Slack app edits IDs for its workspace, and **My Slack ID** shows one row per workspace among your teams. IDs saved before workspaces are moved under the server bot's workspace (from `auth.test`) on the next write, or kept as `default` when there's no server bot. To tag someone, jetwall uses their saved ID for that workspace, else looks them up by email with the routed bot (`users.lookupByEmail`, caching only the member ID), else finds them in the **Slack directory**, else writes a plain `@handle`.

**Slack directory.** People jetwall has never seen can still be tagged: their Slack username (`user.name`) is taken to be their GitHub login without a trailing `_<suffix>`, lowercased (`AB12CD_corp` → `ab12cd`), which fits managed GitHub accounts (`<id>_<suffix>`).
- The bot reads `users.list` (the `users:read` scope it already has; no new permissions) into an in-memory index per workspace. Pages are at least 3 seconds apart, a 429 waits for `Retry-After`, only one build runs at a time, and it refreshes at most every 12 hours.
- The index is built in the background the first time someone can't be tagged. That nudge still goes out right away, with plain `@login`s for the misses, and the API result says `pendingDirectory: true` ("Slack directory is still loading").
- Only the people actually matched are saved, as Slack identities marked **directory** in Settings; the directory itself is never stored. A saved ID always wins over a directory match.
- `JETWALL_GITHUB_LOGIN_SUFFIX` changes the rule: unset strips any `_<suffix>`, a value strips exactly that suffix, and an empty value uses the login as is.
- Settings → Teams → *team* → Slack identities shows each ID's source (saved, email, directory) and the directory's status; approvers get **Refresh Slack directory** (once per 10 minutes). If Slack answers `missing_scope` or `not_allowed_token_type`, directory lookups pause for 12 hours and the error shows there.

- **Finding a member ID:** in Slack, click the person's name → **View full profile** → **⋮** → **Copy member ID**. It starts with `U` or `W` (for example `U012ABCDEF`). IDs starting with `T`, `E` or `C` are workspace or channel IDs and are refused.
- **Who can set it:** anyone can set their own (**My Slack ID** in the sidebar). Members of a team can set IDs for their teammates in **Settings → Teams → *team* → Slack identities**. Approvers can set anyone's, and only approvers can remove someone else's. Saves use a revision like team edits (a stale save is refused), and History records who changed whose ID, never the ID itself.
- **Lookup order:** the shared identity for the post's workspace, then `slackMembers` in the server's `JETWALL_CONFIG`, then the browser's own legacy map (their member IDs count only in the server bot's workspace; their emails anywhere), then an email lookup by the routed bot.
- **Workflow Builder webhooks (one-time change):** Slack workflows show the `text` variable literally, so `<@U…>` never becomes a mention; people are tagged through variables of type *Slack user ID*. Open the team's workflow and **add five variables, `user1` … `user5`, each with data type *Slack user ID***, then set the message to `{user1} {user2} {user3} {user4} {user5} {text}`. jetwall sends **one post per nudge** tagging everyone: `{"text": …, "user1": "U…", "user2": "U…"}`, recipients in order, slots it doesn't need left out. A 6th recipient on goes into the text as `also: @handle, @handle`. People without a Slack ID appear as plain `@handle`/`@login` at the start of the text, the nudge dialog warns *<login> has no Slack ID*, and the delivery result lists who was tagged (`mentioned`) and who wasn't (`unmapped`). Digests have no single recipient and send only `text`.
- **Workflow mentions** (per team, in Settings → Teams, with the expected message format shown next to it):
  - *Tag up to 5 people* (`slots`, the default): the `user1`…`user5` contract above.
  - *Tag 1 person* (`user-variable`): the older single-variable contract (`user`, message `{user} {text}`). Still one post: `user` is the first recipient with a Slack ID; everyone else is named in the text. Teams set up that way keep working; switch to slots to tag everyone.
  - *Text only* (`text-only`): one post with `@login` names and no user variables (message `{text}`).
- With a bot token (the team's own Slack app or the shared one), a nudge is one channel post with `<@ID>` mentions for everyone, plus DMs only when the team turns on *Also DM each tagged person* (see [A team's own Slack app](#a-teams-own-slack-app)).

See [`.env.example`](.env.example) for every variable.

### Serving under a sub-path
If jetwall gets a path on a shared domain (`https://<host>/jetwall`) instead of a whole domain, build it for that path. Without `NEXT_PUBLIC_BASE_PATH` nothing changes.

- **Build with the path.** Set `NEXT_PUBLIC_BASE_PATH=/jetwall` when building, since it's baked into the bundle. With Docker, use `docker build --build-arg NEXT_PUBLIC_BASE_PATH=/jetwall -t jetwall .`.
- **Point Auth.js at the public URL.** Set `AUTH_URL=https://<host>/jetwall/api/auth`, so every sign-in URL and callback uses the public host and path.
- **Health checks move too.** They live at `/jetwall/api/healthz`, so update your liveness and readiness probes. The image's own `HEALTHCHECK` follows the build arg.

## Kubernetes

The `deploy/k8s` directory contains Kustomize manifests (Kustomize is built into `kubectl`, so no Helm is needed):

- **Stateless Deployment.** 2 replicas, non-root, read-only root filesystem, dropped capabilities, and probes on `/api/healthz`.
- **Networking and availability:** a Service, a PodDisruptionBudget, and an Ingress (in the example overlay).
- **CronJobs.** `jetwall-digest` and `jetwall-stale-daily` send each team's daily digest and stale-PR reminders at that team's own time (they check every 15 minutes), and `jetwall-nudges` sends the other nudge kinds hourly on weekdays.
- **Configuration:** a `ConfigMap` generated from `workspace.json` (defaults), a `Secret` generated from `secrets.env`, and the app-managed `jetwall-teams` Secret with a Role that can touch only it.

```bash
cp -r deploy/k8s/overlays/example deploy/k8s/overlays/prod
cd deploy/k8s/overlays/prod
cp secrets.env.example secrets.env     # fill in; git-ignored
$EDITOR workspace.json kustomization.yaml ingress.yaml   # repos, teams, host, image
kubectl apply -k .
```

To get the image, push a `v*` tag to publish `ghcr.io/<owner>/jetwall` through [`.github/workflows/docker.yml`](.github/workflows/docker.yml), or build it yourself with `docker build -t jetwall .` (multi-stage, about 330 MB, runs as uid 10001).

## Scheduled jobs without Kubernetes

Copy [`jetwall-nudges.yml`](.github/workflows/jetwall-nudges.yml) and [`jetwall-digest.yml`](.github/workflows/jetwall-digest.yml) into any repo. Add the `JETWALL_URL` and `CRON_SECRET` secrets. The workflows skip quietly until those secrets are set.

**Nudge dedup is stateless.** An hourly nudge fires only when its SLA threshold is crossed inside the last run window, then repeats every 24h (`JETWALL_REPEAT_HOURS`). Keep `JETWALL_CRON_WINDOW_MINUTES` equal to the schedule interval. Stale PRs instead get one reminder a day on the schedule below. Run it by hand with **Run workflow → stale-daily** (or **digest** for every team's digest).

#### Changing when the daily digest and reminders go out

Each team has its own cron schedule for its daily digest and stale-PR reminders: **Settings → Teams → *team* → Daily digest & reminders**, either *Use the default* or *Custom* (a time and *every day* or *weekdays*, or a custom 5-field cron, plus a time zone; DST handled). It's part of the team, so changes go through the usual team edits and proposals. A stale reminder follows the schedule of the team the PR routes to (the same routing as delivery); PRs with no team follow the default.

The default is in **Settings → Default daily schedule** (9:30 AM every day, America/Chicago, until changed). The card shows the next few send times. Everyone signed in can see it; admins (`JETWALL_ADMINS`) can change it. It's saved in the shared team store.

The scheduled jobs (the GitHub workflow's 15-minute run, and the `jetwall-digest` and `jetwall-stale-daily` CronJobs) check every 15 minutes with `schedule=teams`, and jetwall sends only for teams whose time came up in the last 15 minutes. Times on a quarter hour go out with the least delay. GitHub sometimes starts scheduled runs late, so on Actions a reminder can occasionally go out a few minutes off, or very rarely twice. Kubernetes runs on time.

Without a shared store (`JETWALL_TEAM_STORE=none`), set `JETWALL_STALE_CRON` and `JETWALL_TIME_ZONE` on the server instead. Any other scheduler can also call `POST /api/cron/nudges?kinds=STALE_PR&stale=all` at the time it wants, or pass its own `cron`, `timeZone` and `windowMinutes`.

## Architecture

```
src/
  auth.ts                     NextAuth (GitHub OAuth); token kept in the encrypted JWT cookie
  app/api/github/*            pulls · queues · history · actions · team-members
  app/api/slack/{nudge,digest}  manual sends (or dry-run previews)
  app/api/cron/{nudges,digest}  stateless scheduled jobs
  app/api/mcp                 MCP server for AI agents (lib/mcp: protocol + tools)
  app/api/{config,me,healthz}   team defaults · session info · probe
  lib/sections.ts             PR inbox section filters + person/team perspectives
  lib/board.ts                sprint board model, flags, swimlanes, drag → GitHub mutation
  lib/sprint.ts               sprint iterations + burnup
  lib/digest.ts               daily team digest (Block Kit)
  lib/triage.ts · nudges.ts · analytics.ts · slack/   classifier, nudges, insights, delivery
  lib/demo.ts                 Demo Mode fixtures + in-memory store
  lib/demo-snapshot/          Read-only snapshot of real public PRs for Demo Mode
deploy/k8s/                   Kustomize base + example overlay
desktop/                      Electron shell for the .dmg / .exe (runs the standalone server)
```

## Development

```bash
npm run dev         # http://localhost:3000
npm run desktop:prepare && npm run desktop   # the desktop app, from source
npm run desktop:dist                         # build a .dmg (macOS) or .exe (Windows) into dist-desktop/
npm test            # vitest: sections, board, sprints, digest, triage, nudges, analytics, demo
npm run lint && npm run typecheck && npm run build
```

CI ([`ci.yml`](.github/workflows/ci.yml)) runs lint, typecheck, tests, and the build on Ubuntu, Windows, and macOS. It also renders the Kubernetes manifests and validates them with kubeconform.

**Desktop releases.** Pushing a `v*` tag (for example `git tag v0.2.0 && git push origin v0.2.0`) runs [`desktop.yml`](.github/workflows/desktop.yml). It builds the macOS DMGs and the Windows installer and attaches them to a GitHub Release, which is where the download links above point. The desktop app ([`desktop/main.cjs`](desktop/main.cjs)) is a small Electron shell. It runs the same standalone Next.js server as the Docker image, using Electron's built-in Node. To sign and notarize the builds, set electron-builder's `CSC_LINK`, `CSC_KEY_PASSWORD` and `APPLE_*` secrets, and change `identity` in [`electron-builder.yml`](electron-builder.yml).

## License

[MIT](LICENSE)
