"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { BellRing, Copy, Send, Users, X } from "lucide-react";
import { createContext, Fragment, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { useHotkeys } from "@/hooks/useHotkeys";
import { useWorkspaceConfig } from "@/hooks/useWorkspaceConfig";
import { useIdentityLookup, useSlackIdentities } from "@/hooks/useSlackIdentities";
import { IdentityRow } from "./slack/IdentityEditor";
import { cx, hoursLabel } from "@/lib/format";
import { NUDGE_LABEL, nudgeKey, teamWants, type Nudge } from "@/lib/nudges";
import type { SlackSettings, Team } from "@/lib/config";
import { explainRoute, pickTeam } from "@/lib/teamRepos";
import { uniqueLogins } from "@/lib/slackIdentity";
import { teamWorkspaceId } from "@/lib/slackIdentityApi";
import { buildNudgeMessage } from "@/lib/slack/blocks";
import { Avatar, Button, Kbd, Pill } from "./ui/primitives";
import { useToast } from "./ui/Toast";
import { withBase } from "@/lib/basePath";
import { DEMO_ONLY } from "@/lib/demoOnly";
import { useQueries } from "@tanstack/react-query";

/** How many people each requested GitHub team expands to (null while loading, in demo, or unknown). */
function useTeamSizes(teams: readonly string[], enabled: boolean): Record<string, number | null> {
  const results = useQueries({
    queries: teams.map((t) => ({
      queryKey: ["team-members", t.toLowerCase()],
      enabled,
      staleTime: 60 * 60_000,
      retry: false,
      queryFn: async (): Promise<number> => {
        const res = await fetch(withBase("/api/github/team-members"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ githubTeam: t }),
        });
        if (!res.ok) throw new Error(`team-members ${res.status}`);
        const json = (await res.json()) as { members?: string[] };
        return json.members?.length ?? 0;
      },
    })),
  });
  return Object.fromEntries(teams.map((t, i) => [t, results[i]?.data ?? null]));
}

/**
 * Where the server will send a nudge, as far as the browser can tell, in the server's
 * order (see teamDestination): the PR's team's own Slack app + channel, the shared app +
 * channel, its webhook (the browser only sees that a token or webhook is set, never the
 * value); else the user's Slack settings.
 */
export function destinationLabel(nudge: Nudge, team: Team | null, slack: SlackSettings, demo: boolean, serverWs: { id: string } | null = null): string {
  const label = routeLabel(nudge, team, slack, serverWs);
  return demo ? `${label} · Demo mode: nothing will be sent` : label;
}

function routeLabel(nudge: Nudge, team: Team | null, slack: SlackSettings, serverWs: { id: string } | null): string {
  if (team && !teamWants(team, nudge.kind)) return `${team.name} has this nudge turned off`;
  const dms = team?.notify.dmRecipients ? " + DMs" : "";
  if (team?.slackBotToken && team.slackChannel) return `Slack app: one post in ${team.slackChannel} tagging recipients${dms}`;
  const sameWs = !team?.slackWorkspace || team.slackWorkspace.id === serverWs?.id;
  const serverBot = slack.mode === "bot" || (slack.mode === "server" && !!serverWs);
  if (team?.slackChannel && serverBot && sameWs) return `${slack.mode === "bot" ? "Your Slack bot" : "Jetwall's shared Slack app"}: one post in ${team.slackChannel} tagging recipients${dms}`;
  if (team?.slackWebhookUrl) return `Posts to ${team.name}'s Slack channel (webhook)`;
  if (team) return team.notify.dmRecipients && serverBot ? "Slack DMs to each recipient" : `${team.name} has no Slack destination: nothing is posted`;
  if (slack.mode === "server") return "Using the server's Slack credentials";
  return slack.mode === "bot" ? "Slack bot DM" : "Slack incoming webhook";
}

const NudgeCtx = createContext<(n: Nudge | null) => void>(() => {});
export const useOpenNudge = () => useContext(NudgeCtx);

export const PENDING_DIRECTORY = "Some people couldn't be tagged yet; Slack directory is still loading.";

