"use client";

import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Check, ChevronDown, Database, User, Users } from "lucide-react";
import { useScopedRepos } from "@/hooks/useGitHubData";
import { useWorkspaceConfig } from "@/hooks/useWorkspaceConfig";
import { cx } from "@/lib/format";

const item = "flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 outline-none data-[highlighted]:bg-wall/10 data-[highlighted]:text-wall";

/** Graphite's "18 repos selected" control. De-selected repos are hidden, not unfetched. */
export function RepoPicker() {
  const repos = useScopedRepos();
  const { config, update } = useWorkspaceConfig();
  const hidden = new Set(config.hiddenRepos);
  const selected = repos.filter((r) => !hidden.has(r)).length;
  const toggle = (r: string) =>
    update((c) => ({ hiddenRepos: hidden.has(r) ? c.hiddenRepos.filter((x) => x !== r) : [...c.hiddenRepos, r] }));
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button className="flex h-8 items-center gap-2 rounded-md border border-line bg-panel/70 px-3 text-xs text-sub hover:border-wall/50 hover:text-ink">
          <Database className="size-3.5" />
          {selected === repos.length ? `${repos.length} repos selected` : `${selected} of ${repos.length} repos`}
          <ChevronDown className="size-3" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" sideOffset={6} className="panel z-50 max-h-[60vh] min-w-64 overflow-y-auto p-1 text-xs elev-1">
          <div className="flex gap-3 px-2 py-1.5 text-[11px]">
            <button className="text-wall hover:underline" onClick={() => update({ hiddenRepos: [] })}>Select all</button>
            <button className="text-sub/70 hover:underline" onClick={() => update({ hiddenRepos: [...repos] })}>Clear</button>
          </div>
          <DropdownMenu.Separator className="my-1 h-px bg-line" />
          {repos.map((r) => (
            <DropdownMenu.CheckboxItem key={r} checked={!hidden.has(r)} onSelect={(e) => { e.preventDefault(); toggle(r); }} className={item}>
              <span className={cx("flex size-3.5 items-center justify-center rounded-sm border", hidden.has(r) ? "border-line" : "border-wall bg-wall/20")}>
                <DropdownMenu.ItemIndicator><Check className="size-3 text-wall" /></DropdownMenu.ItemIndicator>
              </span>
              <span className="font-mono">{r}</span>
            </DropdownMenu.CheckboxItem>
          ))}
          {!repos.length && <div className="px-2 py-2 text-mute">No repositories configured.</div>}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** "Viewing as: You / <Team>" switcher. `value` is "me" or "team:<id>". */
export function PerspectivePicker({ value, onChange, allowMe = true, meLabel = "You" }: { value: string; onChange: (v: string) => void; allowMe?: boolean; meLabel?: string }) {
  const { teams } = useWorkspaceConfig();
  const current = value.startsWith("team:") ? teams.find((t) => `team:${t.id}` === value) : null;
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button className="flex h-8 max-w-full items-center gap-2 rounded-full border border-line bg-panel px-3 text-xs text-ink hover:bg-panel-2">
          {current ? <Users className="size-3.5" /> : <User className="size-3.5" />}
          <span className="hidden text-mute sm:inline">Viewing as</span>
          <span className="font-semibold">{current?.name ?? (allowMe ? meLabel : "Select a team")}</span>
          <ChevronDown className="size-3" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content sideOffset={6} className="panel elev-1 z-50 min-w-56 p-1 text-xs">
          {allowMe && (
            <DropdownMenu.Item onSelect={() => onChange("me")} className={item}>
              <User className="size-3.5" /> {meLabel}
              {value === "me" && <Check className="ml-auto size-3.5" />}
            </DropdownMenu.Item>
          )}
          {teams.length > 0 && <DropdownMenu.Label className="px-2 pt-2 pb-1 text-[10px] font-semibold tracking-widest text-mute uppercase">Teams</DropdownMenu.Label>}
          {teams.map((t) => (
            <DropdownMenu.Item key={t.id} onSelect={() => onChange(`team:${t.id}`)} className={item}>
              <Users className="size-3.5" />
              {t.name}
              <span className="font-mono text-mute">{t.members.length}</span>
              {value === `team:${t.id}` && <Check className="ml-auto size-3.5" />}
            </DropdownMenu.Item>
          ))}
          {!teams.length && <div className="px-2 py-2 text-mute">No teams yet. Create one in Settings → Teams.</div>}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
