import "server-only";
import { WebClient } from "@slack/web-api";
import { type SlackMember, type SlackSettings, type Team, type WorkflowMentions } from "../config";
import { teamWants, type Nudge, type TeamMessageKind } from "../nudges";
import { plainMention, type ResolvedMember } from "../slackIdentity";
import { buildNudgeMessage, buildNudgePlainText, type SlackMessage } from "./blocks";
import { pickTeam, type RouteRule } from "../teamRepos";

export interface SlackTarget {
  botToken: string | null;
  webhookUrl: string | null;
  /** Channel for recipients that can't be resolved to a Slack user (bot mode). */
  fallbackChannel: string | null;
}

const WEBHOOK_RE = /^https:\/\/hooks\.slack\.com\/(services|workflows|triggers)\/[A-Za-z0-9/_-]+$/;

export function isValidWebhook(url: string | null | undefined): url is string {
  return !!url && WEBHOOK_RE.test(url);
}

/** Workflow Builder webhooks take a flat `text` variable, not Block Kit. */
export function isWorkflowWebhook(url: string): boolean {
  return /^https:\/\/hooks\.slack\.com\/(workflows|triggers)\//.test(url);
}

/**
 * Where a PR's Slack post goes (manual nudges, cron, queue-blocker mirrors, "prioritized"
 * posts): the team pickTeam chooses (repo owner > author's primary team > author's
 * team > none), through its webhook, or its channel when there's a bot token; else
 * `base` (the server's or the user's own Slack settings). `skipped`: that team turned
 * this kind of post off. `rule` says why that team. Holds webhook URLs: never send it
 * to a browser (see describeRoute).
 */
export type NudgeRoute =
  | { kind: "team-webhook" | "team-channel"; team: Team; target: SlackTarget; rule: RouteRule }
  | { kind: "default"; team: Team | null; target: SlackTarget; rule: RouteRule }
  | { kind: "skipped"; team: Team; rule: RouteRule };

export function routeNudge(
  nudge: { author: string; kind: TeamMessageKind; repo?: string | null },
  teams: Team[] | null,
  base: SlackTarget,
  primaryTeams?: Record<string, string> | null,
): NudgeRoute {
  const { team, rule } = pickTeam(nudge, teams, primaryTeams);
  if (team && !teamWants(team, nudge.kind)) return { kind: "skipped", team, rule };
  if (team && isValidWebhook(team.slackWebhookUrl)) {
    return { kind: "team-webhook", team, rule, target: { botToken: null, webhookUrl: team.slackWebhookUrl, fallbackChannel: null } };
  }
  if (team?.slackChannel && base.botToken) {
    return { kind: "team-channel", team, rule, target: { botToken: base.botToken, webhookUrl: null, fallbackChannel: team.slackChannel } };
  }
  return { kind: "default", team, rule, target: base };
}

/** What the browser may know about a route: the kind, team name and why, never a URL or token. */
export function describeRoute(r: NudgeRoute): { kind: NudgeRoute["kind"]; team: string | null; channel: string | null; rule: RouteRule } {
  return { kind: r.kind, team: r.team?.name ?? null, channel: r.kind === "team-channel" ? r.team.slackChannel : null, rule: r.rule };
}

/** Server env wins in "server" mode; otherwise the user's own (localStorage) settings. */
export function resolveSlackTarget(settings?: Partial<SlackSettings> | null): SlackTarget {
  const env: SlackTarget = {
    botToken: process.env.SLACK_BOT_TOKEN || null,
    webhookUrl: process.env.SLACK_WEBHOOK_URL || null,
    fallbackChannel: process.env.SLACK_FALLBACK_CHANNEL || null,
  };
  if (!settings || settings.mode === "server" || !settings.mode) return env;
  if (settings.mode === "bot") {
    return { botToken: settings.botToken || null, webhookUrl: null, fallbackChannel: env.fallbackChannel };
  }
  return { botToken: null, webhookUrl: settings.webhookUrl || null, fallbackChannel: null };
}