/** Minimal Slack mrkdwn renderer for previews: links, bold, italics, mentions. */
function Mrkdwn({ text, names }: { text: string; names?: Record<string, string> }) {
  // Emoji shortcodes first, so ":hourglass_flowing_sand:" isn't read as italics.
  const parts = text.replace(/:[a-z0-9_+-]+:/g, "◆").split(/(<[^>]+>|\*[^*\n]+\*|_[^_\n]+_|\n)/g);
  const unesc = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  return (
    <>
      {parts.map((p, i) => {
        if (!p) return null;
        if (p === "\n") return <br key={i} />;
        if (p.startsWith("<@")) return <span key={i} className="rounded bg-wall/15 px-1 text-wall">@{names?.[p.slice(2, -1)] ?? p.slice(2, -1)}</span>;
        if (p.startsWith("<") && p.endsWith(">")) {
          const [url, label] = p.slice(1, -1).split("|");
          return (
            <a key={i} href={url} target="_blank" rel="noreferrer" className="text-[#5ab4ff] hover:underline">
              {unesc(label ?? url)}
            </a>
          );
        }
        if (/^\*.+\*$/.test(p)) return <strong key={i}><Mrkdwn text={p.slice(1, -1)} names={names} /></strong>;
        if (/^_.+_$/.test(p)) return <em key={i} className="text-sub/80">{unesc(p.slice(1, -1))}</em>;
        return <Fragment key={i}>{unesc(p)}</Fragment>;
      })}
    </>
  );
}

