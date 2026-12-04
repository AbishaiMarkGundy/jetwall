"use client";

import * as RTooltip from "@radix-ui/react-tooltip";
import { Check, X } from "lucide-react";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cx } from "@/lib/format";
import type { CiState } from "@/lib/types";

export function Avatar({ login, url, size = 20, className }: { login: string; url?: string; size?: number; className?: string }) {
  if (url) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={url} alt={login} width={size} height={size} className={cx("shrink-0 rounded-full ring-1 ring-line", className)} />;
  }
  // Deterministic hue from the login so initials avatars stay stable.
  const hue = [...login].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7);
  // MD3 tonal avatar; light-dark() follows the active theme's color-scheme.
  return (
    <span
      title={login}
      style={{
        width: size,
        height: size,
        fontSize: size * 0.42,
        background: `light-dark(hsl(${hue} 70% 88%), hsl(${hue} 35% 26%))`,
        color: `light-dark(hsl(${hue} 65% 24%), hsl(${hue} 85% 84%))`,
      }}
      className={cx("inline-flex shrink-0 items-center justify-center rounded-full font-mono font-semibold uppercase ring-1 ring-canvas", className)}
    >
      {login.slice(0, 2)}
    </span>
  );
}

export function Tip({ label, children, side = "top" }: { label: ReactNode; children: ReactNode; side?: "top" | "bottom" | "left" | "right" }) {
  return (
    <RTooltip.Root>
      <RTooltip.Trigger asChild>{children}</RTooltip.Trigger>
      <RTooltip.Portal>
        <RTooltip.Content side={side} sideOffset={6} className="z-[70] rounded border border-line bg-panel-2 px-2 py-1 text-[11px] text-ink elev-1">
          {label}
        </RTooltip.Content>
      </RTooltip.Portal>
    </RTooltip.Root>
  );
}

// Small solid badges: thin outline circles turn scratchy at 12-14px.
type CiMeta = { kind: "glyph"; icon: typeof Check; tone: string; label: string } | { kind: "dot"; tone: string; pulse?: boolean; label: string };
const CI_META: Record<string, CiMeta> = {
  SUCCESS: { kind: "glyph", icon: Check, tone: "bg-iso/20 text-iso", label: "CI passing" },
  FAILURE: { kind: "glyph", icon: X, tone: "bg-fail/20 text-fail", label: "CI failing" },
  ERROR: { kind: "glyph", icon: X, tone: "bg-fail/20 text-fail", label: "CI errored" },
  PENDING: { kind: "dot", tone: "bg-clu", pulse: true, label: "CI running" },
  EXPECTED: { kind: "dot", tone: "bg-clu/70", label: "CI expected" },
  NONE: { kind: "dot", tone: "bg-mute/40", label: "No checks" },
};

export function CiIcon({ state, className }: { state: CiState; className?: string }) {
  const m = CI_META[state ?? "NONE"];
  return (
    <Tip label={m.label}>
      <span className={cx("inline-flex size-3.5 shrink-0 items-center justify-center rounded-full", m.kind === "glyph" && m.tone, className)} aria-label={m.label} role="img">
        {m.kind === "glyph" ? (
          <m.icon className="size-[72%]" strokeWidth={3.25} aria-hidden />
        ) : (
          <span className={cx("size-[45%] rounded-full", m.tone, m.pulse && "animate-pulse")} aria-hidden />
        )}
      </span>
    </Tip>
  );
}

export function DiffStat({ add, del, bar = true }: { add: number; del: number; bar?: boolean }) {
  const total = add + del || 1;
  const blocks = 5;
  const green = Math.round((add / total) * blocks);
  return (
    <span className="inline-flex items-center gap-1.5 font-mono text-[11px] tabular-nums">
      <span className="text-iso">+{add}</span>
      <span className="text-mute">/</span>
      <span className="text-fail/90">-{del}</span>
      {bar && (
        <span className="ml-0.5 inline-flex gap-px" aria-hidden>
          {Array.from({ length: blocks }, (_, i) => (
            <span key={i} className={cx("h-2 w-1 rounded-[1px]", i < green ? "bg-iso" : "bg-fail/70")} />
          ))}
        </span>
      )}
    </span>
  );
}

export function Pill({ children, tone = "slate", className }: { children: ReactNode; tone?: "cyan" | "amber" | "emerald" | "slate" | "red"; className?: string }) {
  const tones = {
    cyan: "border-wall/40 text-wall bg-wall/5",
    amber: "border-clu/40 text-clu bg-clu/5",
    emerald: "border-iso/40 text-iso bg-iso/5",
    red: "border-fail/40 text-fail bg-fail/5",
    slate: "border-line text-sub/80 bg-panel",
  };
  return <span className={cx("jw-pill inline-flex items-center gap-1 rounded border px-1.5 py-px font-mono text-[10.5px] whitespace-nowrap", tones[tone], className)}>{children}</span>;
}

export function Button({
  tone = "ghost",
  size = "sm",
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { tone?: "ghost" | "cyan" | "amber" | "emerald" | "danger"; size?: "xs" | "sm" }) {
  const tones = {
    ghost: "border-line text-sub hover:border-wall/50 hover:text-ink",
    cyan: "border-wall/50 text-wall hover:bg-wall/10",
    amber: "border-clu/50 text-clu hover:bg-clu/10",
    emerald: "border-iso/50 text-iso hover:bg-iso/10",
    danger: "border-fail/50 text-fail hover:bg-fail/10",
  };
  return (
    <button
      {...props}
      data-tone={tone}
      className={cx(
        "jw-btn inline-flex items-center gap-1.5 rounded border bg-panel/60 font-medium transition disabled:pointer-events-none disabled:opacity-40",
        size === "xs" ? "h-6 px-2 text-[11px]" : "h-7 px-2.5 text-xs",
        tones[tone],
        className,
      )}
    />
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="kbd">{children}</kbd>;
}

export function EmptyState({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="panel flex flex-col items-center gap-2 px-6 py-10 text-center">
      {icon && <div className="text-wall">{icon}</div>}
      <div className="text-sm font-medium text-ink">{title}</div>
      {children && <div className="max-w-md text-xs text-sub/70">{children}</div>}
    </div>
  );
}

/** GitHub mark (lucide no longer ships brand icons). */
export function GithubIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden className={className}>
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}
