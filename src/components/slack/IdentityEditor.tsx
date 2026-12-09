"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { AtSign, CircleHelp, RefreshCw, Trash2, X } from "lucide-react";
import { useState } from "react";
import { IdentityConflictError, useSlackDirectory, useSlackIdentities, useSlackIdentityChange } from "@/hooks/useSlackIdentities";
import { useWorkspaceConfig } from "@/hooks/useWorkspaceConfig";
import { cx } from "@/lib/format";
import { cleanHandle, MEMBER_ID_HELP, slackIdError } from "@/lib/slackIdentity";
import { identityFor, type SlackIdentitiesPayload } from "@/lib/slackIdentityApi";
import { Avatar, Button, Tip } from "../ui/primitives";
import { useToast } from "../ui/Toast";

const input = "h-7 rounded-md border border-line bg-canvas px-2 font-mono text-xs text-ink placeholder:text-mute focus:border-wall/60 focus:outline-none";

/** Whether a row can be saved, and what to say about the ID. Pure (tested). */
export function identityRowState(current: { slackId?: string; handle?: string } | null, slackId: string, handle: string) {
  const id = slackId.trim();
  const h = cleanHandle(handle);
  const idChanged = id !== (current?.slackId ?? "");
  const handleChanged = h !== (current?.handle ?? "");
  // Blank ID with an existing one: not a change (removing is its own button).
  const idError = id ? slackIdError(id) : current ? null : handleChanged ? slackIdError("") : null;
  const changed = (idChanged && !!id) || handleChanged;
  return { valid: changed && !idError && (!!id || !!current), idError, changed };
}

const SOURCE_HELP = {
  saved: "Typed in by a person",
  directory: "Found in the Slack directory by GitHub login",
  email: "Looked up in Slack by email",
} as const;

/** Where a person's Slack ID comes from, for the label next to it. Pure (tested). */
export function identitySource(current: { source?: "directory" } | null, member?: { email?: string } | null): keyof typeof SOURCE_HELP | null {
  if (current) return current.source === "directory" ? "directory" : "saved";
  return member?.email ? "email" : null;
}

/** May the signed-in user edit `login`'s identity (remove: someone else's needs an approver)? */
export function canEditLogin(data: SlackIdentitiesPayload | undefined, login: string, remove = false): boolean {
  if (!data || data.backend === "none") return false;
  if (data.canEdit.approver || data.login?.toLowerCase() === login.toLowerCase()) return true;
  return !remove && data.canEdit.logins.includes(login.toLowerCase());
}

/**
 * One person's Slack member ID and handle. Saving writes only this identity.
 * `compact`: no avatar and login (used inside other rows).
 */
