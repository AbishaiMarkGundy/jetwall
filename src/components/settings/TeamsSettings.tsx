"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { AlertTriangle, Check, ChevronDown, ChevronRight, Copy, Download, Eye, GitPullRequest, History, Plus, RefreshCw, Save, Send, Trash2, Undo2, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useHistory, usePulls, useTeamMembersImport } from "@/hooks/useGitHubData";
import { useWorkspaceConfig } from "@/hooks/useWorkspaceConfig";
import { useIdentityLookup, useSlackIdentities } from "@/hooks/useSlackIdentities";
import { COLUMN_META } from "@/lib/board";
import { BOARD_COLUMNS, LOGIN_RE, newTeam, parseWorkflowMentions, type Team, type TeamNotify } from "@/lib/config";
import { buildDigestMessage, buildTeamDigest } from "@/lib/digest";
import { ageShort, cx } from "@/lib/format";
import {
  applyTeamPatch,
  channelError,
  describeChange,
  diffTeam,
  isEmptyPatch,
  patchFields,
  REDACTED_BOT_TOKEN,
  REDACTED_WEBHOOK,
  type AuditEntry,
  type ProposalKind,
  type TeamRegistryPayload,
} from "@/lib/teamRegistry";
import { fmtSprintRange, sprintAt } from "@/lib/sprint";
import type { SlackMessage } from "@/lib/slack/blocks";
import { BlockPreview } from "../NudgeCenter";
import { Button, Pill } from "../ui/primitives";
import { useToast } from "../ui/Toast";
import { MemberIdentities } from "../slack/IdentityEditor";
import { ScheduleFields } from "./ScheduleFields";
import { DEFAULT_STALE_SCHEDULE } from "@/lib/staleSchedule";
import { TeamSlackApp } from "../slack/TeamSlackApp";
import { ListEditor } from "../ui/ListEditor";
import { withBase } from "@/lib/basePath";
import { useScopedRepos } from "@/hooks/useGitHubData";
import { assignRepo, ownerOf, repoKey } from "@/lib/teamRepos";

const input = "h-8 rounded-md border border-line bg-canvas/60 px-2.5 text-xs text-ink placeholder:text-mute focus:border-wall/60 focus:outline-none";
const label = "mb-1.5 block text-[11px] font-semibold tracking-wider text-mute uppercase";

const omit = <T,>(o: Record<string, T>, k: string) => Object.fromEntries(Object.entries(o).filter(([key]) => key !== k));

const NOTIFY_LABEL: Record<keyof TeamNotify, string> = {
  digest: "Daily digest to the team channel",
  stale: "Stale PR alerts",
  unaddressed: "Unaddressed comment alerts",
  followUp: "Reviewer follow-ups",
  queueBlocker: "Merge queue blocker / eviction alerts",
  mirrorBlockersToChannel: "Mirror queue blockers to the team channel",
  prioritized: "Post when someone prioritizes a team PR on the Merge Queue page",
  dmRecipients: "Slack app: also DM each tagged person",
};

