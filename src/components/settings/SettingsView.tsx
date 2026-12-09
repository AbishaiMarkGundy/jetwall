"use client";

import { ThemePicker } from "../ui/ThemePicker";
import { Download, FlaskConical, Plus, Trash2, Upload, Play } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { useMe } from "@/hooks/useGitHubData";
import { useWorkspaceConfig } from "@/hooks/useWorkspaceConfig";
import { demoPulls } from "@/lib/demo";
import { TeamsSettings } from "./TeamsSettings";
import { StaleScheduleSettings } from "./StaleScheduleSettings";
import { LocalMapImport } from "../slack/IdentityEditor";
import { useSlackIdentities } from "@/hooks/useSlackIdentities";
import { RepositoriesSettings, repositoriesHint } from "./RepositoriesSettings";
import { cx } from "@/lib/format";
import { DEFAULT_SLA, LOGIN_RE, type MergeMethod, type SlaRules } from "@/lib/config";
import { applyTeamPreferences, dueNudges, NUDGE_LABEL } from "@/lib/nudges";
import { Button, Pill } from "../ui/primitives";
import { useToast } from "../ui/Toast";
import { withBase } from "@/lib/basePath";
import { DEMO_ONLY } from "@/lib/demoOnly";


function Card({ id, title, hint, children }: { id?: string; title: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <section id={id} className="panel scroll-mt-4 p-4">
      <h2 className="text-[13px] font-semibold">{title}</h2>
      {hint && <p className="mt-0.5 mb-3 text-[11px] text-sub/60">{hint}</p>}
      {children}
    </section>
  );
}

const input = "h-8 rounded-md border border-line bg-canvas/60 px-2.5 text-xs text-ink placeholder:text-mute focus:border-wall/60 focus:outline-none";


interface PreviewRow { kind: string; pr: string; recipients: string[]; teams?: string[]; reason: string }