/* eslint-disable @typescript-eslint/no-explicit-any */
/** `names`: Slack ID → how Slack would show that person (handle or login). */
export function BlockPreview({ blocks, names }: { blocks: any[]; names?: Record<string, string> }) {
  return (
    <div className="space-y-2 rounded-md border border-line bg-[#1a1d21] p-3 text-[13px] leading-relaxed text-[#d1d2d3]">
      <div className="flex items-center gap-2">
        <span className="flex size-7 items-center justify-center rounded bg-wall/15 font-mono text-[11px] font-bold text-wall">jw</span>
        <span className="font-bold text-white">jetwall</span>
        <span className="rounded bg-[#35373b] px-1 text-[10px] text-[#ababad]">APP</span>
      </div>
      {blocks.map((b, i) => {
        if (b.type === "context") return <div key={i} className="text-[11px] text-[#ababad]"><Mrkdwn text={b.elements[0].text} names={names} /></div>;
        if (b.type === "section") return <div key={i}><Mrkdwn text={b.text.text} names={names} /></div>;
        if (b.type === "header") return <div key={i} className="text-[15px] font-bold text-white">{b.text.text}</div>;
        if (b.type === "divider") return <hr key={i} className="border-[#35373b]" />;
        if (b.type === "actions")
          return (
            <div key={i} className="flex flex-wrap gap-2 pt-1">
              {b.elements.map((e: any, j: number) => (
                <a key={j} href={e.url} target="_blank" rel="noreferrer"
                  className={cx("rounded border px-3 py-1 text-xs font-semibold", e.style === "primary" ? "border-[#007a5a] bg-[#007a5a] text-white" : "border-[#565856] text-[#d1d2d3]")}>
                  {e.text.text}
                </a>
              ))}
            </div>
          );
        return null;
      })}
    </div>
  );
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export function NudgeCenter({ children }: { children: ReactNode }) {
  const [nudge, setNudge] = useState<Nudge | null>(null);
  const [sending, setSending] = useState(false);
  const [openedAt, setOpenedAt] = useState(0);
  const { config, teams, nudgeLog, recordNudge } = useWorkspaceConfig();
  const toast = useToast();

  const identities = useSlackIdentities();
  const primaryTeams = identities.data?.primaryTeams;
  const choice = useMemo(() => (nudge ? pickTeam(nudge, teams, primaryTeams) : null), [nudge, teams, primaryTeams]);
  // People's Slack IDs in the workspace this nudge posts into (the team's own app's, or the server's).
  const workspaceId = teamWorkspaceId(choice?.team, identities.data);
  const baseLookup = useIdentityLookup();
  const lookup = useCallback((login: string) => baseLookup(login, workspaceId), [baseLookup, workspaceId]);
  const [adding, setAdding] = useState<string | null>(null);
  const mentions = useCallback(
    (n: Nudge) => [
      ...uniqueLogins(n.recipients).map((l) => {
        const who = lookup(l);
        return who.slackId ? `<@${who.slackId}>` : `@${who.handle || l}`;
      }),
    ],
    [lookup],
  );

  const names = useMemo(() => {
    const out: Record<string, string> = {};
    for (const l of nudge?.recipients ?? []) {
      const id = lookup(l);
      if (id.slackId) out[id.slackId] = id.handle || l;
    }
    return out;
  }, [nudge, lookup]);

  const teamSizes = useTeamSizes(nudge?.teams ?? [], !!nudge && !DEMO_ONLY && !config.demoMode);

  const preview = useMemo(
    () => (nudge ? buildNudgeMessage(nudge, mentions(nudge), { appUrl: typeof window !== "undefined" ? window.location.origin + withBase("") : undefined }) : null),
    [nudge, mentions],
  );

  const key = nudge ? nudgeKey(nudge) : "";
  const lastSent = nudge ? nudgeLog[key] : undefined;
  const coolingHours = lastSent ? (openedAt - lastSent) / 3_600_000 : null;
  const inCooldown = coolingHours !== null && coolingHours < config.sla.nudgeCooldownHours;

  const send = useCallback(async () => {
    if (!nudge || sending) return;
    setSending(true);
    try {
      if (DEMO_ONLY) {
        toast({ tone: "info", title: "Demo: preview only", body: "This hosted demo never sends anything to Slack." });
        recordNudge(key);
        setNudge(null);
        return;
      }
      const res = await fetch(withBase("/api/slack/nudge"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          nudge,
          slackMembers: config.slackMembers,
          slack: config.slack,
          dryRun: config.demoMode,
        }),
      });
      const json = await res.json();
      if (!res.ok && res.status !== 207) throw new Error(json.error ?? `Failed (${res.status})`);
      if (config.demoMode) {
        toast({ tone: "info", title: "Demo mode: preview only", body: "Turn off Demo Mode and configure Slack in Settings to send for real." });
      } else if (json.skipped) {
        toast({ tone: "info", title: "Not sent", body: json.reason ?? "The author's team has this nudge turned off." });
        setNudge(null);
        return;
      } else {
        const failed = (json.deliveries ?? []).filter((d: { ok: boolean }) => !d.ok);
        if (failed.length) {
          toast({ tone: "warn", title: "Some nudges didn't land", body: failed.map((d: { recipient: string; error?: string }) => `${d.recipient}: ${d.error}`).join("\n") });
        } else {
          const where = json.route?.kind === "team-webhook" ? ` in ${json.route.team}'s channel` : "";
          // People, never team handles: the server expanded requested teams into `nudge.recipients`.
          const people: string[] = json.nudge?.recipients ?? nudge.recipients;
          const title = people.length ? `Nudged ${people.join(", ")}${where}` : `Posted${where}: no team members could be resolved`;
          const body = [json.nudge?.teamNote ?? NUDGE_LABEL[nudge.kind], json.pendingDirectory ? PENDING_DIRECTORY : null].filter(Boolean).join("\n");
          toast({ tone: json.pendingDirectory ? "info" : "ok", title, body });
        }
      }
      recordNudge(key);
      setNudge(null);
    } catch (err) {
      toast({ tone: "warn", title: "Nudge failed", body: err instanceof Error ? err.message : String(err) });
    } finally {
      setSending(false);
    }
  }, [nudge, sending, config, toast, recordNudge, key]);
  const canAdd = !!identities.data && identities.data.backend !== "none";
  const destination = nudge && choice ? destinationLabel(nudge, choice.team, config.slack, config.demoMode, identities.data?.serverWorkspace ?? null) : "";
  const why = nudge && choice ? explainRoute(choice, nudge) : "";

  useHotkeys({ "mod+enter": () => void send() }, !!nudge);

  const openNudge = useCallback((n: Nudge | null) => {
    setOpenedAt(Date.now());
    setAdding(null);
    setNudge(n);
  }, []);

  return (
    <NudgeCtx.Provider value={openNudge}>
      {children}
      <Dialog.Root open={!!nudge} onOpenChange={(o) => !o && setNudge(null)}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-scrim" />
          <Dialog.Content className="panel fixed top-[12vh] left-1/2 z-50 w-[min(600px,94vw)] -translate-x-1/2 p-0 elev-1 focus:outline-none">
            {nudge && preview && (
              <>
                <div className="flex items-center gap-2 border-b border-line px-4 py-3">
                  <BellRing className="size-4 text-clu" />
                  <Dialog.Title className="text-sm font-semibold">{NUDGE_LABEL[nudge.kind]}</Dialog.Title>
                  <span className="font-mono text-xs text-sub/70">
                    {nudge.repo}#{nudge.number}
                  </span>
                  <Dialog.Close className="ml-auto text-mute hover:text-ink" aria-label="Close">
                    <X className="size-4" />
                  </Dialog.Close>
                </div>
                <div className="space-y-3 p-4">
                  <Dialog.Description className="text-xs text-sub/80">{nudge.reason}</Dialog.Description>
                  {why && (
                    <p data-route={choice?.rule} className="flex items-center gap-1.5 text-[11px] text-sub/80">
                      <Users className="size-3.5 text-mute" /> {why}
                    </p>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[11px] uppercase tracking-wider text-mute">To</span>
                    {nudge.recipients.map((r) => {
                      const who = lookup(r);
                      return (
                        <span key={r} data-recipient={r} className={cx("inline-flex items-center gap-1.5 rounded-full border bg-panel py-0.5 pr-2 pl-0.5 text-xs", who.slackId ? "border-iso/40" : "border-clu/40")}>
                          <Avatar login={r} size={18} />
                          {who.slackId ? (
                            <span title={`Tagged in Slack as ${who.slackId}`}>
                              {who.handle ? `@${who.handle}` : r} <span className="text-iso">✓</span>
                            </span>
                          ) : (
                            <>
                              <span data-plain-mention title="Gets a plain @mention unless Jetwall finds them in the Slack directory">
                                {r} <span className="text-clu">— plain @mention (no saved Slack ID; checks the Slack directory)</span>
                              </span>
                              {canAdd && (
                                <button type="button" className="text-[11px] text-wall hover:underline" onClick={() => setAdding(adding === r ? null : r)}>
                                  Add
                                </button>
                              )}
                            </>
                          )}
                        </span>
                      );
                    })}
                    {nudge.teams.map((t) => {
                      const n = teamSizes[t];
                      return (
                        <Pill key={t} tone="cyan">
                          {t} ({n == null ? "expands to its members" : `expands to ${n} ${n === 1 ? "person" : "people"}`})
                        </Pill>
                      );
                    })}
                  </div>
                  {(() => {
                    // Workflow posts tag people through their Slack IDs, five per post at most.
                    const missing = nudge.recipients.filter((r) => !lookup(r).slackId);
                    const mapped = nudge.recipients.length - missing.length;
                    if (!missing.length && mapped <= 5) return null;
                    return (
                      <div role="status" data-tag-warning className="space-y-0.5 rounded-md border border-clu/40 bg-clu/5 px-3 py-1.5 text-[11px] text-clu">
                        {missing.map((r) => <div key={r}>{r} has no saved Slack ID: tagged if found in the Slack directory, otherwise a plain @mention.</div>)}
                        {mapped > 5 && <div>Slack workflows tag up to 5 people per post; the other {mapped - 5} are listed as &quot;also: @…&quot;.</div>}
                      </div>
                    );
                  })()}
                  {adding && (
                    <div className="rounded-md border border-line bg-panel-2/40 px-3 py-1">
                      <IdentityRow login={adding} workspaceId={workspaceId} autoFocus onSaved={() => setAdding(null)} />
                    </div>
                  )}
                  <BlockPreview blocks={preview.blocks as never[]} names={names} />
                  {inCooldown && (
                    <div className="rounded border border-clu/40 bg-clu/5 px-3 py-2 text-xs text-clu">
                      Already nudged {hoursLabel(coolingHours)} ago (cooldown {config.sla.nudgeCooldownHours}h). Sending again is allowed, but be kind.
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-2 border-t border-line px-4 py-3">
                  <span className="text-[11px] text-mute">
                    {destination}
                  </span>
                  <Button
                    className="ml-auto"
                    onClick={() => {
                      void navigator.clipboard.writeText(preview.text);
                      toast({ tone: "info", title: "Copied message text" });
                    }}
                  >
                    <Copy className="size-3.5" /> Copy
                  </Button>
                  <Button tone={inCooldown ? "amber" : "cyan"} onClick={() => void send()} disabled={sending} autoFocus>
                    <Send className="size-3.5" /> {sending ? "Sending…" : config.demoMode ? "Preview send" : inCooldown ? "Send anyway" : "Send to Slack"}
                    <Kbd>⌘↵</Kbd>
                  </Button>
                </div>
              </>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </NudgeCtx.Provider>
  );
}
