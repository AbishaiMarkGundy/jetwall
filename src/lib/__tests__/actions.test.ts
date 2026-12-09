import { describe, expect, it } from "vitest";
import { actionItems, onlyBuckets, parseBuckets } from "../actions";
import { newTeam } from "../config";
import { teamPerspective, viewerPerspective } from "../sections";
import type { PullRequest, ReviewThread } from "../types";
import { iso, pr, viewer } from "./fixtures";

// viewer = flynn (team encom/grid). pr() defaults: author sam, review required, CI green.
const me = viewerPerspective(viewer);
let n = 0;
const p = (o: Partial<PullRequest>) => pr({ id: `PR_${++n}`, number: n, url: `https://github.com/encom/grid/pull/${n}`, ...o });
const mine = (o: Partial<PullRequest> = {}) => p({ author: { login: "flynn", avatarUrl: "" }, ...o });
const thread = (by: string, at: number, path = "src/a.ts"): ReviewThread => ({
  id: `T${++n}`,
  isResolved: false,
  isOutdated: false,
  path,
  comments: [{ author: by, createdAt: iso(at), body: "?", path, url: "https://github.com/x" }],
});
const titles = (xs: { number: number }[]) => xs.map((x) => x.number);

describe("review", () => {
  it("review requested from me or my GitHub team", () => {
    const a = p({ reviewRequests: [{ kind: "user", login: "flynn" }] });
    const b = p({ reviewRequests: [{ kind: "team", org: "encom", slug: "grid" }] });
    const other = p({ reviewRequests: [{ kind: "user", login: "quorra" }] });
    const draft = p({ isDraft: true, reviewRequests: [{ kind: "user", login: "flynn" }] });
    const out = actionItems([a, b, other, draft], me);
    expect(titles(out.items.review)).toEqual(expect.arrayContaining([a.number, b.number]));
    expect(out.items.review).toHaveLength(2);
    expect(out.items.review.find((i) => i.number === b.number)!.reasons[0]).toContain("encom/grid");
  });

  it("new commits since my review", () => {
    const pushed = p({ reviews: [{ author: "flynn", state: "COMMENTED", submittedAt: iso(20), commitOid: "old" }], lastCommitAt: iso(5) });
    const quiet = p({ reviews: [{ author: "flynn", state: "COMMENTED", submittedAt: iso(5), commitOid: "head2" }], lastCommitAt: iso(20) });
    const out = actionItems([pushed, quiet], me);
    expect(titles(out.items.review)).toEqual([pushed.number]);
    expect(out.items.review[0].reasons).toEqual(["New commits since your review"]);
  });

  it("never my own PRs", () => {
    const own = mine({ reviewRequests: [{ kind: "team", org: "encom", slug: "grid" }] });
    expect(actionItems([own], me).items.review).toEqual([]);
  });
});

describe("respond", () => {
  it("changes requested, until I push again", () => {
    const blocked = mine({ reviewDecision: "CHANGES_REQUESTED", reviews: [{ author: "quorra", state: "CHANGES_REQUESTED", submittedAt: iso(5), commitOid: "x" }], lastCommitAt: iso(10) });
    const pushed = mine({ reviewDecision: "CHANGES_REQUESTED", reviews: [{ author: "quorra", state: "CHANGES_REQUESTED", submittedAt: iso(10), commitOid: "x" }], lastCommitAt: iso(5) });
    const out = actionItems([blocked, pushed], me);
    expect(titles(out.items.respond)).toEqual([blocked.number]);
    expect(out.items.respond[0].reasons[0]).toBe("Changes requested by quorra");
  });

  it("threads where a reviewer spoke last", () => {
    const x = mine({ reviewThreads: [thread("quorra", 3, "src/api.ts"), thread("flynn", 2)] });
    const out = actionItems([x], me);
    expect(out.items.respond[0]).toMatchObject({ reasons: ["1 review thread waiting on your reply"], nextStep: "Reply to 1 thread (src/api.ts)" });
  });
});

