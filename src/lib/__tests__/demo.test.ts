import { describe, expect, it } from "vitest";
import { computeInsights } from "../analytics";
import { DEFAULT_SLA } from "../config";
import { DEMO_TEAMS, SAMPLE_REPOS, SNAPSHOT_REPOS, demoAction, demoHistory, demoPulls, demoQueues, resetDemo } from "../demo";
import { dueNudges, suggestNudge } from "../nudges";
import { SECTION_ORDER, triage } from "../triage";

describe("demo data", () => {
  it("fills every triage section", async () => {
    await resetDemo();
    const { viewer: v, pulls } = await demoPulls();
    const viewer = v!;
    const t = triage(pulls, viewer);
    for (const s of SECTION_ORDER) expect(t[s].length, s).toBeGreaterThan(0);
  });

  it("has a 4-PR train, a blocked queue and a repo without a native queue", async () => {
    const { queues } = await demoQueues();
    const api = queues.find((q) => q.repo === "gridworks/api")!;
    expect(api.entries.map((e) => e.position)).toEqual([1, 2, 3, 4]);
    expect(queues.find((q) => q.repo === "gridworks/web")!.entries[0].state).toBe("UNMERGEABLE");
    expect(queues.find((q) => q.repo === "gridworks/infra")!.enabled).toBe(false);
  });

  it("enqueue / dequeue / merge mutate the store", async () => {
    await resetDemo();
    await demoAction("enqueue", "demo-gridworks/api-811");
    let api = (await demoQueues()).queues[0];
    expect(api.entries.at(-1)?.pullRequest.number).toBe(811);
    await demoAction("dequeue", "demo-gridworks/api-812");
    api = (await demoQueues()).queues[0];
    expect(api.entries[0].pullRequest.number).toBe(815);
    expect(api.entries[0].position).toBe(1);
    await demoAction("merge", "demo-gridworks/infra-428");
    expect((await demoPulls()).pulls.some((p) => p.number === 428)).toBe(false);
  });

  it("produces nudges and insights", async () => {
    await resetDemo();
    const { viewer, pulls } = await demoPulls();
    expect(pulls.filter((p) => suggestNudge(p, viewer!)).length).toBeGreaterThan(5);
    expect(Array.isArray(dueNudges(pulls, DEFAULT_SLA))).toBe(true);
    const { merged } = await demoHistory(30, SAMPLE_REPOS);
    const r = computeInsights(merged, 30);
    expect(r.totalMerged).toBeGreaterThan(40);
    expect(r.leaderboard.length).toBe(8);
    expect(r.avgQueueWait).not.toBeNull();
  });
});

describe("real-PR snapshot", () => {
  it("adds read-only public PRs, shifted to look current, with nothing private", async () => {
    await resetDemo();
    const { pulls } = await demoPulls(SNAPSHOT_REPOS);
    expect(SNAPSHOT_REPOS.length).toBeGreaterThan(3);
    expect(pulls.length).toBeGreaterThan(20);
    for (const p of pulls) {
      expect(SNAPSHOT_REPOS).toContain(p.repo);
      expect(p.url).toMatch(/^https:\/\/github\.com\//);
      expect(p.author.avatarUrl).toBe("");
      expect(p.author.email).toBeUndefined();
      for (const t of p.reviewThreads) for (const c of t.comments) expect(c.body.length).toBeLessThanOrEqual(160);
    }
    // The newest snapshot activity lands within the last day, however old the snapshot is.
    const newest = Math.max(...pulls.map((p) => Date.parse(p.updatedAt)));
    expect(Date.now() - newest).toBeLessThan(86_400_000);
    const { merged } = await demoHistory(30, SNAPSHOT_REPOS);
    expect(merged.length).toBeGreaterThan(20);
  });

  it("groups snapshot authors in their own demo team, apart from the sample teams", () => {
    const os = DEMO_TEAMS.find((t) => t.id === "demo-open-source")!;
    expect(os.members.length).toBeGreaterThan(20);
    expect(os.members).not.toContain("you");
  });
});
