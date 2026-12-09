import "server-only";
import { WebClient } from "@slack/web-api";
import { BOT_TOKEN_RE, type SlackMember, type SlackSettings, type SlackWorkspace, type Team, type WorkflowMentions } from "../config";
import { teamWants, type Nudge, type TeamMessageKind } from "../nudges";
import { plainMention, uniqueLogins, type ResolvedMember } from "../slackIdentity";
export { uniqueLogins };
import { buildNudgeMessage, buildNudgePlainText, type SlackMessage } from "./blocks";
import { pickTeam, type RouteRule } from "../teamRepos";
import { redactTokens, slackFailure } from "./workspace";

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

/** A team's own bot token, when it has a real one (not blank, not the redacted placeholder). */
export const teamBotToken = (t: Team | null | undefined): string | null => (t && BOT_TOKEN_RE.test(t.slackBotToken ?? "") ? t.slackBotToken : null);

export type TeamDestination = { kind: "team-bot" | "team-channel" | "team-webhook"; target: SlackTarget };

/**
 * Where a team's Slack posts go, first match wins:
 *  1. team-bot: the team's own Slack app + its channel.
 *  2. team-channel: the server bot (SLACK_BOT_TOKEN, or the caller's own bot) + the team's
 *     channel, only when the team isn't in another workspace (no verified workspace, or
 *     the same one as the server bot).
 *  3. team-webhook: the team's incoming / workflow webhook.
 * Null: the team has no destination of its own (the caller falls back to the default).
 * In bot targets `fallbackChannel` is the channel the one post goes to.
 */
export function teamDestination(team: Team, base: SlackTarget, serverWs: SlackWorkspace | null | undefined): TeamDestination | null {
  const own = teamBotToken(team);
  if (own && team.slackChannel) return { kind: "team-bot", target: { botToken: own, webhookUrl: null, fallbackChannel: team.slackChannel } };
  const sameWorkspace = !team.slackWorkspace || team.slackWorkspace.id === serverWs?.id;
  if (base.botToken && team.slackChannel && sameWorkspace) return { kind: "team-channel", target: { botToken: base.botToken, webhookUrl: null, fallbackChannel: team.slackChannel } };
  if (isValidWebhook(team.slackWebhookUrl)) return { kind: "team-webhook", target: { botToken: null, webhookUrl: team.slackWebhookUrl, fallbackChannel: null } };
  return null;
}

/**
 * Where a PR's Slack post goes (manual nudges, cron, queue-blocker mirrors, "prioritized"
 * posts): the team pickTeam chooses (repo owner > author's primary team > author's
 * team > none), through teamDestination; else `base` (the server's or the user's own
 * Slack settings). `skipped`: that team turned this kind of post off. `rule` says why
 * that team. Holds tokens and webhook URLs: never send it to a browser (see describeRoute).
 */
export type NudgeRoute =
  | { kind: TeamDestination["kind"]; team: Team; target: SlackTarget; rule: RouteRule }
  | { kind: "default"; team: Team | null; target: SlackTarget; rule: RouteRule }
  | { kind: "skipped"; team: Team; rule: RouteRule };

export function routeNudge(
  nudge: { author: string; kind: TeamMessageKind; repo?: string | null },
  teams: Team[] | null,
  base: SlackTarget,
  primaryTeams?: Record<string, string> | null,
  serverWs?: SlackWorkspace | null,
): NudgeRoute {
  const { team, rule } = pickTeam(nudge, teams, primaryTeams);
  if (team && !teamWants(team, nudge.kind)) return { kind: "skipped", team, rule };
  const dest = team ? teamDestination(team, base, serverWs) : null;
  if (team && dest) return { ...dest, team, rule };
  return { kind: "default", team, rule, target: base };
}

/** The Slack workspace a route posts into, for picking people's Slack IDs. "default": unknown / legacy. */
export function routeWorkspace(r: NudgeRoute, serverWs: SlackWorkspace | null | undefined): string {
  if (r.kind === "skipped") return r.team.slackWorkspace?.id ?? serverWs?.id ?? "default";
  if (r.kind === "team-bot") return r.team.slackWorkspace?.id ?? "default";
  if (r.kind === "team-webhook") return r.team.slackWorkspace?.id ?? serverWs?.id ?? "default";
  return serverWs?.id ?? "default";
}