export function TeamsSettings() {
  const { config, update, teams: savedTeams, registry, sharedTeams, refetchRegistry } = useWorkspaceConfig();
  // Shared store: edits are drafts until saved (approvers) or proposed. Each draft
  // remembers the team it started from (`bases`): saving sends only the fields that
  // changed since then, plus that team's rev, so a stale page can't overwrite others.
  const [drafts, setDrafts] = useState<Record<string, Team>>({});
  const [bases, setBases] = useState<Record<string, Team>>({});
  const [removeHook, setRemoveHook] = useState<Record<string, boolean>>({});
  const [removeBot, setRemoveBot] = useState<Record<string, boolean>>({});
  const removeOpts = (id: string) => ({ removeWebhook: removeHook[id], removeSlackBot: removeBot[id] });
  const [conflicts, setConflicts] = useState<Record<string, { message: string; current: Team | null; showDiff: boolean }>>({});
  const [created, setCreated] = useState<Team[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const teams = useMemo(
    () => [...created, ...savedTeams.map((t) => drafts[t.id] ?? t)],
    [created, savedTeams, drafts],
  );
  const isNew = (id: string) => created.some((t) => t.id === id);
  const dirty = (id: string) => isNew(id) || !!drafts[id] || !!removeHook[id] || !!removeBot[id];
  /** Drop a team's draft, base and conflict (after saving, discarding or reloading). */
  const forget = (id: string) => {
    setCreated((c) => c.filter((t) => t.id !== id));
    setDrafts((d) => omit(d, id));
    setBases((b) => omit(b, id));
    setRemoveHook((r) => omit(r, id));
    setRemoveBot((r) => omit(r, id));
    setConflicts((c) => omit(c, id));
  };
  const [openId, setOpenId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [digest, setDigest] = useState<{ team: Team; msg: SlackMessage; names: Record<string, string> } | null>(null);
  const [sending, setSending] = useState(false);
  const pulls = usePulls();
  const history = useHistory(30);
  const toast = useToast();
  const usingDemoTeams = config.demoMode && !config.teams.length && !(sharedTeams && registry?.teams.length);
  const canApply = sharedTeams && !!registry?.canApprove;

  const submit = async (kind: ProposalKind, team: Team, apply: boolean) => {
    const base = bases[team.id] ?? savedTeams.find((t) => t.id === team.id);
    let body: Record<string, unknown>;
    if (kind === "create") body = { kind, team, note, apply };
    else if (kind === "delete") body = { kind, teamId: team.id, baseRev: base?.rev ?? 0, note, apply };
    else {
      if (!base) return;
      const patch = diffTeam(base, team, removeOpts(team.id));
      if (isEmptyPatch(patch)) {
        forget(team.id);
        toast({ tone: "info", title: "Nothing changed" });
        return;
      }
      body = { kind, teamId: team.id, baseRev: base.rev ?? 0, patch, note, apply };
    }
    setBusy(team.id);
    try {
      const res = await fetch(withBase("/api/teams/proposals"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const j = await res.json();
      if (res.status === 409 && j.conflict) {
        setConflicts((c) => ({ ...c, [team.id]: { message: j.error, current: j.conflict.current, showDiff: false } }));
        return;
      }
      if (!res.ok) throw new Error(j.error ?? `Failed (${res.status})`);
      forget(team.id);
      setNote("");
      refetchRegistry();
      toast(apply
        ? { tone: "ok", title: kind === "delete" ? `Deleted ${team.name}` : `Saved ${team.name}` }
        : { tone: "ok", title: "Proposal sent", body: "An approver can accept it in Settings → Teams" });
    } catch (e) {
      toast({ tone: "warn", title: "Couldn't save the team", body: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };
  // Clock read after mount (prerender-safe, render stays pure).
  const [now, setNow] = useState(0);
  useEffect(() => setNow(Date.now()), []); // eslint-disable-line react-hooks/set-state-in-effect

  const setTeam = (id: string, patch: Partial<Team> | ((t: Team) => Partial<Team>)) => {
    const apply = (t: Team) => ({ ...t, ...(typeof patch === "function" ? patch(t) : patch) });
    if (!sharedTeams) {
      update((c) => ({ teams: c.teams.map((t) => (t.id === id ? apply(t) : t)) }));
    } else if (isNew(id)) {
      setCreated((c) => c.map((t) => (t.id === id ? apply(t) : t)));
    } else {
      const saved = savedTeams.find((t) => t.id === id);
      const base = drafts[id] ?? saved;
      if (!base) return;
      if (!bases[id] && saved) setBases((b) => ({ ...b, [id]: saved }));
      setDrafts((d) => ({ ...d, [id]: apply(base) }));
    }
  };
  const addTeam = (teamName: string) => {
    const t = newTeam(teamName);
    if (sharedTeams) setCreated((c) => [t, ...c]);
    else update((c) => ({ teams: [...c.teams, t] }));
    setOpenId(t.id);
    setName("");
  };

  const lookup = useIdentityLookup();
  const viewerLogin = useSlackIdentities().data?.login?.toLowerCase() ?? null;
  const mention = useMemo(() => {
    return (login: string) => {
      const id = lookup(login).slackId;
      return id ? `<@${id}>` : `@${login}`;
    };
  }, [lookup]);

  const previewDigest = (team: Team) => {
    if (!pulls.data || !history.data) {
      toast({ tone: "info", title: "Still loading PR data…" });
      return;
    }
    const d = buildTeamDigest(team, pulls.data.pulls, history.data.merged, config.sla);
    const names: Record<string, string> = {};
    for (const l of team.members) {
      const id = lookup(l);
      if (id.slackId) names[id.slackId] = id.handle || l;
    }
    setDigest({ team, names, msg: buildDigestMessage(d, mention, window.location.origin + withBase("")) });
  };

  const sendDigest = async (team: Team) => {
    if (config.demoMode) {
      toast({ tone: "info", title: "Demo mode: preview only", body: "Turn off Demo Mode and configure Slack to post digests." });
      return;
    }
    setSending(true);
    try {
      const res = await fetch(withBase("/api/slack/digest"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ config, teamId: team.id }),
      });
      const j = await res.json();
      if (!res.ok && res.status !== 207) throw new Error(j.error ?? `Failed (${res.status})`);
      if (j.delivery?.ok) toast({ tone: "ok", title: `Digest posted for ${team.name}`, body: j.channel ?? undefined });
      else toast({ tone: "warn", title: "Digest not delivered", body: j.delivery?.error });
      setDigest(null);
    } catch (e) {
      toast({ tone: "warn", title: "Digest failed", body: e instanceof Error ? e.message : String(e) });
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="space-y-3">
      <StoreBanner registry={registry} />
      {registry && registry.proposals.length > 0 && (
        <Proposals registry={registry} teams={savedTeams} onDone={refetchRegistry} />
      )}
      {usingDemoTeams && (
        <div className="flex flex-wrap items-center gap-3 rounded-shape border border-clu/40 bg-clu/5 px-3 py-2 text-xs text-clu">
          Showing the demo teams. Copy them to start customizing.
          <Button tone="amber" size="xs" className="ml-auto" onClick={() => {
            if (sharedTeams) setCreated(savedTeams.map((t) => ({ ...t })));
            else update({ teams: savedTeams });
          }}><Copy className="size-3" /> Copy demo teams</Button>
        </div>
      )}
      {!usingDemoTeams && (
        <div className="flex gap-2">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="New team name, e.g. Platform" className={cx(input, "flex-1")}
            onKeyDown={(e) => {
              if (e.key === "Enter" && name.trim()) addTeam(name.trim());
            }} />
          <Button tone="cyan" disabled={!name.trim()} onClick={() => addTeam(name.trim())}><Plus className="size-3.5" /> New team</Button>
        </div>
      )}

      {teams.map((t) => {
        const open = openId === t.id;
        const sp = sprintAt(t.sprint, now || Date.parse(`${t.sprint.anchor}T00:00:00Z`));
        return (
          <div key={t.id} className={cx("rounded-shape border", open ? "border-wall/40" : "border-line")}>
            <button onClick={() => setOpenId(open ? null : t.id)} className="flex w-full items-center gap-2 px-3 py-2.5 text-left">
              {open ? <ChevronDown className="size-4 text-mute" /> : <ChevronRight className="size-4 text-mute" />}
              <span className="text-[13px] font-semibold">{t.name}</span>
              <span className="font-mono text-[11px] text-mute">{t.members.length} members</span>
              {t.slackChannel && <Pill tone="cyan">{t.slackChannel}</Pill>}
              {sharedTeams && dirty(t.id) && <Pill tone="amber">{isNew(t.id) ? "new · not saved" : "edited"}</Pill>}
              <span className="ml-auto hidden font-mono text-[11px] text-sub/60 sm:inline">{sp.name} · {fmtSprintRange(sp)}</span>
            </button>
            {open && (
              <fieldset disabled={usingDemoTeams} className="space-y-4 border-t border-line p-3 text-xs disabled:opacity-80">
                {conflicts[t.id] && (
                  <ConflictBanner
                    message={conflicts[t.id].message}
                    showDiff={conflicts[t.id].showDiff}
                    theirs={conflicts[t.id].current && bases[t.id] ? describeChange(bases[t.id], conflicts[t.id].current!, "update") : []}
                    mine={bases[t.id] ? patchFields(diffTeam(bases[t.id], t, removeOpts(t.id))) : []}
                    onReload={() => {
                      forget(t.id);
                      refetchRegistry();
                    }}
                    onToggleDiff={() => setConflicts((c) => ({ ...c, [t.id]: { ...c[t.id], showDiff: !c[t.id].showDiff } }))}
                    onKeepMine={
                      conflicts[t.id].current
                        ? () => {
                            // Re-base my edits on the current team: same changed fields, its rev.
                            const current = conflicts[t.id].current!;
                            const mine = diffTeam(bases[t.id] ?? current, t, removeOpts(t.id));
                            setBases((b) => ({ ...b, [t.id]: current }));
                            setDrafts((d) => ({ ...d, [t.id]: applyTeamPatch(current, { ...mine, removeWebhook: undefined, removeSlackBot: undefined }) }));
                            setConflicts((c) => omit(c, t.id));
                            refetchRegistry();
                          }
                        : undefined
                    }
                  />
                )}
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label className={label}>Name</label>
                    <input value={t.name} onChange={(e) => setTeam(t.id, { name: e.target.value })} className={cx(input, "w-full")} />
                  </div>
                  <div>
                    <label className={label}>GitHub team (import members)</label>
                    <GithubTeamImport team={t} onMembers={(members) => setTeam(t.id, (x) => ({ members: [...new Set([...x.members, ...members])] }))}
                      onChange={(githubTeam) => setTeam(t.id, { githubTeam })} />
                  </div>
                </div>

                <div>
                  <label className={label}>Members (GitHub logins)</label>
                  <ListEditor items={t.members} onChange={(members) => setTeam(t.id, { members })} placeholder="octocat hubot" validate={(v) => LOGIN_RE.test(v)} />
                </div>

                <div>
                  <label className={label}>Repos</label>
                  <TeamReposEditor
                    team={t}
                    teams={teams}
                    shared={sharedTeams}
                    onAdd={(repo) => {
                      // Shared: part of this team's edit; saving moves it off its old team. Local: move now.
                      if (sharedTeams) setTeam(t.id, (x) => ({ repos: [...x.repos.filter((r) => r !== repo), repo] }));
                      else update((c) => ({ teams: assignRepo(c.teams, repo, t.id).teams }));
                    }}
                    onRemove={(repo) => setTeam(t.id, (x) => ({ repos: x.repos.filter((r) => r !== repo) }))}
                  />
                </div>

                <div>
                  <label className={label}>Sprint cadence</label>
                  <div className="flex flex-wrap items-center gap-2">
                    <input type="number" min={1} max={60} value={t.sprint.lengthDays} aria-label="Sprint length in days"
                      onChange={(e) => setTeam(t.id, (x) => ({ sprint: { ...x.sprint, lengthDays: Math.max(1, Number(e.target.value) || 14) } }))} className={cx(input, "w-16 text-right font-mono")} />
                    <span className="text-sub/70">days, starting</span>
                    <input type="date" value={t.sprint.anchor} aria-label="Any sprint start date"
                      onChange={(e) => e.target.value && setTeam(t.id, (x) => ({ sprint: { ...x.sprint, anchor: e.target.value } }))} className={cx(input, "font-mono")} />
                    <span className="text-sub/70">named</span>
                    <input value={t.sprint.namePrefix} aria-label="Sprint name prefix"
                      onChange={(e) => setTeam(t.id, (x) => ({ sprint: { ...x.sprint, namePrefix: e.target.value } }))} className={cx(input, "w-28")} />
                    <span className="font-mono text-wall">→ {sp.name}</span>
                  </div>
                </div>

                <div>
                  <label className={label}>Board WIP limits (blank = none)</label>
                  <div className="flex flex-wrap gap-3">
                    {BOARD_COLUMNS.filter((c) => c !== "done").map((c) => (
                      <label key={c} className="flex items-center gap-1.5 text-sub/80">
                        {COLUMN_META[c].label}
                        <input type="number" min={0} value={t.wipLimits[c] ?? ""}
                          onChange={(e) => setTeam(t.id, (x) => {
                            const n = Number(e.target.value);
                            const w = { ...x.wipLimits };
                            if (n > 0) w[c] = n;
                            else delete w[c];
                            return { wipLimits: w };
                          })}
                          className={cx(input, "w-14 text-right font-mono")} />
                      </label>
                    ))}
                  </div>
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label className={label}>Slack channel (bot)</label>
                    <input value={t.slackChannel} onChange={(e) => setTeam(t.id, { slackChannel: e.target.value })} placeholder="#team-platform or C0123ABC"
                      aria-invalid={!!channelError(t.slackChannel)} className={cx(input, "w-full font-mono", channelError(t.slackChannel) && "border-fail/60")} />
                    {channelError(t.slackChannel) && <p className="mt-1 text-[11px] text-fail">{channelError(t.slackChannel)}</p>}
                  </div>
                  <div>
                    <label className={label}>…or team incoming webhook</label>
                    {(() => {
                      const stored = (bases[t.id] ?? savedTeams.find((x) => x.id === t.id))?.slackWebhookUrl === REDACTED_WEBHOOK;
                      const removing = !!removeHook[t.id];
                      return (
                        <>
                          <input type="password" autoComplete="off" disabled={removing}
                            value={t.slackWebhookUrl === REDACTED_WEBHOOK ? "" : t.slackWebhookUrl}
                            onChange={(e) => setTeam(t.id, { slackWebhookUrl: e.target.value || (stored ? REDACTED_WEBHOOK : "") })}
                            placeholder={removing ? "Will be removed on save" : stored ? "Set on server · paste a new URL to replace it" : "https://hooks.slack.com/services/…"}
                            className={cx(input, "w-full font-mono")} />
                          {sharedTeams && stored && canApply && (
                            <button type="button" className="mt-1 text-[11px] text-fail hover:underline"
                              onClick={() => {
                                setRemoveHook((r) => (removing ? omit(r, t.id) : { ...r, [t.id]: true }));
                                const saved = savedTeams.find((x) => x.id === t.id);
                                if (!bases[t.id] && saved) setBases((b) => ({ ...b, [t.id]: saved }));
                              }}>
                              {removing ? "Keep webhook" : "Remove webhook"}
                            </button>
                          )}
                        </>
                      );
                    })()}
                  </div>
                </div>

                <div>
                  <label className={label}>Slack app (optional)</label>
                  <TeamSlackApp
                    team={t}
                    stored={(bases[t.id] ?? savedTeams.find((x) => x.id === t.id))?.slackBotToken === REDACTED_BOT_TOKEN}
                    removing={!!removeBot[t.id]}
                    saved={sharedTeams && !isNew(t.id)}
                    shared={sharedTeams}
                    canChange={canApply || (!!viewerLogin && t.members.some((m) => m.toLowerCase() === viewerLogin))}
                    demo={config.demoMode}
                    onToken={(slackBotToken) => setTeam(t.id, { slackBotToken })}
                    onToggleRemove={() => {
                      setRemoveBot((r) => (r[t.id] ? omit(r, t.id) : { ...r, [t.id]: true }));
                      const saved = savedTeams.find((x) => x.id === t.id);
                      if (!bases[t.id] && saved) setBases((b) => ({ ...b, [t.id]: saved }));
                    }}
                  />
                </div>

                <div>
                  <label className={label}>Mentions through a Slack workflow webhook</label>
                  <div className="flex flex-wrap items-start gap-3">
                    <select value={t.workflowMentions} onChange={(e) => setTeam(t.id, { workflowMentions: parseWorkflowMentions(e.target.value) })}
                      aria-label="How workflow posts tag people" className={cx(input, "w-auto")}>
                      <option value="slots">Tag up to 5 people (user1…user5)</option>
                      <option value="user-variable">Tag 1 person (single user variable)</option>
                      <option value="text-only">Text only (@login, nobody tagged)</option>
                    </select>
                    <p className="min-w-0 flex-1 text-[11px] text-sub/70">
                      {t.workflowMentions === "text-only" ? (
                        <>One post per nudge. Workflow variable: <code className="font-mono text-ink">text</code>; message: <code className="font-mono text-ink">{"{text}"}</code>.</>
                      ) : t.workflowMentions === "user-variable" ? (
                        <>One post per nudge, tagging the first person with a Slack ID; the rest are named in the text. Variables: <code className="font-mono text-ink">text</code> and <code className="font-mono text-ink">user</code> (Slack user ID); message: <code className="font-mono text-ink">{"{user} {text}"}</code>. Switch to user1…user5 to tag everyone.</>
                      ) : (
                        <>One post per nudge, tagging everyone. Variables: <code className="font-mono text-ink">text</code> and <code className="font-mono text-ink">user1</code>…<code className="font-mono text-ink">user5</code> (each Slack user ID); message: <code className="font-mono text-ink">{"{user1} {user2} {user3} {user4} {user5} {text}"}</code>. A 6th person on is named in the text (&quot;also: @…&quot;). Digests send only <code className="font-mono text-ink">text</code>.</>
                      )}
                    </p>
                  </div>
                </div>

                <div>
                  <label className={label}>Daily digest &amp; reminders</label>
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-3 text-sub/80">
                      <label className="flex cursor-pointer items-center gap-1.5">
                        <input type="radio" name={`schedule-${t.id}`} checked={!t.schedule} onChange={() => setTeam(t.id, { schedule: null })} className="accent-wall" />
                        Use the default (Settings → Default daily schedule)
                      </label>
                      <label className="flex cursor-pointer items-center gap-1.5">
                        <input type="radio" name={`schedule-${t.id}`} checked={!!t.schedule} onChange={() => setTeam(t.id, { schedule: t.schedule ?? { ...DEFAULT_STALE_SCHEDULE } })} className="accent-wall" />
                        Custom
                      </label>
                    </div>
                    {t.schedule && <ScheduleFields value={t.schedule} onChange={(v) => setTeam(t.id, { schedule: v })} idPrefix={`jw-team-${t.id}`} />}
                    <p className="text-[11px] text-sub/60">When this team&apos;s daily digest and stale-PR reminders go out. Comment, follow-up and merge-queue nudges stay hourly.</p>
                  </div>
                </div>

                <div>
                  <label className={label}>Notifications</label>
                  <div className="grid gap-1.5 sm:grid-cols-2">
                    {(Object.keys(NOTIFY_LABEL) as (keyof TeamNotify)[]).map((k) => (
                      <label key={k} className="flex cursor-pointer items-center gap-2 text-sub/80">
                        <input type="checkbox" checked={t.notify[k]} onChange={(e) => setTeam(t.id, (x) => ({ notify: { ...x.notify, [k]: e.target.checked } }))} className="accent-wall" />
                        {NOTIFY_LABEL[k]}
                      </label>
                    ))}
                  </div>
                </div>

                {sharedTeams && dirty(t.id) && (
                  <div className="space-y-2 rounded-shape border border-wall/30 bg-wall/5 p-3">
                    <label className={label}>Why this change? (shown to reviewers)</label>
                    <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} placeholder="e.g. Dana joined Platform this sprint" className={cx(input, "h-auto w-full py-1.5")} />
                    <div className="flex flex-wrap gap-2">
                      {canApply && (
                        <Button tone="cyan" type="button" disabled={busy === t.id || !!channelError(t.slackChannel)} onClick={() => void submit(isNew(t.id) ? "create" : "update", t, true)}>
                          <Save className="size-3.5" /> Save
                        </Button>
                      )}
                      <Button tone={canApply ? "ghost" : "cyan"} type="button" disabled={busy === t.id || !!channelError(t.slackChannel)} onClick={() => void submit(isNew(t.id) ? "create" : "update", t, false)}>
                        <GitPullRequest className="size-3.5" /> Propose for review
                      </Button>
                      <Button type="button" onClick={() => forget(t.id)}><Undo2 className="size-3.5" /> Discard</Button>
                    </div>
                  </div>
                )}
                {!usingDemoTeams && <div className="flex flex-wrap gap-2 border-t border-line pt-3">
                  <Button tone="cyan" onClick={() => previewDigest(t)} type="button"><Eye className="size-3.5" /> Preview digest</Button>
                  {!usingDemoTeams && !isNew(t.id) && (
                    <Button tone="danger" className="ml-auto" type="button" disabled={busy === t.id} onClick={() => {
                      if (!window.confirm(sharedTeams && !canApply ? `Propose deleting team ${t.name}?` : `Delete team ${t.name}?`)) return;
                      if (sharedTeams) void submit("delete", savedTeams.find((x) => x.id === t.id) ?? t, canApply);
                      else update((c) => ({ teams: c.teams.filter((x) => x.id !== t.id) }));
                    }}><Trash2 className="size-3.5" /> {sharedTeams && !canApply ? "Propose deletion" : "Delete team"}</Button>
                  )}
                </div>}
              </fieldset>
            )}
            {open && t.id !== "demo-open-source" && (
              <div className="border-t border-line p-3 text-xs">
                <label className={label}>Slack identities</label>
                <MemberIdentities members={t.members.slice(0, 60)} workspace={t.slackWorkspace} teamId={t.id} />
              </div>
            )}
            {open && usingDemoTeams && (
              <div className="border-t border-line px-3 py-2">
                <Button tone="cyan" onClick={() => previewDigest(t)}><Eye className="size-3.5" /> Preview digest</Button>
              </div>
            )}
          </div>
        );
      })}

      {sharedTeams && !!registry?.audit?.length && <TeamHistory entries={registry.audit} />}

      <Dialog.Root open={!!digest} onOpenChange={(o) => !o && setDigest(null)}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-scrim" />
          <Dialog.Content aria-describedby={undefined} className="panel fixed top-[6vh] left-1/2 z-50 max-h-[88vh] w-[min(640px,94vw)] -translate-x-1/2 overflow-y-auto p-0 elev-1">
            {digest && (
              <>
                <div className="flex items-center gap-2 border-b border-line px-4 py-3">
                  <Dialog.Title className="text-sm font-semibold">{digest.team.name} · daily digest preview</Dialog.Title>
                  <Dialog.Close className="ml-auto text-mute hover:text-ink" aria-label="Close"><X className="size-4" /></Dialog.Close>
                </div>
                <div className="p-4"><BlockPreview blocks={digest.msg.blocks as never[]} names={digest.names} /></div>
                <div className="flex items-center gap-2 border-t border-line px-4 py-3">
                  <span className="text-[11px] text-mute">
                    {config.demoMode ? "Demo mode: nothing will be sent" : `To ${digest.team.slackBotToken && digest.team.slackChannel ? `${digest.team.slackChannel} (team Slack app)` : digest.team.slackChannel || (digest.team.slackWebhookUrl ? "the team webhook" : "the default Slack destination, if any")}`}
                  </span>
                  <Button className="ml-auto" onClick={() => {
                    const blob = new Blob([JSON.stringify(digest.msg, null, 2)], { type: "application/json" });
                    const a = document.createElement("a");
                    a.href = URL.createObjectURL(blob);
                    a.download = `${digest.team.name}-digest.json`;
                    a.click();
                  }}><Download className="size-3.5" /> Block Kit JSON</Button>
                  <Button tone="cyan" disabled={sending} onClick={() => void sendDigest(digest.team)}>
                    <Send className="size-3.5" /> {sending ? "Posting…" : config.demoMode ? "Preview only" : "Post now"}
                  </Button>
                </div>
              </>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}

/**
 * A team's repos: remove, or add one from the instance's repo list. A repo another
 * team owns moves here after a confirm (shared teams: when this edit is saved).
 */
function TeamReposEditor({ team, teams, shared, onAdd, onRemove }: { team: Team; teams: Team[]; shared: boolean; onAdd: (repo: string) => void; onRemove: (repo: string) => void }) {
  const all = useScopedRepos();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const others = teams.filter((x) => x.id !== team.id);
  const known = new Map(all.map((r) => [repoKey(r), r]));
  const listId = `team-repos-${team.id}`;
  const add = () => {
    const k = repoKey(draft);
    if (!k) return;
    if (!known.has(k)) {
      setError(`${draft.trim()} isn't in the repo list. Add it in Settings → Repositories first.`);
      return;
    }
    if (team.repos.includes(k)) {
      setDraft("");
      return;
    }
    const owner = ownerOf(others, k);
    if (owner && !window.confirm(`${k} is owned by ${owner.name}. Move it to ${team.name}?`)) return;
    onAdd(k);
    setDraft("");
    setError(null);
  };
  return (
    <div className="space-y-2">
      {team.repos.length ? (
        <ul className="flex flex-wrap gap-1.5">
          {team.repos.map((r) => {
            const alsoOwner = shared ? ownerOf(others, r) : undefined;
            return (
              <li key={r} className="flex items-center gap-1 rounded-md border border-line bg-panel-2/60 py-0.5 pr-1 pl-2 font-mono text-[11px]">
                {r}
                {alsoOwner && <span className="font-sans text-clu">· moves from {alsoOwner.name} on save</span>}
                <button type="button" onClick={() => onRemove(r)} className="rounded p-0.5 text-mute hover:text-fail" aria-label={`Remove ${r} from ${team.name}`}><X className="size-3" /></button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-[11px] text-mute">No repos yet: Slack posts and digests follow the members instead.</p>
      )}
      <div className="flex gap-2">
        <input value={draft} list={listId} onChange={(e) => { setDraft(e.target.value); setError(null); }} placeholder="owner/repo"
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }}
          aria-label={`Add a repo to ${team.name}`} className={cx(input, "flex-1 font-mono")} />
        <datalist id={listId}>
          {all.filter((r) => !team.repos.includes(repoKey(r))).map((r) => {
            const owner = ownerOf(others, r);
            return <option key={r} value={r}>{owner ? `owned by ${owner.name}` : "no team yet"}</option>;
          })}
        </datalist>
        <Button type="button" disabled={!draft.trim()} onClick={add}><Plus className="size-3.5" /> Add repo</Button>
      </div>
      {error && <p className="text-[11px] text-fail">{error}</p>}
      <p className="text-[11px] text-sub/70">PRs in these repos go to {team.name}&apos;s Slack, count in its digest and show in its team views. A repo belongs to one team.</p>
    </div>
  );
}

function GithubTeamImport({ team, onMembers, onChange }: { team: Team; onMembers: (m: string[]) => void; onChange: (v: string) => void }) {
  const imp = useTeamMembersImport();
  const toast = useToast();
  const { config } = useWorkspaceConfig();
  const [draft, setDraft] = useState(team.githubTeam);
  const valid = /^[\w.-]+\/[\w.-]+$/.test(draft);
  return (
    <div className="flex gap-2">
      <input value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={() => valid && onChange(draft)} placeholder="org/team-slug" className={cx(input, "flex-1 font-mono")} />
      <Button type="button" disabled={!valid || imp.isPending || config.demoMode} onClick={() => {
        onChange(draft);
        imp.mutate(draft, {
          onSuccess: ({ members }) => {
            onMembers(members);
            toast({ tone: "ok", title: `Imported ${members.length} members`, body: draft });
          },
          onError: (e) => toast({ tone: "warn", title: "Import failed", body: e.message }),
        });
      }}>{imp.isPending ? "…" : "Import"}</Button>
    </div>
  );
}

function StoreBanner({ registry }: { registry: TeamRegistryPayload | null }) {
  if (!registry) return null;
  if (registry.error) {
    return <div className="rounded-shape border border-fail/40 bg-fail/5 px-3 py-2 text-xs text-fail">Team store unavailable ({registry.location}): {registry.error}</div>;
  }
  if (registry.backend === "none") {
    return (
      <div className="rounded-shape border border-line bg-panel-2/50 px-3 py-2 text-[11px] text-sub/80">
        Teams are saved in this browser only (<code className="font-mono">JETWALL_TEAM_STORE=none</code>). Remove that setting to share teams with everyone on this instance.
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-shape border border-line bg-panel-2/50 px-3 py-2 text-[11px] text-sub/80">
      <span>
        Shared with everyone on this instance · stored in{" "}
        <span className="font-mono text-ink">{registry.location}</span>
      </span>
      <span className="ml-auto text-mute">
        {registry.canApprove ? "You can save directly and approve proposals." : "Your changes are proposed for an approver to accept."}
      </span>
    </div>
  );
}

function Proposals({ registry, teams, onDone }: { registry: TeamRegistryPayload; teams: Team[]; onDone: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [now, setNow] = useState(0);
  useEffect(() => setNow(Date.now()), []); // eslint-disable-line react-hooks/set-state-in-effect
  const decide = async (id: string, decision: "approve" | "reject") => {
    setBusy(id);
    try {
      const res = await fetch(withBase(`/api/teams/proposals/${encodeURIComponent(id)}`), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision }),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error ?? `Failed (${res.status})`);
      toast({ tone: "ok", title: decision === "approve" ? "Proposal approved" : "Proposal rejected" });
      onDone();
    } catch (e) {
      toast({ tone: "warn", title: "Couldn't update the proposal", body: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="rounded-shape border border-clu/40">
      <div className="flex items-center gap-2 border-b border-line px-3 py-2 text-xs font-semibold text-ink">
        <GitPullRequest className="size-3.5 text-clu" /> Pending team proposals
        <span className="font-mono text-mute">{registry.proposals.length}</span>
      </div>
      <ul className="divide-y divide-line">
        {registry.proposals.map((p) => (
          <li key={p.id} className="flex flex-wrap items-start gap-3 px-3 py-2.5 text-xs">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <Pill tone={p.kind === "delete" ? "red" : p.kind === "create" ? "emerald" : "cyan"}>{p.kind}</Pill>
                <span className="font-semibold text-ink">{p.team.name}</span>
                <span className="text-mute">by @{p.proposedBy}{now ? ` · ${ageShort(p.proposedAt)} ago` : ""}</span>
              </div>
              <ul className="mt-1 list-inside list-disc text-sub/80">
                {describeChange(teams.find((t) => t.id === p.teamId), p.team, p.kind).map((line) => <li key={line}>{line}</li>)}
              </ul>
              {p.note && <p className="mt-1 text-sub/70 italic">“{p.note}”</p>}
            </div>
            <div className="flex shrink-0 gap-2">
              {registry.canApprove && (
                <>
                  <Button size="xs" tone="emerald" type="button" disabled={busy === p.id} onClick={() => void decide(p.id, "approve")}>
                    <Check className="size-3" /> Approve
                  </Button>
                  <Button size="xs" tone="danger" type="button" disabled={busy === p.id} onClick={() => void decide(p.id, "reject")}>
                    <X className="size-3" /> Reject
                  </Button>
                </>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Shown when a save was refused because the team changed after this page loaded it. */
function ConflictBanner(props: {
  message: string;
  showDiff: boolean;
  theirs: string[];
  mine: string[];
  onReload: () => void;
  onToggleDiff: () => void;
  onKeepMine?: () => void;
}) {
  return (
    <div role="alert" className="space-y-2 rounded-shape border border-clu/50 bg-clu/5 p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2 text-clu">
        <AlertTriangle className="size-3.5" />
        <b>{props.message}.</b>
        <span className="text-sub">Nothing was saved.</span>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="xs" tone="cyan" type="button" onClick={props.onReload}><RefreshCw className="size-3" /> Reload (drop my edits)</Button>
        <Button size="xs" type="button" onClick={props.onToggleDiff}><Eye className="size-3" /> {props.showDiff ? "Hide changes" : "Review changes"}</Button>
        {props.onKeepMine && <Button size="xs" type="button" onClick={props.onKeepMine}>Keep my edits on top</Button>}
      </div>
      {props.showDiff && (
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <div className={label}>Changed since you opened it</div>
            <ul className="list-inside list-disc text-sub/80">{props.theirs.length ? props.theirs.map((l) => <li key={l}>{l}</li>) : <li>Team was deleted or can&apos;t be compared</li>}</ul>
          </div>
          <div>
            <div className={label}>Your edits</div>
            <ul className="list-inside list-disc text-sub/80">{props.mine.length ? props.mine.map((l) => <li key={l}>{l}</li>) : <li>None</li>}</ul>
          </div>
        </div>
      )}
    </div>
  );
}

/** Settings → Teams → History: the registry's recent changes (field names only, never secret values). */
function TeamHistory({ entries }: { entries: AuditEntry[] }) {
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(0);
  useEffect(() => setNow(Date.now()), []); // eslint-disable-line react-hooks/set-state-in-effect
  return (
    <div className="rounded-shape border border-line">
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-xs font-semibold text-ink">
        {open ? <ChevronDown className="size-4 text-mute" /> : <ChevronRight className="size-4 text-mute" />}
        <History className="size-3.5 text-mute" /> History
        <span className="font-mono font-normal text-mute">{entries.length}</span>
      </button>
      {open && (
        <ul className="max-h-80 divide-y divide-line overflow-y-auto border-t border-line">
          {entries.map((e, i) => (
            <li key={`${e.at}-${i}`} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-2 text-xs">
              <Pill tone={e.action === "delete" ? "red" : e.action === "create" ? "emerald" : "cyan"}>{e.action}</Pill>
              <span className="font-semibold text-ink">{e.team}</span>
              <span className="text-sub/80">{e.fields.join(", ")}</span>
              <span className="ml-auto text-mute" title={e.at}>
                @{e.by}{e.proposedBy && e.proposedBy !== e.by ? ` (proposed by @${e.proposedBy})` : ""}{now ? ` · ${ageShort(e.at)} ago` : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