describe("update", () => {
  it("conflicts, failing CI, behind, evicted", () => {
    const conflict = mine({ mergeable: "CONFLICTING" });
    const red = mine({ ciState: "FAILURE" });
    const behind = mine({ mergeStateStatus: "BEHIND" });
    const evicted = mine({ lastEvictedAt: iso(1), lastEvictionReason: "CI failed in the queue", lastCommitAt: iso(3) });
    const refixed = mine({ lastEvictedAt: iso(5), lastCommitAt: iso(1) });
    const out = actionItems([conflict, red, behind, evicted, refixed], me);
    expect(titles(out.items.update).sort()).toEqual([conflict.number, red.number, behind.number, evicted.number].sort());
    const by = (k: number) => out.items.update.find((i) => i.number === k)!;
    expect(by(conflict.number).reasons).toEqual(["Merge conflicts with main"]);
    expect(by(red.number).nextStep).toBe("Fix the failing checks");
    expect(by(behind.number).reasons).toEqual(["Branch is behind main"]);
    expect(by(evicted.number).reasons[0]).toBe("Removed from the merge queue: CI failed in the queue");
  });

  it("someone else's broken PR isn't mine to update", () => {
    expect(actionItems([p({ mergeable: "CONFLICTING", ciState: "FAILURE" })], me).total).toBe(0);
  });
});

describe("ship", () => {
  it("approved and green, not queued, nothing else to do", () => {
    const ready = mine({ reviewDecision: "APPROVED", reviews: [{ author: "quorra", state: "APPROVED", submittedAt: iso(4), commitOid: "head2" }] });
    const queued = mine({ reviewDecision: "APPROVED", mergeQueueEntry: { position: 1, state: "QUEUED", enqueuedAt: iso(1) } as PullRequest["mergeQueueEntry"] });
    const draft = mine({ reviewDecision: "APPROVED", isDraft: true });
    const withThread = mine({ reviewDecision: "APPROVED", reviewThreads: [thread("quorra", 1)] });
    const out = actionItems([ready, queued, draft, withThread], me);
    expect(titles(out.items.ship)).toEqual([ready.number]);
    expect(out.items.ship[0].since).toBe(iso(4));
    expect(titles(out.items.respond)).toEqual([withThread.number]);
  });
});

describe("ranking, teams, filters", () => {
  it("longest-waiting first, and counts add up", () => {
    const newer = mine({ mergeable: "CONFLICTING", lastCommitAt: iso(1) });
    const older = mine({ mergeable: "CONFLICTING", lastCommitAt: iso(30) });
    const out = actionItems([newer, older], me);
    expect(titles(out.items.update)).toEqual([older.number, newer.number]);
    expect(out.counts).toEqual({ review: 0, respond: 0, update: 2, ship: 0 });
    expect(out.total).toBe(2);
  });

  it("a team's view: its members' PRs and its review requests", () => {
    const team = { ...newTeam("Grid", ["flynn", "quorra"]), githubTeam: "encom/grid" };
    const tp = teamPerspective(team);
    const theirs = p({ author: { login: "quorra", avatarUrl: "" }, ciState: "FAILURE" });
    const asked = p({ reviewRequests: [{ kind: "team", org: "encom", slug: "grid" }] });
    const out = actionItems([theirs, asked], tp);
    expect(titles(out.items.update)).toEqual([theirs.number]);
    expect(titles(out.items.review)).toEqual([asked.number]);
  });

  it("bucket filter and parsing", () => {
    const out = actionItems([mine({ ciState: "FAILURE" }), p({ reviewRequests: [{ kind: "user", login: "flynn" }] })], me);
    expect(onlyBuckets(out, ["update"])).toMatchObject({ total: 1, counts: { review: 0, update: 1 } });
    expect(parseBuckets("Review, nope,update")).toEqual(["review", "update"]);
    expect(parseBuckets("nope")).toBeNull();
  });

  it("merged PRs never show up", () => {
    expect(actionItems([mine({ mergedAt: iso(1), ciState: "FAILURE" })], me).total).toBe(0);
  });
});