export interface Delivery {
  recipient: string; // github login, or "#channel" / "webhook"
  via: "dm" | "channel" | "webhook" | "none";
  ok: boolean;
  slackUserId?: string;
  /**
   * Bot DMs / per-person entries: whether Slack tags the person (a member ID was used).
   * A workflow post (one entry for the whole post): the logins it tags.
   */
  mentioned?: boolean | string[];
  /** A workflow post: recipients with no Slack ID (shown as "@login" text, not tagged). */
  unmapped?: string[];
  error?: string;
}

export interface NudgeResult {
  dryRun: boolean;
  nudge: Nudge;
  preview: SlackMessage;
  deliveries: Delivery[];
}

type Members = Record<string, SlackMember | ResolvedMember>;

export function memberFor(members: Members, login: string): SlackMember | undefined {
  const k = Object.keys(members).find((m) => m.toLowerCase() === login.toLowerCase());
  return k ? members[k] : undefined;
}

export async function resolveSlackId(client: WebClient | null, member: SlackMember | undefined): Promise<string | null> {
  if (member?.slackId) return member.slackId;
  if (client && member?.email) {
    try {
      const res = await client.users.lookupByEmail({ email: member.email });
      return res.user?.id ?? null;
    } catch {
      return null;
    }
  }
  return null;
}

/** POST JSON to a webhook; never throws. */
async function postJson(url: string, body: unknown): Promise<{ ok: boolean; status: number; detail: string }> {
  try {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { ok: res.ok, status: res.status, detail: res.ok ? "" : (await res.text().catch(() => "")).slice(0, 200) };
  } catch (err) {
    return { ok: false, status: 0, detail: errMsg(err) };
  }
}

/** Slack user ID variables a workflow ("slots" mode) has: user1…user5. */
export const WORKFLOW_SLOTS = 5;

/**
 * What to send for slots nobody fills. "omit": leave the variable out; "empty-string":
 * send "". Which one Slack accepts for an optional "Slack user ID" variable is to be
 * confirmed; change it here.
 */
export const UNUSED_SLOT: "omit" | "empty-string" = "omit";

/** The variables for a workflow post: user1…user5 (slots), `user` (single), or none. */
export function workflowUserFields(mode: WorkflowMentions, ids: readonly string[]): Record<string, string> {
  if (mode === "text-only") return {};
  if (mode === "user-variable") return ids[0] ? { user: ids[0] } : {};
  const out: Record<string, string> = {};
  for (let i = 0; i < WORKFLOW_SLOTS; i++) {
    if (ids[i]) out[`user${i + 1}`] = ids[i];
    else if (UNUSED_SLOT === "empty-string") out[`user${i + 1}`] = "";
  }
  return out;
}

/**
 * One workflow post for a whole nudge. Recipients (de-duplicated, in order) with a Slack
 * ID fill the user variables; the rest appear as plain "@handle"/"@login" at the start of
 * the text: people with no ID, and mapped people past the 5th slot ("also: @a, @b").
 * Single-`user` mode tags only the first mapped person; text-only tags nobody.
 */
