"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { ChevronDown, ChevronRight, Copy, Download, Eye, Plus, Send, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useHistory, usePulls, useTeamMembersImport } from "@/hooks/useGitHubData";
import { useWorkspaceConfig } from "@/hooks/useWorkspaceConfig";
import { COLUMN_META } from "@/lib/board";
import { BOARD_COLUMNS, newTeam, type Team, type TeamNotify } from "@/lib/config";
import { buildDigestMessage, buildTeamDigest } from "@/lib/digest";
import { cx } from "@/lib/format";
import { fmtSprintRange, sprintAt } from "@/lib/sprint";
import type { SlackMessage } from "@/lib/slack/blocks";
import { BlockPreview } from "../NudgeCenter";
import { Button, Pill } from "../ui/primitives";
import { useToast } from "../ui/Toast";
import { ListEditor } from "../ui/ListEditor";

const input = "h-8 rounded-md border border-line bg-canvas/60 px-2.5 text-xs text-ink placeholder:text-mute focus:border-wall/60 focus:outline-none";
const label = "mb-1.5 block text-[11px] font-semibold tracking-wider text-mute uppercase";

const NOTIFY_LABEL: Record<keyof TeamNotify, string> = {
  digest: "Daily digest to the team channel",
  stale: "Stale PR alerts",
  unaddressed: "Unaddressed comment alerts",
  followUp: "Reviewer follow-ups",
  queueBlocker: "Merge queue blocker / eviction alerts",
  mirrorBlockersToChannel: "Mirror queue blockers to the team channel",
};

