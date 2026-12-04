import { describe, expect, it } from "vitest";
import { detectStacks } from "../stacks";
import type { PullRequest } from "../types";

const pr = (number: number, head: string, base: string, repo = "o/r"): PullRequest =>
  ({ id: `p${number}`, number, repo, headRefName: head, baseRefName: base, mergedAt: null }) as PullRequest;

describe("detectStacks", () => {
  it("finds a 3-PR chain and orders it from the trunk", () => {
    const s = detectStacks([pr(1, "a", "main"), pr(2, "b", "a"), pr(3, "c", "b"), pr(4, "solo", "main")]);
    expect(s.get("p1")).toEqual({ position: 1, size: 3, parent: null });
    expect(s.get("p3")).toEqual({ position: 3, size: 3, parent: 2 });
    expect(s.has("p4")).toBe(false);
  });

  it("does not link branches across repos", () => {
    expect(detectStacks([pr(1, "a", "main", "o/x"), pr(2, "b", "a", "o/y")]).size).toBe(0);
  });

  it("survives a cycle", () => {
    const s = detectStacks([pr(1, "a", "b"), pr(2, "b", "a")]);
    expect(s.size).toBeLessThanOrEqual(2);
  });
});
