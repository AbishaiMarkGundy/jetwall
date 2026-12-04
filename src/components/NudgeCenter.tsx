"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { BellRing, Copy, Send, X } from "lucide-react";
import { createContext, Fragment, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { useHotkeys } from "@/hooks/useHotkeys";
import { useWorkspaceConfig } from "@/hooks/useWorkspaceConfig";
import { cx, hoursLabel } from "@/lib/format";
import { NUDGE_LABEL, nudgeKey, teamWants, type Nudge } from "@/lib/nudges";
import { teamOf, type SlackSettings, type Team } from "@/lib/config";
import { buildNudgeMessage } from "@/lib/slack/blocks";
import { Avatar, Button, Kbd, Pill } from "./ui/primitives";
import { useToast } from "./ui/Toast";
import { withBase } from "@/lib/basePath";
import { DEMO_ONLY } from "@/lib/demoOnly";

/**
 * Where the server will send a nudge, as far as the browser can tell: the author's
 * team's channel when the shared team has a webhook (the browser only sees that one
 * is set, never the URL), else the user's Slack settings.
 */
function destinationLabel(nudge: Nudge, teams: Team[], slack: SlackSettings, demo: boolean): string {
  if (demo) return "Demo mode: nothing will be sent";
  const team = teamOf(teams, nudge.author);
  if (team && !teamWants(team, nudge.kind)) return `${team.name} has this nudge turned off`;
  if (team?.slackWebhookUrl) return `Posts to ${team.name}'s Slack channel`;
  if (slack.mode === "server") return team?.slackChannel ? `Server Slack bot: DMs, else ${team.slackChannel}` : "Using the server's Slack credentials";
  return slack.mode === "bot" ? (team?.slackChannel ? `Slack bot DM, else ${team.slackChannel}` : "Slack bot DM") : "Slack incoming webhook";
}

const NudgeCtx = createContext<(n: Nudge | null) => void>(() => {});
export const useOpenNudge = () => useContext(NudgeCtx);

/** Minimal Slack mrkdwn renderer for previews: links, bold, italics, mentions. */
function Mrkdwn({ text }: { text: string }) {
  const parts = text.split(/(<[^>]+>|\*[^*\n]+\*|_[^_\n]+_|\n)/g);
  const unesc = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  return (
    <>
      {parts.map((p, i) => {
        if (!p) return null;
        if (p === "\n") return <br key={i} />;
        if (p.startsWith("<@")) return <span key={i} className="rounded bg-wall/15 px-1 text-wall">@{p.slice(2, -1)}</span>;
        if (p.startsWith("<") && p.endsWith(">")) {
          const [url, label] = p.slice(1, -1).split("|");
          return (
            <a key={i} href={url} target="_blank" rel="noreferrer" className="text-[#5ab4ff] hover:underline">
              {unesc(label ?? url)}
            </a>
          );
        }
        if (/^\*.+\*$/.test(p)) return <strong key={i}>{unesc(p.slice(1, -1))}</strong>;
        if (/^_.+_$/.test(p)) return <em key={i} className="text-sub/80">{unesc(p.slice(1, -1))}</em>;
        return <Fragment key={i}>{unesc(p.replace(/:[a-z_]+:/g, "◆"))}</Fragment>;
      })}
    </>
  );
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export function BlockPreview({ blocks }: { blocks: any[] }) {
  return (
    <div className="space-y-2 rounded-md border border-line bg-[#1a1d21] p-3 text-[13px] leading-relaxed text-[#d1d2d3]">
      <div className="flex items-center gap-2">
        <span className="flex size-7 items-center justify-center rounded bg-wall/15 font-mono text-[11px] font-bold text-wall">jw</span>
        <span className="font-bold text-white">jetwall</span>
        <span className="rounded bg-[#35373b] px-1 text-[10px] text-[#ababad]">APP</span>
      </div>
      {blocks.map((b, i) => {
        if (b.type === "context") return <div key={i} className="text-[11px] text-[#ababad]"><Mrkdwn text={b.elements[0].text} /></div>;
        if (b.type === "section") return <div key={i}><Mrkdwn text={b.text.text} /></div>;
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

  const mentions = useCallback(
    (n: Nudge) => {
      const lookup = (login: string) =>
        Object.entries(config.slackMembers).find(([k]) => k.toLowerCase() === login.toLowerCase())?.[1];
      return [...n.recipients.map((l) => (lookup(l)?.slackId ? `<@${lookup(l)!.slackId}>` : `@${l}`)), ...n.teams.map((t) => `@${t}`)];
    },
    [config.slackMembers],
  );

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
          toast({ tone: "ok", title: `Nudged ${nudge.recipients.concat(nudge.teams).join(", ")}${where}`, body: NUDGE_LABEL[nudge.kind] });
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
  const destination = nudge ? destinationLabel(nudge, teams, config.slack, config.demoMode) : "";

  useHotkeys({ "mod+enter": () => void send() }, !!nudge);

  const openNudge = useCallback((n: Nudge | null) => {
    setOpenedAt(Date.now());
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
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[11px] uppercase tracking-wider text-mute">To</span>
                    {nudge.recipients.map((r) => {
                      const mapped = Object.keys(config.slackMembers).some((k) => k.toLowerCase() === r.toLowerCase());
                      return (
                        <span key={r} className="inline-flex items-center gap-1.5 rounded-full border border-line bg-panel py-0.5 pr-2 pl-0.5 text-xs">
                          <Avatar login={r} size={18} />
                          {r}
                          {!mapped && <span className="text-[10px] text-clu" title="No Slack ID/email mapped: will @mention by GitHub login">unmapped</span>}
                        </span>
                      );
                    })}
                    {nudge.teams.map((t) => (
                      <Pill key={t} tone="cyan">@{t}</Pill>
                    ))}
                  </div>
                  <BlockPreview blocks={preview.blocks as never[]} />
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
