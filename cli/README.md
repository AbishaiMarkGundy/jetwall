# jetwall CLI

Your GitHub pull request to-do list, in the terminal.

```bash
npx jetwall todo
```

```
jetwall · octocat  Review 2 · Respond 1 · Update 1 · Ship 0

Review (2)  PRs waiting on your review
  org/app#42  Add retries  ·  26h
    Review requested from you
    → Review it
  …

Update (1)  Your PRs that need a fix before they can merge
  org/api#9  Bump deps  ·  3h
    Merge conflicts with main
    → Resolve the conflicts with main
```

| Bucket | What's in it |
| --- | --- |
| **review** | Reviews requested from you or your GitHub team; PRs with new commits since you reviewed |
| **respond** | Your PRs with changes requested, or review threads where a reviewer spoke last |
| **update** | Your PRs with merge conflicts, failing CI, a branch behind its base, or evicted from the merge queue |
| **ship** | Your PRs that are approved and green but not merged or queued |

## Options

```
--server <url>     Ask a Jetwall server (GET /api/v1/me/actions). Default: $JETWALL_URL.
                   Without one, jetwall reads GitHub directly.
--repos <list>     Direct mode: owner/repo,owner/repo (default: $JETWALL_REPOS, else the
                   repos you're most involved in)
--team <name>      A Jetwall team's view instead of yours (server mode)
--bucket <list>    Only these buckets, e.g. review,update
--json             Print JSON (the API's shape) instead of a list
--watch[=<secs>]   Refresh every <secs> seconds (default 60)
--no-color         Plain output (also NO_COLOR=1)
```

The GitHub token comes from `$GITHUB_TOKEN` (or `$GH_TOKEN`), else `gh auth token` from the [GitHub CLI](https://cli.github.com). It needs `repo` and `read:org`. It's sent only to GitHub, or to the Jetwall server you name.

## Develop and publish

The CLI is bundled with the parts of Jetwall it shares (the action-items rules and the GitHub client) into one dependency-free file:

```bash
npm run cli:build                      # from the repo root → cli/dist/jetwall.mjs
node cli/dist/jetwall.mjs todo         # try it
```

To publish a new version to npm (maintainers):

```bash
# bump "version" in cli/package.json, then from the repo root:
npm run cli:build
cd cli && npm publish --access public
```
