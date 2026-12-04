// Slack Block Kit templates for the four core nudges. `mention` is whatever
// identifies the recipient in Slack: "<@U123>" when resolved, otherwise "@login".
import { NUDGE_LABEL, type Nudge } from "../nudges";

export interface SlackMessage {
  text: string; // notification / fallback text
  blocks: unknown[];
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
      return `${mentions} ${pr} has been waiting on review for *${n.idleHours ?? "?"}h*.`;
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

/**
 * The whole nudge as one Slack mrkdwn string (reason, PR link, thread excerpts,
 * recipients), for destinations that take only `text`, like Workflow Builder webhooks.
 */
export function buildNudgeText(n: Nudge, mentions: string[], opts: { appUrl?: string } = {}): string {
  const lines = [
    `${EMOJI[n.kind]} *jetwall* · ${NUDGE_LABEL[n.kind]}`,
    headline(n, mentions.join(" ")),
    `*<${n.url}|${esc(n.title)}>* by ${esc(n.author)} · ${esc(n.repo)}`,
  ];
  if (n.reason) lines.push(`_${esc(n.reason)}_`);
  for (const t of n.threads ?? []) lines.push(`• <${t.url}|${esc(t.path ?? "comment")}>: _${esc(t.author)}_: ${esc(t.excerpt)}`);
  const links = [`<${n.threads?.[0]?.url ?? n.url}|${n.threads?.length ? "Open threads" : "Open PR"}>`];
  if (n.kind === "QUEUE_BLOCKER") links.push(`<${n.url}/checks|Checks>`);
  if (opts.appUrl) links.push(`<${opts.appUrl.replace(/\/$/, "")}${n.kind === "QUEUE_BLOCKER" ? "/queue" : "/inbox"}|${n.kind === "QUEUE_BLOCKER" ? "View queue" : "Open in jetwall"}>`);
  lines.push(links.join(" · "));
  return lines.join("\n");
}

export function buildNudgeMessage(n: Nudge, mentions: string[], opts: { appUrl?: string } = {}): SlackMessage {
  const m = mentions.join(" ");
  const head = headline(n, m);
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
  return { text: `${m ? `${m} ` : ""}${plain}`, blocks };
}
