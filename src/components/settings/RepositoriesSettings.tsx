"use client";

import { Share2, Trash2, X } from "lucide-react";
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useWorkspaceConfig } from "@/hooks/useWorkspaceConfig";
import { withBase } from "@/lib/basePath";
import type { SharedReposPayload } from "@/lib/types";
import { ListEditor } from "../ui/ListEditor";
import { Button } from "../ui/primitives";
import { useToast } from "../ui/Toast";

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PASTE_HINT = "owner/repo. No limit: paste a list, one per line (commas and spaces work too). Invalid lines stay in the box.";

/** Hint for the Repositories card: depends on whether there's a shared list. */
export function repositoriesHint(shared: boolean): string {
  return shared
    ? `Shared with everyone on this jetwall: repos anyone adds are there for every user, now and later, as long as their GitHub access lets them see the repo. Anyone can add; only admins can remove. To hide a repo just for yourself, use the repo picker. ${PASTE_HINT}`
    : `Saved in this browser only (no shared store). ${PASTE_HINT}`;
}

/**
 * Settings → Repositories. With a shared store, edits go to the instance's shared
 * list; repos saved only in this browser can be shared from here. Without one,
 * the list lives in this browser.
 */
export function RepositoriesSettings() {
  const { config, update, sharedRepos, refetchSharedRepos } = useWorkspaceConfig();
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  /** Repos the server refused to add: kept on screen (a toast alone is gone in seconds). */
  const [rejected, setRejected] = useState<string[]>([]);

  if (!sharedRepos || sharedRepos.backend === "none") {
    return <ListEditor multiline items={config.repos} onChange={(repos) => update({ repos })} placeholder={"acme/api\nacme/web"} validate={(s) => REPO_RE.test(s)} />;
  }

  const shared = new Set(sharedRepos.repos.map((r) => r.toLowerCase()));
  const localOnly = config.repos.filter((r) => !shared.has(r.toLowerCase()));

  async function send(body: { add?: string[]; remove?: string[] }) {
    setBusy(true);
    try {
      const res = await fetch(withBase("/api/repos"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const json = (await res.json().catch(() => ({}))) as SharedReposPayload & { error?: string };
      if (!res.ok) throw new Error(json.error ?? `Request failed (${res.status})`);
      qc.setQueryData(["shared-repos"], json);
      if (body.add?.length) setRejected(json.rejected ?? []);
      const added = (body.add ?? []).length - (json.rejected?.length ?? 0);
      if (json.rejected?.length) {
        toast({ tone: "warn", title: `Couldn't add ${json.rejected.length} ${json.rejected.length === 1 ? "repo" : "repos"}`, body: `Not found, or your GitHub access can't see: ${json.rejected.slice(0, 5).join(", ")}${json.rejected.length > 5 ? "…" : ""}` });
      }
      if (body.add?.length && added > 0) toast({ tone: "ok", title: `Shared ${added} ${added === 1 ? "repo" : "repos"} with everyone on this jetwall` });
      if (body.remove?.length) toast({ tone: "ok", title: `Removed ${body.remove.length} shared ${body.remove.length === 1 ? "repo" : "repos"}` });
      return json;
    } catch (e) {
      toast({ tone: "warn", title: "Couldn't update shared repos", body: e instanceof Error ? e.message : String(e) });
      refetchSharedRepos();
      return null;
    } finally {
      setBusy(false);
    }
  }

  const onChange = (next: string[]) => {
    const before = new Set(sharedRepos.repos.map((r) => r.toLowerCase()));
    const after = new Set(next.map((r) => r.toLowerCase()));
    const add = next.filter((r) => !before.has(r.toLowerCase()));
    const remove = sharedRepos.repos.filter((r) => !after.has(r.toLowerCase()));
    if (add.length || remove.length) void send({ add, remove });
  };

  const shareLocal = async () => {
    const res = await send({ add: localOnly });
    if (!res) return;
    const nowShared = new Set(res.repos.map((r) => r.toLowerCase()));
    update((c) => ({ repos: c.repos.filter((r) => !nowShared.has(r.toLowerCase())) }));
  };

  return (
    <div className="space-y-3">
      <ListEditor multiline items={sharedRepos.repos} onChange={onChange} canRemove={sharedRepos.canRemove} busy={busy} placeholder={"acme/api\nacme/web"} validate={(s) => REPO_RE.test(s)} />
      {rejected.length > 0 && (
        <div role="alert" className="flex items-start gap-2 rounded-md border border-fail/40 bg-fail/[0.06] p-2.5 text-[11px] text-fail">
          <span className="flex-1">
            Not added ({rejected.length}): not found, or your GitHub account can&apos;t see{" "}
            {rejected.length === 1 ? "it" : "them"}. Check the name, or ask someone with access to add it:{" "}
            <span className="font-mono">{rejected.join(", ")}</span>
          </span>
          <button onClick={() => setRejected([])} className="text-mute hover:text-ink" aria-label="Dismiss not-added repos"><X className="size-3.5" /></button>
        </div>
      )}
      {(sharedRepos.hidden > 0 || sharedRepos.unchecked > 0) && (
        <p className="text-[11px] text-sub/70">
          {sharedRepos.hidden > 0 && <>{sharedRepos.hidden} more shared {sharedRepos.hidden === 1 ? "repo isn't" : "repos aren't"} visible to your GitHub account. </>}
          {sharedRepos.unchecked > 0 && <>{sharedRepos.unchecked} not checked yet (GitHub rate limit); they&apos;ll appear shortly.</>}
        </p>
      )}
      {localOnly.length > 0 && (
        <div className="rounded-md border border-line p-3">
          <div className="text-[11px] text-sub">
            Only in this browser ({localOnly.length}): <span className="font-mono">{localOnly.slice(0, 8).join(", ")}{localOnly.length > 8 ? "…" : ""}</span>
          </div>
          <div className="mt-2 flex gap-2">
            <Button tone="cyan" onClick={() => void shareLocal()} disabled={busy}><Share2 className="size-3.5" /> Share with everyone</Button>
            <Button onClick={() => update({ repos: [] })} disabled={busy}><Trash2 className="size-3.5" /> Forget</Button>
          </div>
        </div>
      )}
    </div>
  );
}
