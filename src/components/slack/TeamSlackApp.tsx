"use client";

import { CheckCircle2, ClipboardCopy, Send, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { useSlackIdentities } from "@/hooks/useSlackIdentities";
import { withBase } from "@/lib/basePath";
import { BOT_TOKEN_RE, type Team } from "@/lib/config";
import { cx } from "@/lib/format";
import { SLACK_APP_SCOPES, slackAppManifest, slackAppName, slackBotName } from "@/lib/slackApp";
import { REDACTED_BOT_TOKEN } from "@/lib/teamRegistry";
import { Button, Pill } from "../ui/primitives";
import { useToast } from "../ui/Toast";

const input = "h-8 rounded-md border border-line bg-canvas/60 px-2.5 text-xs text-ink placeholder:text-mute focus:border-wall/60 focus:outline-none";

interface VerifyResult {
  ok: boolean;
  workspace?: { id: string; name: string };
  botUserId?: string;
  shared?: boolean;
  error?: string;
  hint?: string | null;
}

/**
 * Settings → Teams → Slack app: connect the team's own Slack app (its bot token is a
 * server-held secret, like the webhook). Copy the manifest, install, paste the token;
 * Verify / Send test message talk to Slack from the server. The token goes into the
 * team's draft and is saved (approvers) or proposed like any other change.
 */
export function TeamSlackApp({
  team,
  stored,
  removing,
  saved,
  shared,
  canChange,
  demo,
  onToken,
  onToggleRemove,
}: {
  team: Team;
  /** A token is stored on the server for this team. */
  stored: boolean;
  /** "Remove" was clicked: removal is part of the next save / proposal. */
  removing: boolean;
  /** The team exists on the server (Verify needs it). */
  saved: boolean;
  /** A shared team store is configured (team Slack apps need one). */
  shared: boolean;
  /** The signed-in user is on this team or an approver. */
  canChange: boolean;
  demo: boolean;
  onToken: (token: string) => void;
  onToggleRemove: () => void;
}) {
  const ids = useSlackIdentities();
  const toast = useToast();
  const [busy, setBusy] = useState<"verify" | "test" | null>(null);
  const [result, setResult] = useState<VerifyResult | null>(null);
  const typed = team.slackBotToken && team.slackBotToken !== REDACTED_BOT_TOKEN ? team.slackBotToken : "";
  const typedBad = !!typed && !BOT_TOKEN_RE.test(typed);
  const hasToken = stored || !!typed;
  const serverWs = ids.data?.serverWorkspace ?? null;
  const ws = result?.ok && !result.shared ? result.workspace : team.slackWorkspace;
  const botUser = result?.ok && !result.shared ? result.botUserId : team.slackWorkspace?.botUserId;
  const usingShared = !hasToken && !!serverWs && (!team.slackWorkspace || team.slackWorkspace.id === serverWs.id);

  if (!shared && !demo) {
    return (
      <p className="text-[11px] text-mute">
        A team&apos;s own Slack app needs the shared team store (its token is kept on the server). Slack is optional: without it, Jetwall works the same and simply doesn&apos;t post.
      </p>
    );
  }

  const copyManifest = async () => {
    try {
      await navigator.clipboard.writeText(slackAppManifest(team.name));
      toast({ tone: "ok", title: "Manifest copied", body: `Paste it at api.slack.com/apps → Create New App → From a manifest. App name: ${slackAppName(team.name)}` });
    } catch {
      toast({ tone: "warn", title: "Couldn't copy", body: "Your browser blocked the clipboard. Select the manifest text instead." });
    }
  };

  const call = async (action: "verify" | "test") => {
    setBusy(action);
    setResult(null);
    try {
      const res = await fetch(withBase("/api/teams/slack-bot/verify"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ teamId: team.id, action, channel: team.slackChannel || undefined, ...(typed ? { token: typed } : {}) }),
      });
      const j = (await res.json().catch(() => ({}))) as VerifyResult;
      const r: VerifyResult = { ...j, ok: res.ok && !!j.ok, error: j.error ?? (res.ok ? undefined : `Request failed (${res.status})`) };
      setResult(r);
      if (r.ok) {
        toast({ tone: "ok", title: action === "test" ? `Test message posted to ${team.slackChannel}` : `Connected to ${r.workspace?.name ?? "Slack"}` });
        if (action === "verify" && !typed) void ids.refetch();
      }
    } catch (e) {
      setResult({ ok: false, error: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };

  const disabled = demo || !canChange || !saved;
  const why = demo ? "Demo mode: nothing is sent" : !canChange ? `Only ${team.name}'s members or an approver can change its Slack app` : !saved ? "Save the team first" : null;

  return (
    <div className="space-y-3" data-team-slack-app={team.id}>
      <div className="flex flex-wrap items-center gap-2">
        {hasToken && !removing ? (
          ws ? (
            <Pill tone="cyan">
              <CheckCircle2 className="size-3" /> {ws.name}
              {botUser ? ` · bot ${botUser}` : ""}
            </Pill>
          ) : (
            <Pill tone="amber">Token {typed ? "entered" : "stored"} · not verified yet</Pill>
          )
        ) : usingShared ? (
          <Pill tone="cyan">Using Jetwall&apos;s shared Slack app{serverWs ? ` (${serverWs.name})` : ""}</Pill>
        ) : (
          <span className="text-[11px] text-mute">No Slack app for this team. Slack is optional; connect one to post with your own bot.</span>
        )}
        {removing && <Pill tone="amber">Slack app will be removed on save</Pill>}
      </div>

      <ol className="list-decimal space-y-1 pl-5 text-[11px] text-sub/80">
        <li>
          <button type="button" onClick={() => void copyManifest()} className="inline-flex items-center gap-1 font-semibold text-wall hover:underline">
            <ClipboardCopy className="size-3" /> Copy manifest
          </button>{" "}
          and create the app at <span className="font-mono">api.slack.com/apps</span> → Create New App → From a manifest. Scopes:{" "}
          {SLACK_APP_SCOPES.map((s, i) => (
            <span key={s}>
              {i ? ", " : ""}
              <code className="font-mono text-ink">{s}</code>
            </span>
          ))}
          .
        </li>
        <li>Install it to your workspace, then copy the <span className="font-semibold">Bot User OAuth Token</span> (xoxb-…) from OAuth &amp; Permissions.</li>
        <li>
          In Slack, invite it to {team.slackChannel ? <code className="font-mono text-ink">{team.slackChannel}</code> : "the team's channel"}: <code className="font-mono text-ink">/invite @{slackBotName(team.name)}</code>
        </li>
        <li>Paste the token below, Verify, then Save (or propose) the team.</li>
      </ol>
      <p className="text-[11px] text-mute">
        <ShieldCheck className="mr-1 inline size-3" />
        Some organizations require an admin to approve new Slack apps before they can be installed. The token stays on the server: it&apos;s never shown again, logged or sent to browsers.
      </p>

      <div className="flex flex-wrap items-center gap-2">
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          disabled={removing || !canChange}
          value={typed}
          onChange={(e) => onToken(e.target.value.trim() || (stored ? REDACTED_BOT_TOKEN : ""))}
          placeholder={removing ? "Will be removed on save" : stored ? "Stored on server · paste a new token to replace it" : "xoxb-…"}
          aria-label={`Slack bot token for ${team.name}`}
          aria-invalid={typedBad}
          className={cx(input, "w-72 max-w-full font-mono", typedBad && "border-fail/60")}
        />
        <Button type="button" size="xs" tone="cyan" disabled={disabled || !hasToken || typedBad || removing || !!busy} onClick={() => void call("verify")}>
          {busy === "verify" ? "Verifying…" : "Verify"}
        </Button>
        <Button type="button" size="xs" disabled={disabled || (!hasToken && !usingShared) || typedBad || removing || !team.slackChannel || !!busy} onClick={() => void call("test")}>
          <Send className="size-3" /> {busy === "test" ? "Sending…" : "Send test message"}
        </Button>
        {stored && canChange && (
          <button type="button" className="text-[11px] text-fail hover:underline disabled:opacity-50" disabled={demo} onClick={onToggleRemove}>
            {removing ? "Keep Slack app" : "Remove"}
          </button>
        )}
      </div>
      {typedBad && <p className="text-[11px] text-fail">Paste the Bot User OAuth Token: it starts with xoxb-</p>}
      {why && <p className="text-[11px] text-mute">{why}</p>}
      {!team.slackChannel && hasToken && <p className="text-[11px] text-clu">Set the team&apos;s Slack channel above: the app posts there.</p>}
      {result && !result.ok && (
        <p className="text-[11px] text-fail" role="alert">
          Slack said: <code className="font-mono">{result.error}</code>
          {result.hint ? ` · ${result.hint}` : ""}
        </p>
      )}
    </div>
  );
}
