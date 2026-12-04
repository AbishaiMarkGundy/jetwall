"use client";

import { Share2, Trash2, X } from "lucide-react";
import { useMemo, useState } from "react";
import { useRepoOwnership } from "@/hooks/useRepoOwnership";
import { cx } from "@/lib/format";
import { assignRepo, repoKey } from "@/lib/teamRepos";
import { useQueryClient } from "@tanstack/react-query";
import { useWorkspaceConfig } from "@/hooks/useWorkspaceConfig";
import { withBase } from "@/lib/basePath";
import type { SharedReposPayload } from "@/lib/types";
import { ListEditor } from "../ui/ListEditor";
import { Button, Pill } from "../ui/primitives";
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
  const { config, update, sharedRepos, refetchSharedRepos, refetchRegistry, teams: allTeams } = useWorkspaceConfig();
  const own = useRepoOwnership();
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  /** Repos the server refused to add: kept on screen (a toast alone is gone in seconds). */
  const [rejected, setRejected] = useState<string[]>([]);
  /** Team for repos added next: the user's primary team until they pick ("" = no team yet). */
  const [picked, setPicked] = useState<string | null>(null);
  const teamId = picked ?? (own.myPrimary && own.teams.some((t) => t.id === own.myPrimary) ? own.myPrimary : "");

  const teamPicker = own.teams.length > 0 && (
    <label className="flex flex-wrap items-center gap-2 text-[11px] text-sub/80">
      New repos go to
      <select value={teamId} onChange={(e) => setPicked(e.target.value)} aria-label="Team for new repos" className={selectCls}>
        <option value="">No team yet</option>
        {own.teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
      </select>
    </label>
  );

  if (!sharedRepos || sharedRepos.backend === "none") {
    return (
      <div className="space-y-3">
        {teamPicker}
        <ListEditor multiline items={config.repos} placeholder={"acme/api\nacme/web"} validate={(s) => REPO_RE.test(s)}
          onChange={(repos) => {
            // Local teams: new repos go to the picked team; removed repos leave their team.
            const before = new Set(config.repos.map(repoKey));
            const after = new Set(repos.map(repoKey));
            update((c) => {
              let teams = c.teams.length ? c.teams : allTeams;
              for (const r of repos) if (teamId && !before.has(repoKey(r))) teams = assignRepo(teams, r, teamId).teams;
              for (const r of c.repos) if (!after.has(repoKey(r))) teams = assignRepo(teams, r, null).teams;
              return { repos, ...(teams !== c.teams && (c.teams.length || teamId) ? { teams } : {}) };
            });
          }} />
        <RepoOwners />
      </div>
    );
  }

  const shared = new Set(sharedRepos.repos.map((r) => r.toLowerCase()));
  const localOnly = config.repos.filter((r) => !shared.has(r.toLowerCase()));

  async function send(body: { add?: string[]; remove?: string[]; teamId?: string }) {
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
      const a = (json as { assigned?: { teamId: string; skipped: string[]; proposed: boolean } }).assigned;
      if (a) {
        refetchRegistry();
        const name = own.teams.find((t) => t.id === a.teamId)?.name ?? a.teamId;
        if (a.proposed) toast({ tone: "ok", title: `Proposed: ${name} owns the new repos`, body: "An approver can accept it in Settings → Teams" });
        if (a.skipped.length) toast({ tone: "info", title: `Already owned by another team: ${a.skipped.join(", ")}`, body: "Change it below if it should move." });
      }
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
    if (add.length || remove.length) void send({ add, remove, ...(add.length && teamId ? { teamId } : {}) });
  };

  const shareLocal = async () => {
    const res = await send({ add: localOnly });
    if (!res) return;
    const nowShared = new Set(res.repos.map((r) => r.toLowerCase()));
    update((c) => ({ repos: c.repos.filter((r) => !nowShared.has(r.toLowerCase())) }));
  };

  return (
    <div className="space-y-3">
      {teamPicker}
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
      <RepoOwners />
    </div>
  );
}

const selectCls = "h-7 rounded-md border border-line bg-canvas px-2 text-xs text-ink focus:border-wall/60 focus:outline-none";

/** Each repo's owning team, changed in place, with an "Unassigned" filter. */
export function RepoOwners() {
  const own = useRepoOwnership();
  const [unassignedOnly, setUnassignedOnly] = useState(false);
  const rows = useMemo(() => own.repos.map((repo) => ({ repo, owner: own.ownerOfRepo(repo) })), [own]);
  if (!own.teams.length || !rows.length) return null;
  const unassigned = rows.filter((r) => !r.owner).length;
  const shown = unassignedOnly ? rows.filter((r) => !r.owner) : rows;
  return (
    <div className="rounded-md border border-line">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2 text-xs">
        <span className="font-semibold text-ink">Owning team</span>
        {unassigned > 0 && <Pill tone="amber">{unassigned} {unassigned === 1 ? "repo has" : "repos have"} no team</Pill>}
        <label className="ml-auto flex cursor-pointer items-center gap-1.5 text-[11px] text-sub/80">
          <input type="checkbox" checked={unassignedOnly} onChange={(e) => setUnassignedOnly(e.target.checked)} className="accent-wall" />
          Unassigned
        </label>
      </div>
      <ul className="max-h-80 divide-y divide-line/60 overflow-y-auto">
        {shown.map(({ repo, owner }) => (
          <li key={repo} className="flex items-center gap-2 px-3 py-1.5 text-xs">
            <span className={cx("min-w-0 flex-1 truncate font-mono", !owner && "text-sub/70")}>{repo}</span>
            <select value={owner?.id ?? ""} disabled={own.busy === repoKey(repo)} aria-label={`Team that owns ${repo}`}
              onChange={(e) => void own.assign(repo, e.target.value || null)} className={selectCls}>
              <option value="">No team</option>
              {own.teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </li>
        ))}
        {!shown.length && <li className="px-3 py-2 text-[11px] text-mute">Every repo has a team.</li>}
      </ul>
      <p className="border-t border-line px-3 py-1.5 text-[11px] text-sub/70">
        A repo&apos;s team gets its PRs&apos; Slack posts and digest, ahead of the author&apos;s team.{!own.canApply && " Changes are proposed for an approver to accept."}
      </p>
    </div>
  );
}