export function workflowPost(
  recipients: readonly { login: string; slackId: string | null }[],
  plainText: string,
  mode: WorkflowMentions,
  plainMentionOf: (login: string) => string,
): { body: Record<string, string>; mentioned: string[]; unmapped: string[] } {
  const seen = new Set<string>();
  const people = recipients.filter((r) => {
    const k = r.login.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const mapped = mode === "text-only" ? [] : people.filter((r) => r.slackId);
  const cap = mode === "slots" ? WORKFLOW_SLOTS : mode === "user-variable" ? 1 : 0;
  const tagged = mapped.slice(0, cap);
  const extra = mapped.slice(cap);
  const unmapped = people.filter((r) => !r.slackId).map((r) => r.login);
  // Text-only: everyone by name, as before. Otherwise: the untagged.
  const named = mode === "text-only" ? people.map((r) => r.login) : unmapped;
  const prefix = [...named.map(plainMentionOf), ...(extra.length ? [`also: ${extra.map((r) => plainMentionOf(r.login)).join(", ")}`] : [])].join(" ");
  return {
    body: { text: prefix ? `${prefix} ${plainText}` : plainText, ...workflowUserFields(mode, tagged.map((r) => r.slackId!)) },
    mentioned: tagged.map((r) => r.login),
    unmapped,
  };
}

export async function deliverNudge(
  nudge: Nudge,
  members: Members,
  target: SlackTarget,
  opts: { dryRun?: boolean; appUrl?: string; workflowMentions?: WorkflowMentions } = {},
): Promise<NudgeResult> {
  const dryRun = !!opts.dryRun;
  const bot = target.botToken ? new WebClient(target.botToken) : null;
  // Destinations that aren't a team's (the user's or server's own webhook) keep one text post.
  const workflowMode: WorkflowMentions = opts.workflowMentions ?? "text-only";

  // Resolve every recipient to a Slack user id where possible.
  const resolved = await Promise.all(
    nudge.recipients.map(async (login) => ({ login, slackId: await resolveSlackId(bot, memberFor(members, login)) })),
  );
  const mentionFor = (r: { login: string; slackId: string | null }) => (r.slackId ? `<@${r.slackId}>` : `@${r.login}`);
  const allMentions = [...resolved.map(mentionFor), ...nudge.teams.map((t) => `@${t}`)];
  const preview = buildNudgeMessage(nudge, allMentions, opts);
  const workflow = !bot && isValidWebhook(target.webhookUrl) && isWorkflowWebhook(target.webhookUrl);

  const plainOf = (login: string) => plainMention(members as Record<string, ResolvedMember>, login);
  const post = workflow && resolved.length ? workflowPost(resolved, buildNudgePlainText(nudge, opts), workflowMode, plainOf) : null;

  if (dryRun) {
    if (post) return { dryRun, nudge, preview, deliveries: [{ recipient: "webhook", via: "webhook", ok: true, mentioned: post.mentioned, unmapped: post.unmapped }] };
    return {
      dryRun,
      nudge,
      preview,
      deliveries: resolved.map((r) => ({
        recipient: r.login,
        via: bot ? (r.slackId ? "dm" : target.fallbackChannel ? "channel" : "none") : target.webhookUrl ? "webhook" : "none",
        ok: true,
        slackUserId: r.slackId ?? undefined,
        mentioned: !!r.slackId,
      })),
    };
  }

  const deliveries: Delivery[] = [];

  if (bot) {
    const unresolved: string[] = [];
    for (const r of resolved) {
      if (!r.slackId) {
        unresolved.push(r.login);
        continue;
      }
      const msg = buildNudgeMessage(nudge, [mentionFor(r)], opts);
      try {
        await bot.chat.postMessage({ channel: r.slackId, text: msg.text, blocks: msg.blocks as never });
        deliveries.push({ recipient: r.login, via: "dm", ok: true, slackUserId: r.slackId, mentioned: true });
      } catch (err) {
        deliveries.push({ recipient: r.login, via: "dm", ok: false, slackUserId: r.slackId, mentioned: false, error: errMsg(err) });
      }
    }
    const channelMentions = [...unresolved.map((l) => `@${l}`), ...nudge.teams.map((t) => `@${t}`)];
    if (channelMentions.length) {
      if (target.fallbackChannel) {
        const msg = buildNudgeMessage(nudge, channelMentions, opts);
        try {
          await bot.chat.postMessage({ channel: target.fallbackChannel, text: msg.text, blocks: msg.blocks as never });
          deliveries.push(...unresolved.map((l) => ({ recipient: l, via: "channel" as const, ok: true, mentioned: false })));
        } catch (err) {
          deliveries.push(...unresolved.map((l) => ({ recipient: l, via: "channel" as const, ok: false, mentioned: false, error: errMsg(err) })));
        }
      } else {
        deliveries.push(
          ...unresolved.map((l) => ({
            recipient: l,
            via: "none" as const,
            ok: false,
            mentioned: false,
            error: "No Slack ID or email mapped for this GitHub login, and no SLACK_FALLBACK_CHANNEL set",
          })),
        );
      }
    }
    return { dryRun, nudge, preview, deliveries };
  }

  if (isValidWebhook(target.webhookUrl)) {
    const url = target.webhookUrl;
    if (post) {
      // One post for everyone: Slack IDs in the user variables, the rest as text.
      const res = await postJson(url, post.body);
      deliveries.push({
        recipient: "webhook",
        via: "webhook",
        ok: res.ok,
        mentioned: res.ok ? post.mentioned : [],
        unmapped: post.unmapped,
        ...(res.ok ? {} : { error: `Webhook responded ${res.status}${res.detail ? `: ${res.detail}` : ""}` }),
      });
      return { dryRun, nudge, preview, deliveries };
    }
    // One post to the channel: Block Kit for incoming webhooks, where "<@U123>" mentions
    // work (or plain text for a workflow nudge with no recipients).
    const body = workflow ? { text: buildNudgePlainText(nudge, opts) } : { text: preview.text, blocks: preview.blocks };
    const res = await postJson(url, body);
    const error = res.ok ? undefined : `Webhook responded ${res.status}: ${res.detail}`;
    if (!resolved.length) deliveries.push({ recipient: "webhook", via: "webhook", ok: res.ok, error });
    for (const r of resolved) {
      deliveries.push({ recipient: r.login, via: "webhook", ok: res.ok, mentioned: res.ok && !workflow && !!r.slackId, slackUserId: r.slackId ?? undefined, error });
    }
    return { dryRun, nudge, preview, deliveries };
  }

  deliveries.push({
    recipient: "slack",
    via: "none",
    ok: false,
    error: target.webhookUrl
      ? "Webhook URL must be an https://hooks.slack.com/ URL"
      : "Slack is not configured: set a bot token or webhook in Settings, or SLACK_BOT_TOKEN / SLACK_WEBHOOK_URL on the server",
  });
  return { dryRun, nudge, preview, deliveries };
}

function errMsg(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}

export interface ChannelTarget {
  botToken: string | null;
  channel: string | null;
  webhookUrl: string | null;
}

/**
 * Post one message to a channel: per-team webhook first, then bot + channel.
 * Workflow webhooks get the plain-text copy; `user` (a member ID) fills the team's user
 * variable (`user1`, or `user` in single mode) when the post is about one person.
 * Digests have no single person: text only.
 */
export async function postChannelMessage(msg: SlackMessage, target: ChannelTarget, opts: { user?: string | null; mode?: WorkflowMentions } = {}): Promise<Delivery> {
  if (isValidWebhook(target.webhookUrl)) {
    const body = isWorkflowWebhook(target.webhookUrl)
      ? { text: msg.plainText ?? msg.text, ...(opts.user ? workflowUserFields(opts.mode ?? "slots", [opts.user]) : {}) }
      : { text: msg.text, blocks: msg.blocks };
    const res = await postJson(target.webhookUrl, body);
    return res.ok
      ? { recipient: "webhook", via: "webhook", ok: true, ...(opts.user ? { mentioned: true, slackUserId: opts.user } : {}) }
      : { recipient: "webhook", via: "webhook", ok: false, error: `Webhook responded ${res.status}${res.detail ? `: ${res.detail}` : ""}` };
  }
  if (target.botToken && target.channel) {
    try {
      await new WebClient(target.botToken).chat.postMessage({ channel: target.channel, text: msg.text, blocks: msg.blocks as never });
      return { recipient: target.channel, via: "channel", ok: true };
    } catch (err) {
      return { recipient: target.channel, via: "channel", ok: false, error: errMsg(err) };
    }
  }
  return { recipient: target.channel ?? "slack", via: "none", ok: false, error: "No team webhook, or no bot token + channel, configured" };
}

/** Build a mention function that resolves GitHub logins to Slack users once. */
export async function mentionResolver(logins: string[], members: Members, botToken: string | null) {
  const bot = botToken ? new WebClient(botToken) : null;
  const ids = new Map<string, string | null>();
  await Promise.all(
    [...new Set(logins.map((l) => l.toLowerCase()))].map(async (l) => ids.set(l, await resolveSlackId(bot, memberFor(members, l)))),
  );
  return (login: string) => {
    const id = ids.get(login.toLowerCase());
    return id ? `<@${id}>` : `@${login}`;
  };
}

/** "@handle" or "@login", for plain-text (workflow) messages. */
export function plainMentionResolver(members: Record<string, ResolvedMember>) {
  return (login: string) => plainMention(members, login);
}

/** A login's Slack member ID from the resolved map (no bot lookups). */
export function memberIdFor(members: Members, login: string): string | null {
  return memberFor(members, login)?.slackId ?? null;
}
