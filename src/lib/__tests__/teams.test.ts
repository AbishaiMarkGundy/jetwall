import { describe, expect, it } from "vitest";
import { buildBoard, columnOf, moveFor } from "../board";
import { DEFAULT_SECTIONS, newTeam, parseConfig, redactConfig } from "../config";
import { buildDigestMessage, buildTeamDigest } from "../digest";
import { applyTeamPreferences, type Nudge } from "../nudges";
import { evaluateSections, sectionLabel, teamPerspective, viewerPerspective, type StatusContext } from "../sections";
import { burnup, sprintAt, sprintByIndex } from "../sprint";
import { iso, pr, T0, viewer } from "./fixtures";

const me = viewerPerspective(viewer);
const ctx = (p = me): StatusContext => ({ perspective: p, staleAfterHours: 24, now: T0 });
const sectionIds = (prs: ReturnType<typeof pr>[], merged: ReturnType<typeof pr>[] = [], p = me) =>
  Object.fromEntries(evaluateSections(DEFAULT_SECTIONS, prs, merged, ctx(p)).map(({ section, prs }) => [section.id, prs.map((x) => x.number)]));

describe("Graphite-style sections", () => {
  const mine = { login: "flynn", avatarUrl: "" };
  it("routes your PRs into overlapping sections", () => {
    const approved = pr({ number: 1, author: mine, reviewDecision: "APPROVED" });
    const waiting = pr({ number: 2, author: mine, reviewRequests: [{ kind: "user", login: "sam" }] });
    const returned = pr({ number: 3, author: mine, reviewDecision: "CHANGES_REQUESTED" });
    const draft = pr({ number: 4, author: mine, isDraft: true });
    const s = sectionIds([approved, waiting, returned, draft]);
    expect(s["your-changes"]).toEqual(expect.arrayContaining([1, 2, 3]));
    expect(s["your-changes"]).not.toContain(4);
    expect(s.approved).toEqual([1]);
    expect(s["waiting-reviewers"]).toEqual([2]);
    expect(s.returned).toEqual([3]);
    expect(s.drafts).toEqual([4]);
  });

  it("needs-your-review and waiting-for-author from the reviewer side", () => {
    const req = pr({ number: 5, reviewRequests: [{ kind: "user", login: "flynn" }] });
    const reviewed = pr({
      number: 6,
      lastCommitAt: iso(30),
      reviews: [{ author: "flynn", state: "CHANGES_REQUESTED", submittedAt: iso(20), commitOid: "head2" }],
    });
    const s = sectionIds([req, reviewed]);
    expect(s["needs-review"]).toEqual([5]);
    expect(s["waiting-author"]).toEqual([6]);
  });

  it("recently merged PRs only appear in the merging section", () => {
    const merged = pr({ number: 7, author: mine, mergedAt: iso(5), reviewDecision: "APPROVED" });
    const s = sectionIds([], [merged]);
    expect(s.merging).toEqual([7]);
    expect(s["your-changes"]).toEqual([]);
    expect(s.approved).toEqual([]);
  });

  it("team perspective uses every member and renames sections", () => {
    const team = { ...newTeam("Platform", ["sam", "alan"]), githubTeam: "encom/core" };
    const tp = teamPerspective(team);
    const byAlan = pr({ number: 8, author: { login: "alan", avatarUrl: "" } });
    const teamReq = pr({ number: 9, author: { login: "zed", avatarUrl: "" }, reviewRequests: [{ kind: "team", org: "encom", slug: "core" }] });
    const s = sectionIds([byAlan, teamReq], [], tp);
    expect(s["your-changes"]).toContain(8);
    expect(s["needs-review"]).toEqual([9]);
    expect(sectionLabel("Needs your review", tp)).toBe("Needs Platform's review");
    expect(sectionLabel("Returned to you", tp)).toBe("Returned to Platform");
  });
});

describe("sprints", () => {
  const s = { lengthDays: 14, anchor: "2026-11-23", namePrefix: "Sprint" };
  it("finds the sprint containing a date", () => {
    const sp = sprintAt(s, T0); // 2026-12-01
    expect(sp.index).toBe(1);
    expect(new Date(sp.start).toISOString().slice(0, 10)).toBe("2026-11-23");
    expect(sprintByIndex(s, 2).start).toBe(sp.end);
    expect(sprintAt(s, Date.parse("2026-11-22T12:00:00Z")).index).toBe(0);
  });
  it("burnup tracks scope and done, counting carry-over from day 1", () => {
    const sp = sprintAt(s, T0);
    const pts = burnup(
      [
        { createdAt: "2026-11-10T00:00:00Z", mergedAt: "2026-11-25T10:00:00Z" }, // carried over, merged day 3
        { createdAt: "2026-11-26T10:00:00Z", mergedAt: null }, // added mid-sprint
        { createdAt: "2026-11-01T00:00:00Z", mergedAt: "2026-11-20T00:00:00Z" }, // merged before sprint: out
      ],
      sp,
      T0,
    );
    expect(pts[0]).toEqual({ day: "2026-11-23", scope: 1, done: 0 });
    expect(pts.find((p) => p.day === "2026-11-25")).toMatchObject({ scope: 1, done: 1 });
    expect(pts.at(-1)).toMatchObject({ scope: 2, done: 1 });
  });
});

