"use client";

import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Check, Monitor, Palette } from "lucide-react";
import { useTheme } from "@/hooks/useTheme";
import { cx } from "@/lib/format";
import { THEMES, type ThemeMeta } from "@/lib/theme";

function Swatch({ t, className }: { t: ThemeMeta; className?: string }) {
  const [canvas, panel, primary, ok, warn, bad] = t.swatch;
  return (
    <span className={cx("flex overflow-hidden rounded-md border border-line", className)} style={{ background: canvas }} aria-hidden>
      <span className="m-1.5 flex flex-1 flex-col justify-between rounded p-1.5" style={{ background: panel }}>
        <span className="h-1.5 w-2/3 rounded-full" style={{ background: primary }} />
        <span className="flex gap-1">
          {[ok, warn, bad].map((c) => <span key={c} className="size-2 rounded-full" style={{ background: c }} />)}
        </span>
      </span>
    </span>
  );
}

/** Full picker for Settings → Appearance. */
export function ThemePicker() {
  const { theme, setTheme } = useTheme();
  return (
    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3" role="radiogroup" aria-label="Theme">
      {THEMES.map((t) => (
        <button
          key={t.id}
          role="radio"
          aria-checked={theme === t.id}
          onClick={() => setTheme(t.id)}
          className={cx(
            "flex items-center gap-3 rounded-shape border p-2 text-left transition",
            theme === t.id ? "border-wall bg-wall/10" : "border-line hover:bg-panel-2",
          )}
        >
          <Swatch t={t} className="h-12 w-16 shrink-0" />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5 text-[13px] font-medium text-ink">
              {t.label} {theme === t.id && <Check className="size-3.5 text-wall" />}
            </span>
            <span className="block text-[11px] text-mute">{t.hint}</span>
          </span>
        </button>
      ))}
      <button
        role="radio"
        aria-checked={theme === "system"}
        onClick={() => setTheme("system")}
        className={cx(
          "flex items-center gap-3 rounded-shape border p-2 text-left transition",
          theme === "system" ? "border-wall bg-wall/10" : "border-line hover:bg-panel-2",
        )}
      >
        <span className="flex h-12 w-16 shrink-0 items-center justify-center rounded-md border border-line bg-panel-2 text-sub"><Monitor className="size-5" /></span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5 text-[13px] font-medium text-ink">
            Match system {theme === "system" && <Check className="size-3.5 text-wall" />}
          </span>
          <span className="block text-[11px] text-mute">Follows your OS light/dark setting, colorblind-safe.</span>
        </span>
      </button>
    </div>
  );
}

/** Compact switcher for the nav rail. */
export function ThemeMenu() {
  const { theme, setTheme } = useTheme();
  const item = "flex cursor-pointer items-center gap-2 rounded-shape-sm px-2 py-1.5 outline-none data-[highlighted]:bg-wall/10";
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button className="rounded-full p-2 text-mute hover:bg-panel-2 hover:text-ink" aria-label="Theme" title="Theme">
          <Palette className="size-[18px]" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content side="right" align="end" sideOffset={8} className="panel elev-1 z-50 min-w-72 p-1 text-xs text-ink">
          <DropdownMenu.Label className="px-2 pt-1.5 pb-1 text-[10px] font-semibold tracking-widest text-mute uppercase">Theme</DropdownMenu.Label>
          {THEMES.map((t) => (
            <DropdownMenu.Item key={t.id} onSelect={() => setTheme(t.id)} className={item}>
              <Swatch t={t} className="h-6 w-8 shrink-0 [&>span]:m-0.5 [&>span]:p-0.5" />
              <span className="flex-1">{t.label}</span>
              {theme === t.id && <Check className="size-3.5 text-wall" />}
            </DropdownMenu.Item>
          ))}
          <DropdownMenu.Separator className="my-1 h-px bg-line" />
          <DropdownMenu.Item onSelect={() => setTheme("system")} className={item}>
            <Monitor className="mx-2 size-4 text-sub" />
            <span className="flex-1">Match system</span>
            {theme === "system" && <Check className="size-3.5 text-wall" />}
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