export function IdentityRow({
  login,
  workspaceId,
  workspaceName,
  compact = false,
  autoFocus = false,
  onSaved,
}: {
  login: string;
  /** The Slack workspace this ID is for (a team's own app's). Default: the server bot's. */
  workspaceId?: string;
  /** Shown before the inputs when set (several workspaces in one list). */
  workspaceName?: string;
  compact?: boolean;
  autoFocus?: boolean;
  onSaved?: () => void;
}) {
  const ids = useSlackIdentities();
  const change = useSlackIdentityChange();
  const toast = useToast();
  const { config } = useWorkspaceConfig();
  const current = identityFor(ids.data, login, workspaceId);
  const source = identitySource(current, config.slackMembers?.[login] ?? config.slackMembers?.[login.toLowerCase()]);
  const ws = workspaceId && workspaceId !== "default" ? { workspaceId } : {};
  const [slackId, setSlackId] = useState<string | null>(null);
  const [handle, setHandle] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const idValue = slackId ?? current?.slackId ?? "";
  const handleValue = handle ?? current?.handle ?? "";
  const s = identityRowState(current, idValue, handleValue);
  const editable = canEditLogin(ids.data, login);
  const removable = !!current && canEditLogin(ids.data, login, true);
  const busy = change.isPending && change.variables && "login" in change.variables && change.variables.login === login;

  const reset = () => {
    setSlackId(null);
    setHandle(null);
  };
  const run = (body: Parameters<typeof change.mutate>[0], done: string) => {
    setError(null);
    change.mutate(body, {
      onSuccess: () => {
        reset();
        toast({ tone: "ok", title: done });
        onSaved?.();
      },
      onError: (e) =>
        setError(e instanceof IdentityConflictError ? "Someone else changed Slack IDs just now. The list was reloaded: check this one and save again." : e.message),
    });
  };
  const save = () => {
    if (!s.valid || !ids.data) return;
    const id = idValue.trim();
    run(
      { login, ...ws, ...(id && id !== current?.slackId ? { slackId: id } : {}), ...(cleanHandle(handleValue) !== (current?.handle ?? "") ? { handle: cleanHandle(handleValue) } : {}), baseRev: ids.data.rev },
      `Saved ${ids.data.login?.toLowerCase() === login.toLowerCase() ? "your" : `${login}'s`} Slack ID`,
    );
  };

  return (
    <div className="py-1.5" data-identity-row={login}>
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={cx("size-2 shrink-0 rounded-full", current ? "bg-iso" : "bg-clu")}
          role="img"
          aria-label={current ? "Has a Slack ID" : "No Slack ID: won't be tagged"}
          title={current ? "Has a Slack ID" : "No Slack ID: won't be tagged"}
        />
        {workspaceName && <span className="w-24 truncate text-[11px] text-sub/80" title={`Slack workspace: ${workspaceName}`}>{workspaceName}</span>}
        {!compact && (
          <span className="flex w-36 min-w-0 items-center gap-1.5 font-mono text-xs">
            <Avatar login={login} size={16} />
            <span className="truncate">{login}</span>
          </span>
        )}
        <input
          value={idValue}
          onChange={(e) => setSlackId(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && save()}
          disabled={!editable || !!busy}
          placeholder="U012ABCDEF"
          aria-label={`Slack member ID for ${login}`}
          aria-invalid={!!s.idError}
          autoFocus={autoFocus}
          className={cx(input, "w-36", s.idError && "border-fail/60")}
        />
        <input
          value={handleValue}
          onChange={(e) => setHandle(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && save()}
          disabled={!editable || !!busy}
          placeholder="@handle (optional)"
          aria-label={`Slack handle for ${login}`}
          className={cx(input, "w-36")}
        />
        <Tip label={MEMBER_ID_HELP}>
          <span className="text-mute" aria-label={MEMBER_ID_HELP} tabIndex={0}>
            <CircleHelp className="size-3.5" />
          </span>
        </Tip>
        {editable && (
          <Button type="button" size="xs" tone="cyan" disabled={!s.valid || !!busy} onClick={save}>
            {busy ? "Saving…" : "Save"}
          </Button>
        )}
        {s.changed && editable && (
          <Button type="button" size="xs" onClick={reset}>
            Undo
          </Button>
        )}
        {removable && !s.changed && (
          <button
            type="button"
            className="text-mute hover:text-fail"
            aria-label={`Remove ${login}'s Slack ID`}
            title="Remove Slack ID"
            onClick={() => ids.data && window.confirm(`Remove ${login}'s Slack ID? They won't be tagged anymore.`) && run({ login, remove: true, ...ws, baseRev: ids.data.rev }, `Removed ${login}'s Slack ID`)}
          >
            <Trash2 className="size-3.5" />
          </button>
        )}
        {source && (
          <span className="rounded border border-line px-1 text-[10px] text-sub" title={SOURCE_HELP[source]}>
            {source}
          </span>
        )}
        {!editable && ids.data && ids.data.backend !== "none" && <span className="text-[11px] text-mute">Only {login}, a teammate or an approver can set this</span>}
      </div>
      {(s.idError || error) && <p className={cx("mt-1 text-[11px]", error ? "text-fail" : "text-clu", !compact && "sm:pl-[168px]")}>{error ?? s.idError}</p>}
    </div>
  );
}

/**
 * For someone on several teams: which one gets their PRs' Slack posts when no team
 * owns the repo. Stored with their Slack identity (same edit rules). Hidden otherwise.
 */
export function PrimaryTeamSelect({ login }: { login: string }) {
  const ids = useSlackIdentities();
  const change = useSlackIdentityChange();
  const { teams } = useWorkspaceConfig();
  const toast = useToast();
  const l = login.toLowerCase();
  const mine = teams.filter((t) => t.id !== "demo-open-source" && t.members.some((m) => m.toLowerCase() === l));
  if (mine.length < 2 || !ids.data || ids.data.backend === "none") return null;
  const current = ids.data.primaryTeams?.[l] ?? "";
  const editable = canEditLogin(ids.data, login);
  return (
    <label className="flex flex-wrap items-center gap-2 pb-1.5 text-[11px] text-sub/80 sm:pl-[168px]">
      Primary team
      <select
        value={current}
        disabled={!editable || change.isPending}
        aria-label={`${login}'s primary team`}
        onChange={(e) =>
          change.mutate(
            { login, primaryTeamId: e.target.value || null, baseRev: ids.data!.rev },
            {
              onSuccess: () => toast({ tone: "ok", title: e.target.value ? `${login}'s primary team: ${mine.find((t) => t.id === e.target.value)?.name}` : `${login} has no primary team` }),
              onError: (err) => toast({ tone: "warn", title: "Couldn't save the primary team", body: err.message }),
            },
          )
        }
        className={cx(input, "w-auto font-sans")}
      >
        <option value="">First team with a Slack destination</option>
        {mine.map((t) => (
          <option key={t.id} value={t.id}>{t.name}</option>
        ))}
      </select>
      <span className="text-mute">On {mine.length} teams: used when no team owns the PR&apos;s repo.</span>
    </label>
  );
}

/**
 * "3 of 9 members have no Slack ID, so they won't be tagged." plus a row per member.
 * `workspace`: the team's Slack workspace (its own app's), where these IDs apply.
 */
export function MemberIdentities({ members, workspace, teamId: teamIdForWorkspace }: { members: string[]; workspace?: { id: string; name: string } | null; teamId?: string }) {
  const ids = useSlackIdentities();
  if (!ids.data) return null;
  if (ids.data.backend === "none") {
    return <p className="text-[11px] text-mute">Slack IDs are kept in this browser only (no shared store): see Slack identity mapping below.</p>;
  }
  const wsId = workspace?.id;
  const missing = members.filter((m) => !identityFor(ids.data, m, wsId));
  return (
    <div>
      {missing.length > 0 && (
        <div className="mb-2 rounded-md border border-clu/40 bg-clu/5 px-3 py-1.5 text-[11px] text-clu">
          {missing.length} of {members.length} members have no Slack ID. Jetwall looks them up in the Slack directory by GitHub login; anyone it can&apos;t
          find gets a plain @mention.
        </div>
      )}
      <DirectoryStatusLine teamId={workspace && workspace.id !== ids.data.serverWorkspace?.id ? teamIdForWorkspace : undefined} />
      <div className="divide-y divide-line/50">
        {members.map((m) => (
          <div key={m}>
            <IdentityRow login={m} workspaceId={wsId} />
            <PrimaryTeamSelect login={m} />
          </div>
        ))}
      </div>
      <p className="mt-1 text-[11px] text-mute">
        {MEMBER_ID_HELP}.{" "}
        {workspace && workspace.id !== ids.data.serverWorkspace?.id
          ? `IDs here are for the ${workspace.name} workspace (this team's Slack app). Without one, the app looks people up by email.`
          : "One ID per person per Slack workspace, shared by every team in it."}
      </p>
    </div>
  );
}

/** Pure (tested): what the directory status line says. */
export function directoryStatusText(d: { state: string; scanned: number; matched: number; error?: string; disabledUntil?: string; builtAt?: string }): string {
  if (d.state === "disabled") return `Slack directory lookups are off until ${new Date(d.disabledUntil ?? "").toLocaleTimeString()}: ${d.error ?? "Slack refused"}`;
  if (d.state === "loading") return `Loading the Slack directory… ${d.scanned.toLocaleString()} people scanned`;
  if (d.state === "ready") return `Slack directory loaded: ${d.scanned.toLocaleString()} scanned, ${d.matched.toLocaleString()} matched${d.error ? ` (last refresh failed: ${d.error})` : ""}`;
  return d.error ? `Slack directory: ${d.error}` : "Slack directory: loads the first time someone without a Slack ID is nudged";
}

/** The Slack directory's status, with an approver's refresh button. */
function DirectoryStatusLine({ teamId }: { teamId?: string }) {
  const { status, refresh } = useSlackDirectory(teamId);
  const d = status.data;
  if (!d?.workspace) return null;
  return (
    <div className="mb-2 flex flex-wrap items-center gap-2 text-[11px] text-sub" data-directory-status={d.state}>
      <span className={cx(d.state === "disabled" && "text-fail")}>{directoryStatusText(d)}</span>
      {d.canRefresh && (
        <Button type="button" size="xs" disabled={refresh.isPending || d.state === "loading"} onClick={() => refresh.mutate()}>
          <RefreshCw className={cx("size-3", d.state === "loading" && "animate-spin")} /> Refresh Slack directory
        </Button>
      )}
      {refresh.error && <span className="text-clu">{refresh.error.message}</span>}
    </div>
  );
}

/** Nav rail button: the signed-in user sets their own Slack ID. */
export function MySlackId() {
  const ids = useSlackIdentities();
  const { teams } = useWorkspaceConfig();
  const [open, setOpen] = useState(false);
  const login = ids.data?.login;
  if (!login || !ids.data || ids.data.backend === "none") return null;
  const mine = identityFor(ids.data, login);
  // One row per Slack workspace among my teams' own apps, plus the server's.
  const workspaces = new Map<string, string>();
  if (ids.data.serverWorkspace) workspaces.set(ids.data.serverWorkspace.id, ids.data.serverWorkspace.name);
  for (const t of teams) if (t.slackWorkspace && t.members.some((m) => m.toLowerCase() === login.toLowerCase())) workspaces.set(t.slackWorkspace.id, t.slackWorkspace.name);
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Tip side="right" label={mine ? `My Slack ID: ${mine.handle ? `@${mine.handle}` : mine.slackId}` : "My Slack ID: not set, so you won't be tagged"}>
        <Dialog.Trigger asChild>
          <button className="relative rounded-md p-2 text-mute hover:bg-panel hover:text-wall" aria-label="My Slack ID">
            <AtSign className="size-[18px]" />
            {!mine && <span className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-clu" />}
          </button>
        </Dialog.Trigger>
      </Tip>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-scrim" />
        <Dialog.Content className="panel fixed top-[16vh] left-1/2 z-50 w-[min(560px,calc(100vw-32px))] -translate-x-1/2 p-4 elev-1 focus:outline-none">
          <div className="mb-2 flex items-start gap-2">
            <div>
              <Dialog.Title className="text-sm font-semibold">My Slack ID</Dialog.Title>
              <Dialog.Description className="text-xs text-sub/70">
                So nudges and digests tag you ({login}) in Slack. {MEMBER_ID_HELP}.
              </Dialog.Description>
            </div>
            <Dialog.Close className="ml-auto text-mute hover:text-ink" aria-label="Close">
              <X className="size-4" />
            </Dialog.Close>
          </div>
          {workspaces.size > 1 ? (
            [...workspaces].map(([id, name], i) => <IdentityRow key={id} login={login} workspaceId={id} workspaceName={name} compact autoFocus={i === 0} />)
          ) : (
            <IdentityRow login={login} workspaceId={[...workspaces.keys()][0]} autoFocus onSaved={() => setOpen(false)} />
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * The old per-browser map, read-only once there's a shared store, with a one-click
 * import. Only logins on some team are sent; the server validates every entry.
 */
export function LocalMapImport() {
  const { config, teams } = useWorkspaceConfig();
  const ids = useSlackIdentities();
  const change = useSlackIdentityChange();
  const toast = useToast();
  const entries = Object.entries(config.slackMembers);
  const onTeam = new Set(teams.flatMap((t) => t.members.map((m) => m.toLowerCase())));
  const status = (login: string, m: { slackId?: string; email?: string }) => {
    const shared = identityFor(ids.data, login);
    if (!onTeam.has(login.toLowerCase())) return { send: false, text: "not on any team" };
    if (!m.slackId) return { send: false, text: "email only: needs a member ID" };
    if (shared?.slackId === m.slackId) return { send: false, text: "already shared" };
    return { send: true, text: shared ? "will replace the shared ID" : "will be imported" };
  };
  const sendable = entries.filter(([l, m]) => status(l, m).send);

  if (!entries.length) {
    return <p className="text-[11px] text-mute">Slack IDs are shared now: set them in Settings → Teams, or your own with the @ button in the sidebar.</p>;
  }
  return (
    <div>
      <p className="mb-2 text-[11px] text-sub/80">
        <span className="font-semibold text-ink">Local (this browser only).</span> Nudges and digests now use the shared Slack IDs from Settings → Teams first; this map is only a fallback. Import it so everyone&apos;s posts tag these people.
      </p>
      <table className="w-full text-xs">
        <tbody>
          {entries.map(([l, m]) => (
            <tr key={l} className="border-t border-line/50">
              <td className="py-1.5 font-mono">{l}</td>
              <td className="py-1.5 font-mono text-sub/80">{m.slackId ?? m.email}</td>
              <td className="py-1.5 text-right text-[11px] text-mute">{status(l, m).text}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <Button
        className="mt-2"
        tone="cyan"
        disabled={!sendable.length || change.isPending || !ids.data}
        onClick={() =>
          ids.data &&
          change.mutate(
            { import: sendable.map(([login, m]) => ({ login, slackId: m.slackId })), baseRev: ids.data.rev },
            {
              onSuccess: (r) => {
                const res = r as { imported?: string[]; rejected?: { login: string; reason: string }[] };
                toast({
                  tone: res.rejected?.length ? "warn" : "ok",
                  title: `Imported ${res.imported?.length ?? 0} Slack ID(s)`,
                  body: res.rejected?.length ? res.rejected.map((x) => `${x.login}: ${x.reason}`).join("\n") : undefined,
                });
              },
              onError: (e) => toast({ tone: "warn", title: "Import failed", body: e instanceof IdentityConflictError ? "Someone changed Slack IDs just now. Try again." : e.message }),
            },
          )
        }
      >
        Import into shared team store ({sendable.length})
      </Button>
    </div>
  );
}
