// The terminal view of an action list. Pure (tested).
import { BUCKET_HINT, BUCKET_LABEL, BUCKETS, type ActionItem, type ActionsPayload, type Bucket } from "../../src/lib/actions";

const ESC = "\u001b[";
const paint = (on: boolean) => (code: string, s: string) => (on ? `${ESC}${code}m${s}${ESC}0m` : s);
/** OSC 8 hyperlink (clickable in most terminals); plain text when color is off. */
const link = (on: boolean, url: string, text: string) => (on ? `\u001b]8;;${url}\u001b\\${text}\u001b]8;;\u001b\\` : text);

const COLOR: Record<Bucket, string> = { review: "36", respond: "33", update: "31", ship: "32" };

export function ago(iso: string, now: number): string {
  const h = (now - Date.parse(iso)) / 3_600_000;
  if (!Number.isFinite(h) || h < 0) return "";
  if (h < 1) return `${Math.max(1, Math.round(h * 60))}m`;
  if (h < 48) return `${Math.round(h)}h`;
  return `${Math.round(h / 24)}d`;
}

function line(i: ActionItem, color: boolean, now: number): string[] {
  const c = paint(color);
  const ref = link(color, i.url, `${i.repo}#${i.number}`);
  const wait = ago(i.since, now);
  return [
    `  ${c("1", ref)}  ${i.title}${i.isDraft ? c("2", " (draft)") : ""}${wait ? c("2", `  ·  ${wait}`) : ""}`,
    `    ${c("2", i.reasons.join("; "))}`,
    `    → ${i.nextStep}`,
  ];
}

export function renderActions(p: ActionsPayload, opts: { color: boolean; now: number; buckets?: readonly string[] }): string {
  const c = paint(opts.color);
  const shown = BUCKETS.filter((b) => !opts.buckets?.length || opts.buckets.includes(b));
  const out: string[] = [];
  const who = p.team ? `${p.team} (as ${p.login})` : p.login;
  out.push(c("1", `jetwall · ${who}`) + c("2", `  ${shown.map((b) => `${BUCKET_LABEL[b]} ${p.counts[b]}`).join(" · ")}`));
  for (const b of shown) {
    out.push("");
    out.push(c(`1;${COLOR[b]}`, `${BUCKET_LABEL[b]} (${p.counts[b]})`) + c("2", `  ${BUCKET_HINT[b]}`));
    if (!p.items[b].length) out.push(c("2", "  Nothing here."));
    for (const i of p.items[b]) out.push(...line(i, opts.color, opts.now));
  }
  if (p.total === 0) out.push("", c("32", "All clear: nothing is waiting on you."));
  for (const w of p.warnings ?? []) out.push(c("33", `! ${w}`));
  return out.join("\n");
}