/** Delivery options that follow from a route: DMs, and whether a bot with no channel may DM. */
export function routeDeliveryOpts(r: NudgeRoute): { workflowMentions?: WorkflowMentions; dmRecipients: boolean; dmWithoutChannel: boolean } {
  if (r.kind === "skipped") return { dmRecipients: false, dmWithoutChannel: false };
  const dms = !!r.team?.notify.dmRecipients;
  return {
    ...(r.kind === "team-webhook" ? { workflowMentions: r.team.workflowMentions } : {}),
    dmRecipients: dms,
    // No team: the server's (or the user's own) bot keeps DMing people when there's no channel.
    // A team with no channel of its own: only when it asked for DMs.
    dmWithoutChannel: r.team ? dms : true,
  };
}

/** What the browser may know about a route: the kind, team name, channel and why, never a URL or token. */
export function describeRoute(r: NudgeRoute): { kind: NudgeRoute["kind"]; team: string | null; channel: string | null; rule: RouteRule } {
  return { kind: r.kind, team: r.team?.name ?? null, channel: r.kind === "team-channel" || r.kind === "team-bot" ? r.team.slackChannel : null, rule: r.rule };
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
  /** Nothing was sent, and that's fine (e.g. "no Slack destination"). */
  skipped?: string;
  /** Some people got a plain "@login" because the Slack directory is still loading. */
  pendingDirectory?: true;
}

/** Looks logins up in the Slack directory (see server/slackDirectory). */
export type DirectoryFn = (logins: string[]) => Promise<{ ids: Map<string, { id: string; handle?: string }>; pending: boolean }>;

/**
 * Fill in Slack IDs for people with none (no saved ID, no email match) from the directory.
 * `pending`: someone is still untagged and the directory is still loading.
 */
export async function fillFromDirectory<T extends { login: string; slackId: string | null }>(resolved: T[], directory: DirectoryFn | null | undefined): Promise<{ resolved: T[]; pending: boolean }> {
  const misses = resolved.filter((r) => !r.slackId).map((r) => r.login);
  if (!misses.length || !directory) return { resolved, pending: false };
  try {
    const { ids, pending } = await directory(misses);
    const out = resolved.map((r) => (r.slackId ? r : { ...r, slackId: ids.get(r.login.toLowerCase())?.id ?? null }));
    return { resolved: out, pending: pending && out.some((r) => !r.slackId) };
  } catch {
    return { resolved, pending: false };
  }
}

/** The result when a team (or the whole instance) has no Slack destination. Not an error: Slack is optional. */
export const NO_DESTINATION = "no Slack destination";

type Members = Record<string, SlackMember | ResolvedMember>;

export function memberFor(members: Members, login: string): SlackMember | undefined {
  const k = Object.keys(members).find((m) => m.toLowerCase() === login.toLowerCase());
  return k ? members[k] : undefined;
}

// Email lookups, per workspace: "workspace:login" → Slack member ID. Only member IDs
// are cached (never tokens or emails); misses aren't, so a fixed email works next time.
const emailIds = new Map<string, string>();
const EMAIL_CACHE_MAX = 5000;

/** Tests: forget cached email lookups. */
export function resetEmailLookupCache() {
  emailIds.clear();
}

/**
 * A person's Slack member ID: the saved one, else users.lookupByEmail with the routed
 * bot (the team's own token, or the server's), else null (they get a plain "@handle").
 */
