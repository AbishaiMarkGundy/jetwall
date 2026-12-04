import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReasonForm, reasonFormState } from "../../components/queue/ReasonForm";
import { readRankResponse, RankConflictError } from "../../hooks/useMergeRank";
import type { MergeRankPayload } from "../mergeRankApi";

const noop = () => {};
const render = (props: Partial<Parameters<typeof ReasonForm>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(ReasonForm, {
      mode: "bump",
      prLabel: "grid#7",
      reason: "",
      onReason: noop,
      placement: "top",
      onPlacement: noop,
      aboveOptions: [],
      conflict: false,
      error: null,
      busy: false,
      onSubmit: noop,
      onCancel: noop,
      ...props,
    }),
  );
const submitButton = (html: string) => html.match(/<button[^>]*data-testid="reason-submit"[^>]*>/)![0];

describe("Move up dialog", () => {
  it("keeps Move up disabled until the reason is valid", () => {
    for (const reason of ["", "     ", "too short", "x".repeat(501)]) {
      expect(submitButton(render({ reason })), JSON.stringify(reason)).toMatch(/disabled=""/);
    }
    const ok = render({ reason: "Customers can't check out until this lands" });
    expect(submitButton(ok)).not.toMatch(/disabled=""/);
    expect(ok).toMatch(/42\/500/); // the counter
    // Busy while saving.
    expect(submitButton(render({ reason: "Customers can't check out until this lands", busy: true }))).toMatch(/disabled=""/);
  });

  it("shorter reasons are enough to move down or remove", () => {
    expect(reasonFormState("bump", "not urgent").valid).toBe(false);
    expect(reasonFormState("remove", "not urgent").valid).toBe(true);
    expect(submitButton(render({ mode: "move-down", reason: "ok" }))).toMatch(/disabled=""/);
    expect(submitButton(render({ mode: "move-down", reason: "can wait" }))).not.toMatch(/disabled=""/);
  });

  it("offers Top of Prioritized or just above a prioritized PR", () => {
    const html = render({
      aboveOptions: [{ prId: "PR_1", repo: "encom/grid", number: 1, title: "Fix login", author: "sam", by: "quorra", at: "", reason: "", history: [] }],
    });
    expect(html).toMatch(/Top of Prioritized/);
    expect(html).toMatch(/Just above grid#1 · Fix login/);
    expect(render({ mode: "remove" })).not.toMatch(/Top of Prioritized/);
  });

  it("a 409 becomes a conflict carrying the current list, and the form asks to retry", async () => {
    const current: MergeRankPayload = { priorities: [], recent: [], rev: 7, canManage: false, login: "quorra", backend: "file" };
    const res = new Response(JSON.stringify({ error: "The priority list changed since you loaded it", conflict: current }), { status: 409 });
    const err = await readRankResponse(res).catch((e) => e);
    expect(err).toBeInstanceOf(RankConflictError);
    expect(err.current.rev).toBe(7);

    expect(render()).not.toMatch(/rank-conflict/);
    const html = render({ conflict: true, reason: "Customers can't check out until this lands" });
    expect(html).toMatch(/data-testid="rank-conflict"/);
    expect(html).toMatch(/It has been reloaded: check where grid#7 should go, then submit again/);
    expect(submitButton(html)).not.toMatch(/disabled=""/); // the reason is kept: retry is one click
  });
});