export function SettingsView() {
  const { config, update, replace, exportJson, teams, repos, sharedRepos } = useWorkspaceConfig();
  const me = useMe();
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [groupName, setGroupName] = useState("");
  const [mapLogin, setMapLogin] = useState("");
  const [mapValue, setMapValue] = useState("");
  const [preview, setPreview] = useState<{ rows: PreviewRow[]; scanned: number; window: number } | null>(null);
  const [windowMinutes, setWindowMinutes] = useState(24 * 60);
  const [previewing, setPreviewing] = useState(false);

  const setSla = (k: keyof SlaRules, v: string) => update((c) => ({ sla: { ...c.sla, [k]: Number(v) || DEFAULT_SLA[k] } }));

  const download = () => {
    const blob = new Blob([exportJson()], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "jetwall.config.json";
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const importFile = async (f: File) => {
    try {
      replace(JSON.parse(await f.text()));
      toast({ tone: "ok", title: "Config imported" });
    } catch {
      toast({ tone: "warn", title: "Not a valid jetwall config JSON" });
    }
  };

  const runPreview = async () => {
    setPreviewing(true);
    try {
      if (config.demoMode) {
        const { pulls } = await demoPulls();
        const due = applyTeamPreferences(dueNudges(pulls, config.sla, { windowMinutes }), teams);
        setPreview({ rows: due.map((n) => ({ kind: n.kind, pr: `${n.repo}#${n.number}`, recipients: n.recipients, teams: n.teams, reason: n.reason })), scanned: pulls.length, window: windowMinutes });
      } else {
        const res = await fetch(withBase(`/api/cron/nudges?dryRun=1&windowMinutes=${windowMinutes}`), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ config }),
        });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error ?? `Failed (${res.status})`);
        setPreview({ rows: json.nudges, scanned: json.scanned, window: json.windowMinutes });
      }
    } catch (e) {
      toast({ tone: "warn", title: "Preview failed", body: e instanceof Error ? e.message : String(e) });
    } finally {
      setPreviewing(false);
    }
  };

  const slackLogins = Object.keys(config.slackMembers);
  const identities = useSlackIdentities();
  const sharedIds = !!identities.data && identities.data.backend !== "none";

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <div>
        <h1 className="text-lg font-semibold tracking-tight"><span className="text-wall">Workspace</span> Settings</h1>
        <p className="text-xs text-sub/60">Stored in this browser&apos;s localStorage. No database. Export the JSON to share with your team or feed the cron job.</p>
      </div>

      <Card id="appearance" title="Appearance" hint="Saved in this browser only. The default is GitHub-style dark, safe for protanopia and deuteranopia.">
        <ThemePicker />
      </Card>

      {DEMO_ONLY ? (
        <Card title="Demo Mode" hint="This hosted copy of jetwall only shows sample data. It never connects to GitHub or Slack.">
          <p className="flex items-center gap-2 text-xs"><FlaskConical className="size-3.5 text-clu" /> To use your own repos, configure and run jetwall yourself: <a className="text-clu underline-offset-2 hover:underline" href="https://github.com/AbishaiMarkGundy/jetwall">github.com/AbishaiMarkGundy/jetwall</a></p>
        </Card>
      ) : (
      <Card title="Demo Mode" hint="Sample repos, an active merge train and 30 days of team analytics. No tokens needed.">
        <label className="flex cursor-pointer items-center gap-3 text-xs">
          <button role="switch" aria-checked={config.demoMode} onClick={() => update({ demoMode: !config.demoMode })}
            className={cx("relative h-5 w-9 rounded-full border transition", config.demoMode ? "border-clu bg-clu/30" : "border-line bg-canvas")}>
            <span className={cx("absolute top-0.5 size-3.5 rounded-full transition-all", config.demoMode ? "left-[18px] bg-clu" : "left-0.5 bg-mute")} />
          </button>
          <FlaskConical className="size-3.5 text-clu" />
          {config.demoMode ? "On: showing demo data" : "Off: reading live from GitHub"}
          <span className="ml-auto font-mono text-[11px] text-mute">
            GitHub: {me.data?.tokenSource === "session" ? `signed in as ${me.data.login}` : me.data?.tokenSource === "env" ? "server GITHUB_TOKEN" : "not connected"}
          </span>
        </label>
      </Card>
      )}

      <Card id="repos" title="Repositories" hint={repositoriesHint(!!sharedRepos && sharedRepos.backend !== "none")}>
        <RepositoriesSettings />
      </Card>

      <Card id="groups" title="Repo Groups" hint="Named subsets of your repositories for the Repo Groups scope.">
        <div className="flex gap-2">
          <input value={groupName} onChange={(e) => setGroupName(e.target.value)} placeholder="Group name, e.g. Backend" className={cx(input, "flex-1")} />
          <Button tone="cyan" disabled={!groupName.trim()} onClick={() => {
            update((c) => ({ repoGroups: [...c.repoGroups, { id: `g-${Date.now().toString(36)}`, name: groupName.trim(), repos: [] }] }));
            setGroupName("");
          }}><Plus className="size-3.5" /> New group</Button>
        </div>
        <div className="mt-3 space-y-3">
          {config.repoGroups.map((g) => {
            const pool = config.demoMode ? ["gridworks/api", "gridworks/web", "gridworks/infra"] : repos;
            return (
              <div key={g.id} className="rounded-md border border-line p-3">
                <div className="mb-2 flex items-center gap-2">
                  <span className="text-xs font-semibold">{g.name}</span>
                  <button className="ml-auto text-mute hover:text-fail" aria-label={`Delete ${g.name}`}
                    onClick={() => update((c) => ({ repoGroups: c.repoGroups.filter((x) => x.id !== g.id) }))}><Trash2 className="size-3.5" /></button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {pool.map((r) => {
                    const on = g.repos.includes(r);
                    return (
                      <button key={r} onClick={() => update((c) => ({ repoGroups: c.repoGroups.map((x) => x.id === g.id ? { ...x, repos: on ? x.repos.filter((y) => y !== r) : [...x.repos, r] } : x) }))}
                        className={cx("rounded border px-2 py-0.5 font-mono text-[11px]", on ? "border-wall/60 bg-wall/10 text-wall" : "border-line text-sub/60 hover:text-ink")}>
                        {r}
                      </button>
                    );
                  })}
                  {!pool.length && <span className="text-[11px] text-mute">Add repositories first.</span>}
                </div>
              </div>
            );
          })}
        </div>
      </Card>

      <Card id="teams" title="Teams" hint="Teams power team inboxes, sprint boards, WIP limits, daily Slack digests and per-team notification preferences.">
        <TeamsSettings />
      </Card>

      <Card id="slack-map" title="Slack identity mapping" hint={sharedIds ? "Slack IDs are shared per person and Slack workspace in Settings → Teams. This browser's old map is a fallback." : "Map GitHub logins to a Slack member ID (U012ABC…) or a Slack email (resolved with users.lookupByEmail when a bot token is set)."}>
        {sharedIds ? (
          <LocalMapImport />
        ) : (
          <>
        <div className="flex gap-2">
          <input value={mapLogin} onChange={(e) => setMapLogin(e.target.value)} placeholder="github-login" className={cx(input, "w-40 font-mono")} />
          <input value={mapValue} onChange={(e) => setMapValue(e.target.value)} placeholder="U012ABCDEF or name@company.com" className={cx(input, "flex-1 font-mono")} />
          <Button tone="cyan" disabled={!LOGIN_RE.test(mapLogin) || !mapValue.trim()} onClick={() => {
            const v = mapValue.trim();
            update((c) => ({ slackMembers: { ...c.slackMembers, [mapLogin.trim()]: v.includes("@") ? { email: v } : { slackId: v } } }));
            setMapLogin(""); setMapValue("");
          }}><Plus className="size-3.5" /> Map</Button>
        </div>
        {slackLogins.length > 0 && (
          <table className="mt-3 w-full text-xs">
            <tbody>
              {slackLogins.map((l) => (
                <tr key={l} className="border-t border-line/50">
                  <td className="py-1.5 font-mono">{l}</td>
                  <td className="py-1.5 font-mono text-sub/80">{config.slackMembers[l].slackId ?? config.slackMembers[l].email}</td>
                  <td className="py-1.5 text-right">
                    <button className="text-mute hover:text-fail" aria-label={`Remove ${l}`} onClick={() => update((c) => {
                      const next = { ...c.slackMembers }; delete next[l]; return { slackMembers: next };
                    })}><Trash2 className="size-3.5" /></button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
                </>
        )}
</Card>

      <Card id="slack" title="Slack delivery" hint="Where nudges are sent from. Optional: without Slack, jetwall works the same and doesn't post.">
        <div className="mb-3 flex rounded-md border border-line bg-canvas/60 p-0.5 text-xs w-fit">
          {(["server", "bot", "webhook"] as const).map((m) => (
            <button key={m} onClick={() => update((c) => ({ slack: { ...c.slack, mode: m } }))}
              className={cx("h-7 rounded px-3", config.slack.mode === m ? "bg-wall/15 text-wall" : "text-sub/70 hover:text-ink")}>
              {m === "server" ? "Server env" : m === "bot" ? "Bot token" : "Incoming webhook"}
            </button>
          ))}
        </div>
        {config.slack.mode === "server" && (
          <p className="text-[11px] text-sub/70">
            Uses <code className="text-wall">SLACK_BOT_TOKEN</code> (one post per nudge in the team&apos;s channel) or <code className="text-wall">SLACK_WEBHOOK_URL</code> from the server. Teams can also connect their own Slack app in Settings → Teams.{" "}
            Detected: bot {me.data?.slackServer.bot ? <Pill tone="emerald">yes</Pill> : <Pill>no</Pill>} webhook {me.data?.slackServer.webhook ? <Pill tone="emerald">yes</Pill> : <Pill>no</Pill>}
          </p>
        )}
        {config.slack.mode === "bot" && (
          <input type="password" value={config.slack.botToken} onChange={(e) => update((c) => ({ slack: { ...c.slack, botToken: e.target.value } }))}
            placeholder="xoxb-… (needs chat:write, users:read.email)" className={cx(input, "w-full font-mono")} autoComplete="off" />
        )}
        {config.slack.mode === "webhook" && (
          <input value={config.slack.webhookUrl} onChange={(e) => update((c) => ({ slack: { ...c.slack, webhookUrl: e.target.value } }))}
            placeholder="https://hooks.slack.com/services/…" className={cx(input, "w-full font-mono")} />
        )}
        {config.slack.mode !== "server" && <p className="mt-2 text-[11px] text-clu/80">Stored only in this browser&apos;s localStorage, sent to your jetwall server only when you nudge, and never included in exports.</p>}
      </Card>

      <Card id="reminders" title="Default daily schedule" hint="When each team's daily digest and stale-PR reminders go out, unless the team sets its own time (Settings → Teams). Every PR idle past the stale SLA gets one Slack nudge to its reviewers, through its team's Slack.">
        <StaleScheduleSettings />
      </Card>

      <Card title="SLA timers" hint="Drive stale highlighting, scheduled nudges and manual-nudge cooldowns.">
        <div className="grid gap-3 sm:grid-cols-2">
          {([
            ["staleAfterHours", "Stale PR alert after (h idle)"],
            ["unaddressedAfterHours", "Unaddressed comments after (h)"],
            ["followUpAfterHours", "Reviewer follow-up after (h)"],
            ["nudgeCooldownHours", "Manual nudge cooldown (h)"],
          ] as [keyof SlaRules, string][]).map(([k, label]) => (
            <label key={k} className="flex items-center justify-between gap-3 text-xs text-sub/80">
              {label}
              <input type="number" min={1} value={config.sla[k]} onChange={(e) => setSla(k, e.target.value)} className={cx(input, "w-20 text-right font-mono")} />
            </label>
          ))}
        </div>
      </Card>

      <Card title="Merging" hint="Method used for direct merges in repos without a native merge queue.">
        <select value={config.mergeMethod} onChange={(e) => update({ mergeMethod: e.target.value as MergeMethod })} className={cx(input, "font-mono")}>
          <option value="SQUASH">squash</option>
          <option value="MERGE">merge commit</option>
          <option value="REBASE">rebase</option>
        </select>
      </Card>

      <Card title="Scheduled nudges · dry run" hint={<>What <code>/api/cron/nudges</code> would send right now. The GitHub Action runs it on a schedule with a window matching its interval.</>}>
        <div className="flex items-center gap-2 text-xs">
          <span className="text-sub/70">Window</span>
          <select value={windowMinutes} onChange={(e) => setWindowMinutes(Number(e.target.value))} className={cx(input, "font-mono")}>
            <option value={60}>60 min (hourly cron)</option>
            <option value={24 * 60}>24 h (show everything recent)</option>
          </select>
          <Button tone="cyan" onClick={() => void runPreview()} disabled={previewing}><Play className="size-3.5" /> {previewing ? "Scanning…" : "Preview"}</Button>
        </div>
        {preview && (
          <div className="mt-3 text-xs">
            <div className="mb-2 text-[11px] text-mute">Scanned {preview.scanned} open PRs · {preview.rows.length} nudge(s) due in a {preview.window}-minute window</div>
            {preview.rows.map((r, i) => (
              <div key={i} className="flex items-center gap-2 border-t border-line/50 py-1.5">
                <Pill tone={r.kind === "QUEUE_BLOCKER" ? "red" : r.kind === "STALE_PR" ? "amber" : "cyan"}>{NUDGE_LABEL[r.kind as keyof typeof NUDGE_LABEL] ?? r.kind}</Pill>
                <span className="font-mono">{r.pr}</span>
                <span className="text-sub/70">→ {[...r.recipients, ...(r.teams ?? []).map((t) => `@${t}`)].join(", ")}</span>
                <span className="ml-auto truncate text-[11px] text-mute">{r.reason}</span>
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card title="Export / import" hint="Share a workspace with teammates, or commit it for the cron workflow. Slack secrets are never exported.">
        <div className="flex gap-2">
          <Button tone="cyan" onClick={download}><Download className="size-3.5" /> Export JSON</Button>
          <Button onClick={() => fileRef.current?.click()}><Upload className="size-3.5" /> Import JSON</Button>
          <input ref={fileRef} type="file" accept="application/json" className="hidden" onChange={(e) => e.target.files?.[0] && void importFile(e.target.files[0])} />
        </div>
      </Card>
    </div>
  );
}
