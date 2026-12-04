"use client";

import { teamFilter } from "@/lib/teamRepos";
import { Clock, GitMerge, Hourglass, Loader2, RefreshCw, Ruler, TrainFront, Trophy } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Bar, BarChart, CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { useHistory } from "@/hooks/useGitHubData";
import { useWorkspaceConfig } from "@/hooks/useWorkspaceConfig";
import { historyPanels } from "@/lib/historyQuery";
import { resolveRange, restoreRange, storeRange, type ResolvedRange } from "@/lib/timeRange";
import { PerspectivePicker } from "../ui/Pickers";
import { TimeRangePicker } from "../ui/TimeRangePicker";
import { computeInsights, type InsightsReport } from "@/lib/analytics";
import { cx, hoursLabel } from "@/lib/format";
import { ConnectGate, GitHubErrors } from "../ConnectGate";
import { Avatar, EmptyState } from "../ui/primitives";

// Chart series come from the active theme (--color-chart-1..3). Each theme's
// set is validated with the dataviz validator against its own surface
// (all-pairs CVD + normal-vision separation, contrast): see globals.css.
const C = { cyan: "var(--color-chart-1)", amber: "var(--color-chart-2)", emerald: "var(--color-chart-3)" };
const AXIS = { stroke: "var(--color-line)", tick: { fill: "var(--color-mute)", fontSize: 11, fontFamily: "var(--font-mono)" } };

function Kpi({ icon, label, value, sub, tone }: { icon: ReactNode; label: string; value: string; sub?: string; tone: "cyan" | "amber" | "emerald" }) {
  return (
    <div className="panel relative overflow-hidden p-4">
      <div className="flex items-center gap-2 text-[11px] tracking-wider text-sub/60 uppercase">
        <span className={{ cyan: "text-wall", amber: "text-clu", emerald: "text-iso" }[tone]}>{icon}</span>
        {label}
      </div>
      <div className="mt-2 font-mono text-3xl font-semibold tabular-nums text-ink">{value}</div>
      {sub && <div className="mt-1 text-[11px] text-sub/60">{sub}</div>}
    </div>
  );
}

function ChartCard({ title, subtitle, children, table }: { title: string; subtitle?: string; children: ReactNode; table?: ReactNode }) {
  return (
    <section className="panel p-4">
      <h2 className="text-[13px] font-semibold">{title}</h2>
      {subtitle && <p className="mb-3 text-[11px] text-sub/60">{subtitle}</p>}
      <div className="h-56">{children}</div>
      {table && (
        <details className="mt-2 text-[11px] text-sub/70">
          <summary className="cursor-pointer select-none hover:text-wall">View as table</summary>
          <div className="mt-2 max-h-48 overflow-y-auto">{table}</div>
        </details>
      )}
    </section>
  );
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function TooltipBox({ active, payload, label, format }: any) {
  if (!active || !payload?.length) return null;
  return (
    <div className="rounded border border-line bg-panel-2 px-2.5 py-1.5 text-[11px] elev-1">
      <div className="mb-0.5 font-mono text-sub/70">{label}</div>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      {payload.map((p: any) => (
        <div key={p.dataKey} className="flex items-center gap-2 text-ink">
          <span className="size-2 rounded-sm" style={{ background: p.color ?? p.fill }} />
          {p.name}: <b className="font-mono">{format ? format(p.value, p.payload) : p.value}</b>
        </div>
      ))}
    </div>
  );
}

function SimpleTable({ head, rows }: { head: string[]; rows: (string | number)[][] }) {
  return (
    <table className="w-full font-mono">
      <thead>
        <tr className="text-left text-mute">{head.map((h) => <th key={h} className="py-1 pr-3 font-normal">{h}</th>)}</tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i} className="border-t border-line/50">{r.map((c, j) => <td key={j} className="py-1 pr-3">{c}</td>)}</tr>
        ))}
      </tbody>
    </table>
  );
}

