// Slack Block Kit templates for the four core nudges. `mention` is whatever
// identifies the recipient in Slack: "<@U123>" when resolved, otherwise "@login".
import { NUDGE_LABEL, type Nudge } from "../nudges";

export interface SlackMessage {
  text: string; // notification / fallback text
  blocks: unknown[];
  /** The same message for Workflow Builder webhooks, which show text literally (no mrkdwn). */
  plainText?: string;
}

const EMOJI: Record<Nudge["kind"], string> = {
  STALE_PR: ":hourglass_flowing_sand:",
  UNADDRESSED_COMMENTS: ":speech_balloon:",
  REVIEWER_FOLLOW_UP: ":leftwards_arrow_with_hook:",
  QUEUE_BLOCKER: ":rotating_light:",
};

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function headline(n: Nudge, mentions: string): string {
  const pr = `<${n.url}|${esc(n.repo)}#${n.number}>`;
  switch (n.kind) {
    case "STALE_PR":
      return n.idleHours != null ? `${mentions} ${pr} has been waiting on review for *${n.idleHours}h*.` : `${mentions} ${pr} is waiting on review.`;
    case "UNADDRESSED_COMMENTS":
      return `${mentions} ${pr} has *${n.threads?.length ?? 0} unresolved review thread(s)* waiting on your reply.`;
    case "REVIEWER_FOLLOW_UP":
      return `${mentions} *${esc(n.author)}* replied to your review thread(s) on ${pr}. Ready for another look?`;
    case "QUEUE_BLOCKER":
      return n.queue?.position
        ? `${mentions} ${pr} is *blocking the merge queue* at position *#${n.queue.position}* (${esc(n.queue.state.toLowerCase())}). Teammates behind it are waiting.`
        : `${mentions} ${pr} was *evicted from the merge queue*${n.queue?.reason ? ` (${esc(n.queue.reason.toLowerCase().replace(/_/g, " "))})` : ""}. Fix and re-enqueue to get back on the train.`;
  }
}

const PLAIN_EMOJI: Record<Nudge["kind"], string> = {
  STALE_PR: "⏳",
  UNADDRESSED_COMMENTS: "💬",
  REVIEWER_FOLLOW_UP: "↩️",
  QUEUE_BLOCKER: "🚨",
};

/** One line of user content for plain text: no line breaks, no Slack link or mention syntax. */
const flat = (s: string) => s.replace(/\s+/g, " ").replace(/<([^>|]*)\|([^>]*)>/g, "$2 ($1)").replace(/[<>]/g, "").trim();

function plainDetail(n: Nudge): string {
  const by = `by ${n.author}`;
  switch (n.kind) {
    case "STALE_PR":
      return n.idleHours != null ? `Waiting on review for ${n.idleHours}h · ${by}` : `Waiting on review · ${by}`;
    case "UNADDRESSED_COMMENTS":
      return `${n.threads?.length ?? 0} unresolved review thread(s) waiting on a reply · ${by}`;
    case "REVIEWER_FOLLOW_UP":
      return `${n.author} replied to your review thread(s). Ready for another look?`;
    case "QUEUE_BLOCKER":
      return n.queue?.position
        ? `Blocking the merge queue at #${n.queue.position} (${n.queue.state.toLowerCase()}) · ${by}`
        : `Evicted from the merge queue${n.queue?.reason ? ` (${n.queue.reason.toLowerCase().replace(/_/g, " ")})` : ""} · ${by}`;
  }
}

/**
 * The nudge for Workflow Builder webhooks, which show `text` exactly as sent: no
 * mrkdwn, no <url|label> links (bare URLs on their own lines). Mentions aren't in
 * it: the workflow puts the `user` variable in front, or the caller prefixes "@login".
 */
export function buildNudgePlainText(n: Nudge, opts: { appUrl?: string } = {}): string {
  const lines = [`${PLAIN_EMOJI[n.kind]} ${NUDGE_LABEL[n.kind]} · ${n.repo}#${n.number}`, flat(n.title), plainDetail(n)];
  // Never a GitHub team handle: requested teams were expanded into people (or this note).
  if (n.teamNote) lines.push(flat(n.teamNote));
  for (const t of n.threads ?? []) {
    lines.push(`- ${flat(t.path ?? "comment")}: ${flat(t.author)}: ${flat(t.excerpt)}`, `  ${t.url}`);
  }
  lines.push(`PR: ${n.url}`);
  if (n.kind === "QUEUE_BLOCKER") lines.push(`Checks: ${n.url}/checks`);
  if (opts.appUrl) lines.push(`jetwall: ${opts.appUrl.replace(/\/$/, "")}${n.kind === "QUEUE_BLOCKER" ? "/queue" : "/inbox"}`);
  return lines.join("\n");
}

export function buildNudgeMessage(n: Nudge, mentions: string[], opts: { appUrl?: string } = {}): SlackMessage {
  const m = mentions.join(" ");
  const head = headline(n, m).trim();
  const blocks: unknown[] = [
    {
      type: "context",
      elements: [{ type: "mrkdwn", text: `${EMOJI[n.kind]} *jetwall* · ${NUDGE_LABEL[n.kind]}` }],
    },
    { type: "section", text: { type: "mrkdwn", text: head } },
    {
      type: "section",
      text: { type: "mrkdwn", text: `*<${n.url}|${esc(n.title)}>*\nby ${esc(n.author)} · ${esc(n.repo)}` },
    },
  ];
  if (n.teamNote) blocks.push({ type: "context", elements: [{ type: "plain_text", text: n.teamNote }] });

  if (n.threads?.length) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: n.threads
          .map((t) => `• <${t.url}|${esc(t.path ?? "comment")}>: _${esc(t.author)}_: ${esc(t.excerpt)}`)
          .join("\n"),
      },
    });
  }

  const buttons: unknown[] = [
    {
      type: "button",
      text: { type: "plain_text", text: n.threads?.length ? "Open threads" : "Open PR" },
      url: n.threads?.[0]?.url ?? n.url,
      style: "primary",
    },
  ];
  if (n.kind === "QUEUE_BLOCKER") {
    buttons.push({ type: "button", text: { type: "plain_text", text: "Checks" }, url: `${n.url}/checks` });
  }
  if (opts.appUrl) {
    buttons.push({
      type: "button",
      text: { type: "plain_text", text: n.kind === "QUEUE_BLOCKER" ? "View queue" : "Open in jetwall" },
      url: `${opts.appUrl.replace(/\/$/, "")}${n.kind === "QUEUE_BLOCKER" ? "/queue" : "/inbox"}`,
    });
  }
  blocks.push({ type: "actions", elements: buttons });

  const plain = `${NUDGE_LABEL[n.kind]}: ${esc(n.repo)}#${n.number} ${esc(n.title)}`;
  // The notification / no-blocks fallback carries the team note too ("+N more", or nobody resolved).
  return { text: `${m ? `${m} ` : ""}${plain}${n.teamNote ? ` · ${n.teamNote}` : ""}`, blocks, plainText: buildNudgePlainText(n, opts) };
}