export async function resolveSlackId(client: WebClient | null, member: SlackMember | undefined, cacheKey?: string): Promise<string | null> {
  if (member?.slackId) return member.slackId;
  if (client && member?.email) {
    const key = cacheKey ? `${cacheKey}:${member.email.toLowerCase()}` : null;
    const hit = key ? emailIds.get(key) : undefined;
    if (hit) return hit;
    try {
      const res = await client.users.lookupByEmail({ email: member.email });
      const id = res.user?.id ?? null;
      if (id && key) {
        if (emailIds.size >= EMAIL_CACHE_MAX) emailIds.clear();
        emailIds.set(key, id);
      }
      return id;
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

export interface DeliverOpts {
  dryRun?: boolean;
  appUrl?: string;
  workflowMentions?: WorkflowMentions;
  /** Bot routes: also DM each tagged person after the channel post. */
  dmRecipients?: boolean;
  /** Bot routes with no channel: DM people instead (no team, or the team asked for DMs). Default true. */
  dmWithoutChannel?: boolean;
  /** The Slack workspace the route posts into (email-lookup cache key). */
  workspaceId?: string;
  /** Last resort for people with no saved ID or email: the Slack directory. */
  directory?: DirectoryFn | null;
}

export async function deliverNudge(nudge: Nudge, members: Members, target: SlackTarget, opts: DeliverOpts = {}): Promise<NudgeResult> {
  // One client per call, from the routed token (the team's own or the server's).
  const bot = target.botToken ? new WebClient(target.botToken) : null;
  // Destinations that aren't a team's (the user's or server's own webhook) keep one text post.
  const workflowMode: WorkflowMentions = opts.workflowMentions ?? "text-only";

  // Resolve every recipient (once each) to a Slack user id where possible.
  // Saved ID, then email lookup, then the Slack directory, else a plain "@login".
  const direct = await Promise.all(
    uniqueLogins(nudge.recipients).map(async (login) => ({ login, slackId: await resolveSlackId(bot, memberFor(members, login), opts.workspaceId ?? "default") })),
  );
  const { resolved, pending } = await fillFromDirectory(direct, opts.directory);
  const result = await deliverResolved(nudge, members, target, opts, bot, resolved, workflowMode);
  return pending ? { ...result, pendingDirectory: true } : result;
}

async function deliverResolved(
  nudge: Nudge,
  members: Members,
  target: SlackTarget,
  opts: DeliverOpts,
  bot: WebClient | null,
  resolved: { login: string; slackId: string | null }[],
  workflowMode: WorkflowMentions,
): Promise<NudgeResult> {
  const dryRun = !!opts.dryRun;
  const plainOf = (login: string) => plainMention(members as Record<string, ResolvedMember>, login);
  const mentionFor = (r: { login: string; slackId: string | null }) => (r.slackId ? `<@${r.slackId}>` : plainOf(r.login));
  // Everyone ahead of the message: tagged people and plain "@handle"s. Never a GitHub
  // team handle: requested teams were expanded into recipients (see expandNudge).
  const allMentions = resolved.map(mentionFor);
  const preview = buildNudgeMessage(nudge, allMentions, opts);
  const workflow = !bot && isValidWebhook(target.webhookUrl) && isWorkflowWebhook(target.webhookUrl);
  const post = workflow && resolved.length ? workflowPost(resolved, buildNudgePlainText(nudge, opts), workflowMode, plainOf) : null;

  if (bot) return deliverWithBot(bot, nudge, resolved, target.fallbackChannel, preview, opts, mentionFor);

  if (!target.webhookUrl) return { dryRun, nudge, preview, deliveries: [], skipped: NO_DESTINATION };

  if (dryRun) {
    if (post) return { dryRun, nudge, preview, deliveries: [{ recipient: "webhook", via: "webhook", ok: true, mentioned: post.mentioned, unmapped: post.unmapped }] };
    return {
      dryRun,
      nudge,
      preview,
      deliveries: resolved.map((r) => ({ recipient: r.login, via: "webhook", ok: true, slackUserId: r.slackId ?? undefined, mentioned: !workflow && !!r.slackId })),
    };
  }

  const deliveries: Delivery[] = [];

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

  deliveries.push({ recipient: "slack", via: "none", ok: false, error: "Webhook URL must be an https://hooks.slack.com/ URL" });
  return { dryRun, nudge, preview, deliveries };
}

/**
 * A bot route. With a channel: exactly one chat.postMessage that tags everyone, then
 * (opts.dmRecipients) a DM to each tagged person. Every recipient gets a delivery entry
 * sharing the post's result. No channel: DMs only when allowed, else "no Slack destination".
 */
async function deliverWithBot(
  bot: WebClient,
  nudge: Nudge,
  resolved: { login: string; slackId: string | null }[],
  channel: string | null,
  preview: SlackMessage,
  opts: DeliverOpts,
  mentionFor: (r: { login: string; slackId: string | null }) => string,
): Promise<NudgeResult> {
  const dryRun = !!opts.dryRun;
  const deliveries: Delivery[] = [];
  const dm = async (r: { login: string; slackId: string | null }) => {
    if (!r.slackId) return;
    if (dryRun) {
      deliveries.push({ recipient: r.login, via: "dm", ok: true, slackUserId: r.slackId, mentioned: true });
      return;
    }
    const msg = buildNudgeMessage(nudge, [mentionFor(r)], opts);
    try {
      await bot.chat.postMessage({ channel: r.slackId, text: msg.text, blocks: msg.blocks as never });
      deliveries.push({ recipient: r.login, via: "dm", ok: true, slackUserId: r.slackId, mentioned: true });
    } catch (err) {
      deliveries.push({ recipient: r.login, via: "dm", ok: false, slackUserId: r.slackId, mentioned: false, error: errMsg(err) });
    }
  };

  if (channel) {
    let ok = true;
    let error: string | undefined;
    if (!dryRun) {
      try {
        await bot.chat.postMessage({ channel, text: preview.text, blocks: preview.blocks as never });
      } catch (err) {
        ok = false;
        const f = slackFailure(err);
        error = f.hint ? `${f.error}: ${f.hint}` : f.error;
      }
    }
    for (const r of resolved) {
      deliveries.push({ recipient: r.login, via: "channel", ok, slackUserId: r.slackId ?? undefined, mentioned: ok && !!r.slackId, ...(error ? { error } : {}) });
    }
    if (!resolved.length) deliveries.push({ recipient: channel, via: "channel", ok, ...(error ? { error } : {}) });
    if (ok && opts.dmRecipients) for (const r of resolved) await dm(r);
    return { dryRun, nudge, preview, deliveries };
  }

  if (opts.dmWithoutChannel === false) return { dryRun, nudge, preview, deliveries: [], skipped: NO_DESTINATION };
  // No channel (a personal bot, or a team that asked for DMs): one DM each.
  for (const r of resolved) {
    if (r.slackId) await dm(r);
    else deliveries.push({ recipient: r.login, via: "none", ok: false, mentioned: false, error: "No Slack ID or email mapped for this GitHub login, and no channel to post in" });
  }
  return { dryRun, nudge, preview, deliveries };
}

/** Error text safe to return or log: Slack tokens redacted. */
export function errMsg(err: unknown) {
  return redactTokens(err instanceof Error ? err.message : String(err));
}

export interface ChannelTarget {
  botToken: string | null;
  channel: string | null;
  webhookUrl: string | null;
}

/**
 * Post one message to a channel: bot + channel first (the team's own app or the
 * server's, as routed), then the team webhook.
 * Workflow webhooks get the plain-text copy; `user` (a member ID) fills the team's user
 * variable (`user1`, or `user` in single mode) when the post is about one person.
 * Digests have no single person: text only.
 */
export async function postChannelMessage(msg: SlackMessage, target: ChannelTarget, opts: { user?: string | null; mode?: WorkflowMentions } = {}): Promise<Delivery> {
  if (target.botToken && target.channel) {
    try {
      await new WebClient(target.botToken).chat.postMessage({ channel: target.channel, text: msg.text, blocks: msg.blocks as never });
      return { recipient: target.channel, via: "channel", ok: true };
    } catch (err) {
      const f = slackFailure(err);
      return { recipient: target.channel, via: "channel", ok: false, error: f.hint ? `${f.error}: ${f.hint}` : f.error };
    }
  }
  if (isValidWebhook(target.webhookUrl)) {
    const body = isWorkflowWebhook(target.webhookUrl)
      ? { text: msg.plainText ?? msg.text, ...(opts.user ? workflowUserFields(opts.mode ?? "slots", [opts.user]) : {}) }
      : { text: msg.text, blocks: msg.blocks };
    const res = await postJson(target.webhookUrl, body);
    return res.ok
      ? { recipient: "webhook", via: "webhook", ok: true, ...(opts.user ? { mentioned: true, slackUserId: opts.user } : {}) }
      : { recipient: "webhook", via: "webhook", ok: false, error: `Webhook responded ${res.status}${res.detail ? `: ${res.detail}` : ""}` };
  }
  return { recipient: target.channel ?? "slack", via: "none", ok: false, error: NO_DESTINATION };
}

/** The channel target for a route (digests, mirrors, "prioritized" posts). Null: nowhere to post. */
export function channelTargetFor(r: NudgeRoute): ChannelTarget | null {
  if (r.kind === "skipped") return null;
  const t = r.target;
  if (t.botToken && t.fallbackChannel) return { botToken: t.botToken, channel: t.fallbackChannel, webhookUrl: null };
  if (isValidWebhook(t.webhookUrl)) return { botToken: null, channel: null, webhookUrl: t.webhookUrl };
  return null;
}

/** Build a mention function that resolves GitHub logins to Slack users once (saved, email, then directory). */
export async function mentionResolver(logins: string[], members: Members, botToken: string | null, workspaceId = "default", directory?: DirectoryFn | null) {
  const bot = botToken ? new WebClient(botToken) : null;
  const direct = await Promise.all(
    [...new Set(logins.map((l) => l.toLowerCase()))].map(async (l) => ({ login: l, slackId: await resolveSlackId(bot, memberFor(members, l), workspaceId) })),
  );
  const { resolved } = await fillFromDirectory(direct, directory);
  const ids = new Map(resolved.map((r) => [r.login, r.slackId]));
  return (login: string) => {
    const id = ids.get(login.toLowerCase());
    return id ? `<@${id}>` : plainMention(members as Record<string, ResolvedMember>, login);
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