function Bottlenecks({ b }: { b: InsightsReport["bottlenecks"] }) {
  const parts = [
    { key: "waitingForReview", label: "Waiting for first review", color: C.amber, v: b.waitingForReview ?? 0 },
    { key: "activeReview", label: "Active review rounds", color: C.cyan, v: b.activeReview ?? 0 },
    { key: "queueTransit", label: "Merge queue transit", color: C.emerald, v: b.queueTransit ?? 0 },
  ];
  const total = parts.reduce((a, p) => a + p.v, 0) || 1;
  const worst = parts.reduce((a, p) => (p.v > a.v ? p : a));
  return (
    <section className="panel p-4">
      <h2 className="text-[13px] font-semibold">Bottleneck breakdown</h2>
      <p className="mb-4 text-[11px] text-sub/60">
        Median hours per phase of a PR&apos;s life. Biggest drag: <span className="text-ink">{worst.label.toLowerCase()}</span>.
      </p>
      <div className="flex h-7 w-full gap-[2px] overflow-hidden rounded" role="img" aria-label={parts.map((p) => `${p.label} ${hoursLabel(p.v)}`).join(", ")}>
        {parts.map((p) => (
          <div key={p.key} title={`${p.label}: ${hoursLabel(p.v)}`} style={{ width: `${(p.v / total) * 100}%`, background: p.color }} className="min-w-[2px] first:rounded-l last:rounded-r transition-all" />
        ))}
      </div>
      <div className="mt-3 grid gap-2 sm:grid-cols-3">
        {parts.map((p) => (
          <div key={p.key} className="flex items-center gap-2 text-xs">
            <span className="size-2.5 rounded-sm" style={{ background: p.color }} />
            <span className="text-sub/80">{p.label}</span>
            <span className="ml-auto font-mono text-ink">{hoursLabel(p.v)}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

/** "Partial results": how many repos are missing and when they should fill in. */
function PartialNote({ missing, retryAt }: { missing: number; retryAt?: string | null }) {
  const at = retryAt ? Date.parse(retryAt) : NaN;
  const when = Number.isFinite(at) ? `around ${new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "on the next refresh";
  return (
    <div role="status" className="mb-3 flex items-center gap-2 rounded border border-line bg-panel/60 px-3 py-1.5 text-xs text-sub">
      <Loader2 className="size-3.5 shrink-0 animate-spin text-mute" />
      <span>
        <b className="text-ink">Partial results</b> · {missing} {missing === 1 ? "repo" : "repos"} still loading; they&apos;ll fill in {when}. Numbers below cover the rest.
      </span>
    </div>
  );
}

export function InsightsView() {
  const { teams, prefs, setPref, hydrated } = useWorkspaceConfig();
  // The range is resolved to fixed dates when it's picked, refreshed, or the page
  // loads, never on a timer: the query (and the panels) stay put as time passes.
  const [range, setRange] = useState<ResolvedRange | null>(null);
  useEffect(() => {
    if (hydrated && !range) setRange(restoreRange(prefs.insightsRange, Date.now())); // eslint-disable-line react-hooks/set-state-in-effect
  }, [hydrated, range, prefs.insightsRange]);
  const apply = useCallback(
    (r: ResolvedRange | null) => {
      if (!r) return;
      setRange(r);
      setPref("insightsRange", storeRange(r));
    },
    [setPref],
  );
  const scope = prefs.insightsTeam && teams.some((t) => `team:${t.id}` === prefs.insightsTeam) ? prefs.insightsTeam : "me";
  const team = scope.startsWith("team:") ? teams.find((t) => `team:${t.id}` === scope) ?? null : null;
  const history = useHistory(hydrated && range ? { from: range.from, to: range.to } : null);
  const report = useMemo(() => {
    if (!history.data || !range) return null;
    if (!team) return computeInsights(history.data.merged, range);
    // Team view: PRs in the team's repos or by its members; leaderboard limited to team members.
    const members = new Set(team.members.map((m) => m.toLowerCase()));
    const inTeam = teamFilter(team);
    const r = computeInsights(history.data.merged.filter(inTeam), range);
    return { ...r, leaderboard: r.leaderboard.filter((row) => members.has(row.login.toLowerCase())) };
  }, [history.data, range, team]);
  // Refresh: resolve the range again (to = now). Same dates (a fixed range): ask again anyway.
  const refresh = () => {
    if (!range) return;
    const next = resolveRange(range.expr, Date.now());
    if (next && (next.from !== range.from || next.to !== range.to)) apply(next);
    else history.refetch();
  };
  const panels = historyPanels(history);
  const missing = history.data?.missingRepos?.length ?? 0;
  const days = range ? Math.max(1, Math.floor((range.to - range.from) / 86_400_000)) : 0;
  const maxReviews = Math.max(1, ...(report?.leaderboard.map((r) => r.reviewsGiven) ?? [1]));

  return (
    <div className="mx-auto max-w-[1280px]">
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <div>
          <h1 className="text-lg font-semibold tracking-tight">
            Team Insights
          </h1>
          <p className="text-xs text-sub/60">Computed from GitHub merge history for the dates shown.</p>
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 sm:ml-auto sm:w-auto">
          <PerspectivePicker value={scope} onChange={(v) => setPref("insightsTeam", v)} meLabel="Everyone" />
          {range && <TimeRangePicker value={range} onChange={(e) => apply(resolveRange(e, Date.now()))} />}
          {range && (
            <button
              onClick={refresh}
              disabled={history.isFetching}
              className="flex h-8 items-center gap-1.5 rounded-full border border-line bg-panel px-3 text-xs text-sub hover:bg-panel-2 hover:text-ink disabled:opacity-60"
              title={range.live ? "Load up to now" : "Load again"}
            >
              <RefreshCw className={cx("size-3.5", history.isFetching && "animate-spin")} />
              Refresh
            </button>
          )}
        </div>
      </div>

      <div className="mb-4 empty:hidden"><ConnectGate error={history.error} /></div>
      <GitHubErrors errors={history.data?.errors} />
      {missing > 0 && <PartialNote missing={missing} retryAt={history.data?.retryAt} />}
      {panels.skeleton && <div className="grid gap-3 md:grid-cols-4">{[0, 1, 2, 3].map((i) => <div key={i} className="panel h-28 animate-pulse" />)}</div>}

      {report && report.totalMerged === 0 && <EmptyState icon={<GitMerge className="size-6" />} title={`No merged PRs ${team ? `by ${team.name} ` : ""}in ${range?.label.toLowerCase() ?? "this range"}`} />}

      {report && report.totalMerged > 0 && (
        <div className={cx("space-y-4 transition-opacity", panels.dimmed && "opacity-60")}>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Kpi tone="amber" icon={<Hourglass className="size-3.5" />} label="Median time to first review" value={hoursLabel(report.medianTimeToFirstReview)} sub="ready → first non-author review" />
            <Kpi tone="cyan" icon={<Clock className="size-3.5" />} label="Median time to merge" value={hoursLabel(report.medianTimeToMerge)} sub="ready for review → merged" />
            <Kpi tone="emerald" icon={<TrainFront className="size-3.5" />} label="Avg merge queue wait" value={hoursLabel(report.avgQueueWait)} sub={`${Math.round(report.queuedShare * 100)}% of PRs rode a merge queue`} />
            <Kpi tone="cyan" icon={<Ruler className="size-3.5" />} label={`Merged · ${days}d`} value={String(report.totalMerged)} sub={`avg ${Math.round(report.avgLinesChanged ?? 0)} lines changed`} />
          </div>

          <Bottlenecks b={report.bottlenecks} />

          <div className="grid gap-4 lg:grid-cols-2">
            <ChartCard title="PR throughput" subtitle="Merged PRs per week (weeks start Monday, UTC)"
              table={<SimpleTable head={["week", "merged", "avg lines"]} rows={report.throughput.map((w) => [w.week, w.merged, w.avgLines])} />}>
              <ResponsiveContainer>
                <BarChart data={report.throughput} margin={{ top: 8, right: 8, left: -18, bottom: 0 }}>
                  <CartesianGrid vertical={false} stroke="var(--color-line)" />
                  <XAxis dataKey="week" {...AXIS} tickFormatter={(w: string) => w.slice(5)} />
                  <YAxis allowDecimals={false} {...AXIS} />
                  <Tooltip cursor={{ fill: "var(--color-wall)", fillOpacity: 0.08 }} content={<TooltipBox format={(v: number, p: { avgLines: number }) => `${v} · avg ${p.avgLines} lines`} />} />
                  <Bar dataKey="merged" name="Merged" fill={C.cyan} radius={[4, 4, 0, 0]} maxBarSize={44} isAnimationActive={false} />
                </BarChart>
              </ResponsiveContainer>
            </ChartCard>

            <ChartCard title="Cycle time trend" subtitle="Daily median hours from ready-for-review to merged"
              table={<SimpleTable head={["day", "median h", "merged"]} rows={report.cycleTrend.map((d) => [d.day, d.medianHours, d.merged])} />}>
              <ResponsiveContainer>
                <LineChart data={report.cycleTrend} margin={{ top: 8, right: 8, left: -18, bottom: 0 }}>
                  <CartesianGrid vertical={false} stroke="var(--color-line)" />
                  <XAxis dataKey="day" {...AXIS} tickFormatter={(d: string) => d.slice(5)} minTickGap={24} />
                  <YAxis {...AXIS} unit="h" />
                  <Tooltip cursor={{ stroke: "var(--color-wall)", strokeOpacity: 0.4 }} content={<TooltipBox format={(v: number) => hoursLabel(v)} />} />
                  <Line type="monotone" dataKey="medianHours" name="Median time to merge" stroke={C.cyan} strokeWidth={2} dot={false} isAnimationActive={false}
                    activeDot={{ r: 4, stroke: "var(--color-panel)", strokeWidth: 2, fill: C.cyan }} />
                </LineChart>
              </ResponsiveContainer>
            </ChartCard>

            <ChartCard title="PR size distribution" subtitle="Lines changed (additions + deletions) per merged PR"
              table={<SimpleTable head={["size", "lines", "PRs"]} rows={report.sizeDistribution.map((b) => [b.bucket, b.label, b.count])} />}>
              <ResponsiveContainer>
                <BarChart data={report.sizeDistribution} margin={{ top: 8, right: 8, left: -18, bottom: 0 }}>
                  <CartesianGrid vertical={false} stroke="var(--color-line)" />
                  <XAxis dataKey="bucket" {...AXIS} />
                  <YAxis allowDecimals={false} {...AXIS} />
                  <Tooltip cursor={{ fill: "var(--color-wall)", fillOpacity: 0.08 }} content={<TooltipBox format={(v: number, p: { label: string }) => `${v} PRs (${p.label} lines)`} />} />
                  <Bar dataKey="count" name="PRs" fill={C.amber} radius={[4, 4, 0, 0]} maxBarSize={56} isAnimationActive={false} />
                </BarChart>
              </ResponsiveContainer>
            </ChartCard>

            <section className="panel p-4">
              <h2 className="flex items-center gap-2 text-[13px] font-semibold"><Trophy className="size-3.5 text-clu" /> Review load leaderboard</h2>
              <p className="mb-3 text-[11px] text-sub/60">PRs reviewed vs authored. Spot who carries the review load.</p>
              <div className="max-h-56 overflow-y-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-[10px] tracking-wider text-mute uppercase">
                      <th className="pb-1.5 font-normal">Engineer</th>
                      <th className="pb-1.5 font-normal">Reviewed</th>
                      <th className="pb-1.5 text-right font-normal">Comments</th>
                      <th className="pb-1.5 text-right font-normal">Authored</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.leaderboard.map((r, i) => (
                      <tr key={r.login} className="border-t border-line/50">
                        <td className="py-1.5">
                          <span className="flex items-center gap-2">
                            <span className="w-4 font-mono text-mute">{i + 1}</span>
                            <Avatar login={r.login} size={18} />
                            {r.login}
                          </span>
                        </td>
                        <td className="w-[40%] py-1.5">
                          <span className="flex items-center gap-2">
                            <span className="h-1.5 rounded-r" style={{ width: `${(r.reviewsGiven / maxReviews) * 100}%`, background: C.cyan, minWidth: 2 }} />
                            <span className="font-mono text-ink">{r.reviewsGiven}</span>
                          </span>
                        </td>
                        <td className="py-1.5 text-right font-mono text-sub/80">{r.reviewComments}</td>
                        <td className="py-1.5 text-right font-mono text-sub/80">{r.prsAuthored}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        </div>
      )}
    </div>
  );
}
