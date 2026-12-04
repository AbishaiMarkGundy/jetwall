// Team Insights computed from merged-PR history pulled live from GitHub.
// Pure functions: no storage, so the same code powers live and demo data.
import type { MergedPullRequest } from "./types";

const HOUR = 3_600_000;

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function mean(values: number[]): number | null {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

const hoursBetween = (a: string, b: string) => Math.max(0, (Date.parse(b) - Date.parse(a)) / HOUR);

/** First non-author review submitted after the PR became ready. */
export function firstReviewAt(pr: MergedPullRequest): string | null {
  const times = pr.reviews
    .filter((r) => r.author.toLowerCase() !== pr.author.toLowerCase())
    .map((r) => r.submittedAt)
    .sort();
  return times[0] ?? null;
}

export interface PrPhases {
  waitingForReview: number; // ready -> first review (h)
  activeReview: number; // first review -> enqueued (or merged) (h)
  queueTransit: number; // enqueued -> merged (h), 0 without a merge queue
}

export function phases(pr: MergedPullRequest): PrPhases | null {
  const first = firstReviewAt(pr);
  if (!first) return null;
  const end = pr.enqueuedAt && pr.enqueuedAt > first ? pr.enqueuedAt : pr.mergedAt;
  return {
    waitingForReview: hoursBetween(pr.readyAt, first),
    activeReview: hoursBetween(first, end),
    queueTransit: pr.enqueuedAt ? hoursBetween(pr.enqueuedAt, pr.mergedAt) : 0,
  };
}

export type SizeBucket = "XS" | "S" | "M" | "L" | "XL";
export const SIZE_BUCKETS: { bucket: SizeBucket; max: number; label: string }[] = [
  { bucket: "XS", max: 10, label: "< 10" },
  { bucket: "S", max: 50, label: "10–49" },
  { bucket: "M", max: 250, label: "50–249" },
  { bucket: "L", max: 1000, label: "250–999" },
  { bucket: "XL", max: Infinity, label: "1000+" },
];

export function sizeBucket(linesChanged: number): SizeBucket {
  return SIZE_BUCKETS.find((b) => linesChanged < b.max)!.bucket;
}

/** Monday 00:00 UTC of the week containing `iso`, as YYYY-MM-DD. */
export function weekStart(iso: string): string {
  const d = new Date(iso);
  const day = (d.getUTCDay() + 6) % 7; // Monday = 0
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - day);
  return d.toISOString().slice(0, 10);
}

export interface LeaderboardRow {
  login: string;
  reviewsGiven: number; // distinct PRs reviewed (not their own)
  reviewComments: number;
  prsAuthored: number;
  linesAuthored: number;
}

export interface InsightsReport {
  totalMerged: number;
  medianTimeToFirstReview: number | null; // hours
  medianTimeToMerge: number | null; // hours, ready -> merged
  avgQueueWait: number | null; // hours, enqueued -> merged (queued PRs only)
  queuedShare: number; // fraction of merged PRs that went through a merge queue
  avgLinesChanged: number | null;
  throughput: { week: string; merged: number; avgLines: number }[];
  sizeDistribution: { bucket: SizeBucket; label: string; count: number }[];
  leaderboard: LeaderboardRow[];
  bottlenecks: { waitingForReview: number | null; activeReview: number | null; queueTransit: number | null };
  /** Daily median time-to-merge, for the cycle-time trend line. */
  cycleTrend: { day: string; medianHours: number; merged: number }[];
}

export function computeInsights(merged: MergedPullRequest[], range: number | { from: number; to: number }, now = Date.now()): InsightsReport {
  const { from: since, to } = typeof range === "number" ? { from: now - range * 86_400_000, to: now } : range;
  now = to;
  const prs = merged.filter((p) => {
    const t = Date.parse(p.mergedAt);
    return t >= since && t <= to;
  });

  const firstReview = prs.flatMap((p) => {
    const f = firstReviewAt(p);
    return f ? [hoursBetween(p.readyAt, f)] : [];
  });
  const toMerge = prs.map((p) => hoursBetween(p.readyAt, p.mergedAt));
  const queued = prs.filter((p) => p.enqueuedAt);
  const queueWait = queued.map((p) => hoursBetween(p.enqueuedAt!, p.mergedAt));
  const lines = prs.map((p) => p.additions + p.deletions);

  // Throughput: every week in range, including empty ones, so gaps are visible.
  const weeks = new Map<string, number[]>();
  for (let t = weekStart(new Date(since).toISOString()); t <= weekStart(new Date(now).toISOString()); ) {
    weeks.set(t, []);
    const d = new Date(t + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + 7);
    t = d.toISOString().slice(0, 10);
  }
  for (const p of prs) weeks.get(weekStart(p.mergedAt))?.push(p.additions + p.deletions);
  const throughput = [...weeks.entries()].map(([week, ls]) => ({
    week,
    merged: ls.length,
    avgLines: Math.round(mean(ls) ?? 0),
  }));

  const sizeDistribution = SIZE_BUCKETS.map(({ bucket, label }) => ({
    bucket,
    label,
    count: lines.filter((l) => sizeBucket(l) === bucket).length,
  }));

  const board = new Map<string, LeaderboardRow>();
  const row = (login: string) => {
    const k = login.toLowerCase();
    if (!board.has(k)) board.set(k, { login, reviewsGiven: 0, reviewComments: 0, prsAuthored: 0, linesAuthored: 0 });
    return board.get(k)!;
  };
  for (const p of prs) {
    const a = row(p.author);
    a.prsAuthored++;
    a.linesAuthored += p.additions + p.deletions;
    const reviewers = new Set<string>();
    for (const r of p.reviews) {
      if (r.author.toLowerCase() === p.author.toLowerCase()) continue;
      reviewers.add(r.author);
      row(r.author).reviewComments += r.comments;
    }
    for (const r of reviewers) row(r).reviewsGiven++;
  }
  const leaderboard = [...board.values()]
    .filter((r) => r.login !== "ghost")
    .sort((a, b) => b.reviewsGiven - a.reviewsGiven || b.reviewComments - a.reviewComments || b.prsAuthored - a.prsAuthored);

  const ph = prs.map(phases).filter((x): x is PrPhases => x !== null);
  const queuedPh = ph.filter((p) => p.queueTransit > 0);

  const byDay = new Map<string, number[]>();
  for (const p of prs) {
    const day = p.mergedAt.slice(0, 10);
    byDay.set(day, [...(byDay.get(day) ?? []), hoursBetween(p.readyAt, p.mergedAt)]);
  }
  const cycleTrend = [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, hs]) => ({ day, medianHours: round1(median(hs)!), merged: hs.length }));

  return {
    totalMerged: prs.length,
    medianTimeToFirstReview: median(firstReview),
    medianTimeToMerge: median(toMerge),
    avgQueueWait: mean(queueWait),
    queuedShare: prs.length ? queued.length / prs.length : 0,
    avgLinesChanged: mean(lines),
    throughput,
    sizeDistribution,
    leaderboard,
    bottlenecks: {
      waitingForReview: median(ph.map((p) => p.waitingForReview)),
      activeReview: median(ph.map((p) => p.activeReview)),
      queueTransit: median(queuedPh.map((p) => p.queueTransit)),
    },
    cycleTrend,
  };
}

const round1 = (n: number) => Math.round(n * 10) / 10;