describe("sprint board", () => {
  const sp = sprintAt({ lengthDays: 14, anchor: "2026-11-23", namePrefix: "S" }, T0);
  it("derives columns from PR state", () => {
    expect(columnOf(pr({ isDraft: true }))).toBe("draft");
    expect(columnOf(pr())).toBe("needs_review");
    expect(columnOf(pr({ reviews: [{ author: "x", state: "COMMENTED", submittedAt: iso(1), commitOid: "a" }] }))).toBe("in_review");
    expect(columnOf(pr({ reviewDecision: "APPROVED" }))).toBe("approved");
    expect(columnOf(pr({ mergeQueueEntry: { position: 1, state: "QUEUED", estimatedTimeToMerge: 1, enqueuedAt: iso(1) } }))).toBe("merging");
  });
  it("scopes to the team, includes in-sprint merges and builds swimlanes", () => {
    const team = newTeam("T", ["sam", "alan"]);
    const board = buildBoard({
      open: [pr({ id: "a" }), pr({ id: "b", author: { login: "zed", avatarUrl: "" } }), pr({ id: "c", author: { login: "alan", avatarUrl: "" }, ciState: "FAILURE" })],
      merged: [
        { id: "m1", number: 9, title: "x", url: "u", repo: "encom/grid", author: "alan", createdAt: iso(300), readyAt: iso(300), mergedAt: iso(30), additions: 1, deletions: 1, reviews: [], enqueuedAt: null },
        { id: "m2", number: 10, title: "y", url: "u", repo: "encom/grid", author: "alan", createdAt: iso(900), readyAt: iso(900), mergedAt: iso(800), additions: 1, deletions: 1, reviews: [], enqueuedAt: null },
      ],
      sprint: sp,
      team,
      staleAfterHours: 24,
      now: T0,
      swimlane: "assignee",
      quick: {},
    });
    expect(board.total).toBe(3);
    expect(board.done).toBe(1);
    expect(board.blocked).toBe(1);
    expect(board.lanes.map((l) => l.id)).toEqual(["sam", "alan"]);
    expect(board.columns.done[0].carriedOver).toBe(true);
  });
  it("maps drags to GitHub actions", () => {
    expect(moveFor("draft", "needs_review", true)).toBe("ready_for_review");
    expect(moveFor("in_review", "draft", true)).toBe("convert_to_draft");
    expect(moveFor("approved", "merging", true)).toBe("enqueue");
    expect(moveFor("approved", "merging", false)).toBe("merge");
    expect(moveFor("needs_review", "approved", true)).toBeNull();
    expect(moveFor("merging", "done", true)).toBeNull();
  });
});

describe("team digest and preferences", () => {
  it("summarizes the team's sprint and escapes text", () => {
    const team = { ...newTeam("Core", ["sam", "flynn"]), wipLimits: { needs_review: 1 } };
    const prs = [
      pr({ id: "1", number: 1, title: "<b>", reviewRequests: [{ kind: "user", login: "flynn" }], updatedAt: iso(30) }),
      pr({ id: "2", number: 2, reviewRequests: [{ kind: "user", login: "flynn" }] }),
      pr({ id: "3", number: 3, ciState: "FAILURE" }),
    ];
    const d = buildTeamDigest(team, prs, [], { staleAfterHours: 24, unaddressedAfterHours: 24, followUpAfterHours: 8, nudgeCooldownHours: 4 }, T0);
    expect(d.needsReview.map((x) => x.pr.number)).toEqual([1, 2]);
    expect(d.needsReview[0].stale).toBe(true);
    expect(d.blockers.map((b) => b.card.number)).toEqual([3]);
    expect(d.wipBreaches[0]).toMatchObject({ column: "needs_review", limit: 1 });
    const msg = JSON.stringify(buildDigestMessage(d, (l) => (l === "flynn" ? "<@U9>" : `@${l}`), "https://jw.dev"));
    expect(msg).toContain("&lt;b&gt;");
    expect(msg).toContain("<@U9>");
    expect(msg).toContain("/board?team=");
  });

  it("drops nudges a team switched off", () => {
    const team = { ...newTeam("Core", ["sam"]), notify: { ...newTeam("x").notify, stale: false } };
    const n = (kind: Nudge["kind"], author: string) => ({ kind, author, prId: "p", repo: "a/b", number: 1, title: "t", url: "u", recipients: [], teams: [], reason: "" }) as Nudge;
    const kept = applyTeamPreferences([n("STALE_PR", "sam"), n("QUEUE_BLOCKER", "sam"), n("STALE_PR", "other")], [team]);
    expect(kept.map((x) => `${x.kind}:${x.author}`)).toEqual(["QUEUE_BLOCKER:sam", "STALE_PR:other"]);
  });
});

describe("config v2", () => {
  it("migrates v1 teamMembers into a team and redacts secrets", () => {
    const c = parseConfig({ teamMembers: ["a", "b"], slack: { mode: "bot", botToken: "xoxb-1" } });
    expect(c.version).toBe(2);
    expect(c.teams[0].members).toEqual(["a", "b"]);
    expect(c.sections).toHaveLength(8);
    const withHook = parseConfig({ ...c, teams: [{ ...c.teams[0], slackWebhookUrl: "https://hooks.slack.com/services/X" }] });
    expect(withHook.teams[0].slackWebhookUrl).toContain("hooks.slack.com");
    const r = redactConfig(withHook);
    expect(r.slack.botToken).toBe("");
    expect(r.teams[0].slackWebhookUrl).toBe("");
  });
  it("rejects malformed teams and sections", () => {
    const c = parseConfig({ teams: [{ name: "" }, { name: "ok", members: ["bad login!", "good"], sprint: { lengthDays: -3, anchor: "nope" } }], sections: [{ name: "S", role: "evil", include: ["approved", "x"] }] });
    expect(c.teams).toHaveLength(1);
    expect(c.teams[0].members).toEqual(["good"]);
    expect(c.teams[0].sprint.lengthDays).toBe(14);
    expect(c.sections[0]).toMatchObject({ role: "any", include: ["approved"] });
  });
});
