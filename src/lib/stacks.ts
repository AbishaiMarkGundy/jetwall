import type { PullRequest } from "./types";

export interface StackInfo {
  /** 1-based position from the bottom (the PR that targets the trunk). */
  position: number;
  size: number;
  /** PR this one is stacked on, if any. */
  parent: number | null;
}

/**
 * Detects stacks: a PR whose base branch is another open PR's head branch in the
 * same repo. Returns info only for PRs that are part of a stack of 2 or more.
 */
export function detectStacks(pulls: PullRequest[]): Map<string, StackInfo> {
  const byHead = new Map<string, PullRequest>();
  for (const p of pulls) if (!p.mergedAt) byHead.set(`${p.repo}:${p.headRefName}`, p);

  const parentOf = (p: PullRequest) => {
    const parent = byHead.get(`${p.repo}:${p.baseRefName}`);
    return parent && parent.id !== p.id ? parent : null;
  };

  const rootOf = new Map<string, { root: string; depth: number }>();
  for (const p of byHead.values()) {
    let cur = p;
    let depth = 1;
    const seen = new Set([p.id]);
    for (let next = parentOf(cur); next && !seen.has(next.id); next = parentOf(cur)) {
      seen.add(next.id);
      cur = next;
      depth++;
    }
    rootOf.set(p.id, { root: cur.id, depth });
  }

  const sizes = new Map<string, number>();
  for (const { root } of rootOf.values()) sizes.set(root, (sizes.get(root) ?? 0) + 1);

  const out = new Map<string, StackInfo>();
  for (const p of byHead.values()) {
    const r = rootOf.get(p.id)!;
    const size = sizes.get(r.root) ?? 1;
    if (size < 2) continue;
    out.set(p.id, { position: r.depth, size, parent: parentOf(p)?.number ?? null });
  }
  return out;
}