export function TeamsSettings() {
  const { config, update, teams } = useWorkspaceConfig();
  const [openId, setOpenId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [digest, setDigest] = useState<{ team: Team; msg: SlackMessage } | null>(null);
  const [sending, setSending] = useState(false);
  const pulls = usePulls();
  const history = useHistory(30);
  const toast = useToast();
  const usingDemoTeams = config.demoMode && !config.teams.length;
  // Clock read after mount (prerender-safe, render stays pure).
  const [now, setNow] = useState(0);
  useEffect(() => setNow(Date.now()), []); // eslint-disable-line react-hooks/set-state-in-effect

  const setTeam = (id: string, patch: Partial<Team> | ((t: Team) => Partial<Team>)) =>
    update((c) => ({ teams: c.teams.map((t) => (t.id === id ? { ...t, ...(typeof patch === "function" ? patch(t) : patch) } : t)) }));

  const mention = useMemo(() => {
    return (login: string) => {
      const m = Object.entries(config.slackMembers).find(([k]) => k.toLowerCase() === login.toLowerCase())?.[1];
      return m?.slackId ? `<@${m.slackId}>` : `@${login}`;
    };
  }, [config.slackMembers]);

  const previewDigest = (team: Team) => {
    if (!pulls.data || !history.data) {
      toast({ tone: "info", title: "Still loading PR data…" });
      return;
    }
    const d = buildTeamDigest(team, pulls.data.pulls, history.data.merged, config.sla);
    setDigest({ team, msg: buildDigestMessage(d, mention, window.location.origin) });
  };

  const sendDigest = async (team: Team) => {
    if (config.demoMode) {
      toast({ tone: "info", title: "Demo mode: preview only", body: "Turn off Demo Mode and configure Slack to post digests." });
      return;
    }
    setSending(true);
    try {
      const res = await fetch("/api/slack/digest", {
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
      {usingDemoTeams && (
        <div className="flex items-center gap-3 rounded-md border border-clu/40 bg-clu/5 px-3 py-2 text-xs text-clu">
          Showing the demo teams. Copy them to start customizing.
          <Button tone="amber" size="xs" className="ml-auto" onClick={() => update({ teams })}><Copy className="size-3" /> Copy demo teams</Button>
        </div>
      )}
      {!usingDemoTeams && (
        <div className="flex gap-2">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="New team name, e.g. Platform" className={cx(input, "flex-1")}
            onKeyDown={(e) => {
              if (e.key === "Enter" && name.trim()) {
                const t = newTeam(name.trim());
                update((c) => ({ teams: [...c.teams, t] }));
                setOpenId(t.id);
                setName("");
              }
            }} />
          <Button tone="cyan" disabled={!name.trim()} onClick={() => {
            const t = newTeam(name.trim());
            update((c) => ({ teams: [...c.teams, t] }));
            setOpenId(t.id);
            setName("");
          }}><Plus className="size-3.5" /> New team</Button>
        </div>
      )}

      {teams.map((t) => {
        const open = openId === t.id;
        const sp = sprintAt(t.sprint, now || Date.parse(`${t.sprint.anchor}T00:00:00Z`));
        return (
          <div key={t.id} className={cx("rounded-md border", open ? "border-wall/40" : "border-line")}>
            <button onClick={() => setOpenId(open ? null : t.id)} className="flex w-full items-center gap-2 px-3 py-2.5 text-left">
              {open ? <ChevronDown className="size-4 text-mute" /> : <ChevronRight className="size-4 text-mute" />}
              <span className="text-[13px] font-semibold">{t.name}</span>
              <span className="font-mono text-[11px] text-mute">{t.members.length} members</span>
              {t.slackChannel && <Pill tone="cyan">{t.slackChannel}</Pill>}
              <span className="ml-auto font-mono text-[11px] text-sub/60">{sp.name} · {fmtSprintRange(sp)}</span>
            </button>
            {open && (
              <fieldset disabled={usingDemoTeams} className="space-y-4 border-t border-line p-3 text-xs disabled:opacity-80">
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
                  <ListEditor items={t.members} onChange={(members) => setTeam(t.id, { members })} placeholder="octocat hubot" validate={(v) => /^[A-Za-z0-9-]+$/.test(v)} />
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
                    <input value={t.slackChannel} onChange={(e) => setTeam(t.id, { slackChannel: e.target.value })} placeholder="#team-platform or C0123ABC" className={cx(input, "w-full font-mono")} />
                  </div>
                  <div>
                    <label className={label}>…or team incoming webhook</label>
                    <input type="password" autoComplete="off" value={t.slackWebhookUrl} onChange={(e) => setTeam(t.id, { slackWebhookUrl: e.target.value })} placeholder="https://hooks.slack.com/services/…" className={cx(input, "w-full font-mono")} />
                  </div>
                </div>

                <div>
                  <label className={label}>Notifications</label>
                  <div className="grid gap-1.5 sm:grid-cols-2">
                    {(Object.keys(NOTIFY_LABEL) as (keyof TeamNotify)[]).map((k) => (
                      <label key={k} className="flex cursor-pointer items-center gap-2 text-sub/80">
                        <input type="checkbox" checked={t.notify[k]} onChange={(e) => setTeam(t.id, (x) => ({ notify: { ...x.notify, [k]: e.target.checked } }))} className="accent-[#00F0FF]" />
                        {NOTIFY_LABEL[k]}
                      </label>
                    ))}
                  </div>
                </div>

                <div className="flex flex-wrap gap-2 border-t border-line pt-3">
                  <Button tone="cyan" onClick={() => previewDigest(t)} type="button"><Eye className="size-3.5" /> Preview digest</Button>
                  {!usingDemoTeams && (
                    <Button tone="danger" className="ml-auto" type="button" onClick={() => {
                      if (window.confirm(`Delete team ${t.name}?`)) update((c) => ({ teams: c.teams.filter((x) => x.id !== t.id) }));
                    }}><Trash2 className="size-3.5" /> Delete team</Button>
                  )}
                </div>
              </fieldset>
            )}
            {open && usingDemoTeams && (
              <div className="border-t border-line px-3 py-2">
                <Button tone="cyan" onClick={() => previewDigest(t)}><Eye className="size-3.5" /> Preview digest</Button>
              </div>
            )}
          </div>
        );
      })}

      <Dialog.Root open={!!digest} onOpenChange={(o) => !o && setDigest(null)}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60" />
          <Dialog.Content aria-describedby={undefined} className="panel fixed top-[6vh] left-1/2 z-50 max-h-[88vh] w-[min(640px,94vw)] -translate-x-1/2 overflow-y-auto p-0 shadow-glow-wall">
            {digest && (
              <>
                <div className="flex items-center gap-2 border-b border-line px-4 py-3">
                  <Dialog.Title className="text-sm font-semibold">{digest.team.name} · daily digest preview</Dialog.Title>
                  <Dialog.Close className="ml-auto text-mute hover:text-ink" aria-label="Close"><X className="size-4" /></Dialog.Close>
                </div>
                <div className="p-4"><BlockPreview blocks={digest.msg.blocks as never[]} /></div>
                <div className="flex items-center gap-2 border-t border-line px-4 py-3">
                  <span className="text-[11px] text-mute">
                    {config.demoMode ? "Demo mode: nothing will be sent" : `To ${digest.team.slackWebhookUrl ? "the team webhook" : digest.team.slackChannel || "the default Slack destination"}`}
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
