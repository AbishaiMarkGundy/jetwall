import { describe, expect, it } from "vitest";
import { computeInsights } from "../analytics";
import { DEFAULT_SLA } from "../config";
import { demoAction, demoHistory, demoPulls, demoQueues, resetDemo } from "../demo";
import { dueNudges, suggestNudge } from "../nudges";
import { SECTION_ORDER, triage } from "../triage";

describe("demo data", () => {
  it("fills every triage section", async () => {
    resetDemo();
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
    resetDemo();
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
    resetDemo();
    const { viewer, pulls } = await demoPulls();
    expect(pulls.filter((p) => suggestNudge(p, viewer!)).length).toBeGreaterThan(5);
    expect(Array.isArray(dueNudges(pulls, DEFAULT_SLA))).toBe(true);
    const { merged } = await demoHistory(30);
    const r = computeInsights(merged, 30);
    expect(r.totalMerged).toBeGreaterThan(40);
    expect(r.leaderboard.length).toBe(8);
    expect(r.avgQueueWait).not.toBeNull();
  });
});
