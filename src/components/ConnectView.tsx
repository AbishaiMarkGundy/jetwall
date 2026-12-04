"use client";

import { Check, Copy, Loader2 } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { signIn } from "next-auth/react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { cx } from "@/lib/format";
import { Avatar, Button, GithubIcon } from "./ui/primitives";
import { withBase } from "@/lib/basePath";

type Os = "mac" | "linux" | "windows";
type Reason = "malformed" | "invalid" | "missing_scopes" | "unavailable";
type State =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "confirm"; login: string; avatarUrl: string | null }
  | { kind: "signing"; login: string; avatarUrl: string | null }
  | { kind: "error"; reason: Reason; missing?: string[] };

const OS_LABEL: Record<Os, string> = { mac: "macOS", linux: "Linux", windows: "Windows (PowerShell)" };

/** Same rule as /signin: only same-origin relative paths. */
function safePath(p: string | null) {
  return p && p.startsWith("/") && !p.startsWith("//") && !p.startsWith("/\\") ? p : "/inbox";
}

const noSubscribe = () => () => {};
const useClientValue = <T,>(read: () => T, server: T) => useSyncExternalStore(noSubscribe, read, () => server);

function detectOs(): Os {
  const ua = navigator.userAgent;
  if (/Windows/i.test(ua)) return "windows";
  if (/Mac/i.test(ua)) return "mac";
  return "linux";
}

function command(os: Os, url: string) {
  const target = `${url}#token=$(gh auth token)`;
  if (os === "mac") return `open "${target}"`;
  if (os === "linux") return `xdg-open "${target}"`;
  return `Start-Process "${target}"`;
}

function errorCopy(reason: Reason, missing?: string[]): { title: string; body: string; fix?: string } {
  switch (reason) {
    case "malformed":
      return { title: "That doesn't look like a GitHub token", body: "Sign gh in again, then rerun the command below.", fix: "gh auth login" };
    case "invalid":
      return { title: "GitHub rejected that token", body: "It may have expired or been revoked. Sign gh in again, then rerun the command below.", fix: "gh auth login" };
    case "missing_scopes":
      return {
        title: "Your gh token is missing scopes",
        body: `jetwall needs ${(missing ?? []).join(" and ")}. Add them, then rerun the command below.`,
        fix: `gh auth refresh -h github.com -s ${(missing ?? []).join(",")}`,
      };
    default:
      return { title: "Couldn't reach GitHub", body: "Try again in a moment." };
  }
}

function CopyLine({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-stretch gap-2">
      <code className="min-w-0 flex-1 overflow-x-auto rounded-shape-sm border border-line bg-canvas px-3 py-2 text-left font-mono text-[12px] whitespace-nowrap text-ink">{text}</code>
      <Button
        tone="cyan"
        className="h-auto shrink-0"
        aria-label="Copy command"
        onClick={() => {
          void navigator.clipboard.writeText(text).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          });
        }}
      >
        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

/**
 * "Connect with gh": the user's terminal opens this page with their own
 * `gh auth token` in the URL fragment (never sent to any server). We wipe it
 * from the address bar and history at once, keep it only in memory, check it
 * with GitHub, and sign in only after an explicit "Continue as @login".
 */
export function ConnectView() {
  const params = useSearchParams();
  const callbackUrl = safePath(params.get("callbackUrl"));
  const tokenRef = useRef<string | null>(null);
  const [state, setState] = useState<State>({ kind: "idle" });
  const [chosenOs, setChosenOs] = useState<Os | null>(null);

  const origin = useClientValue(() => window.location.origin, "");
  const detectedOs = useClientValue(detectOs, "mac");
  const os = chosenOs ?? detectedOs;
  const url = `${origin}${withBase("/connect")}${callbackUrl === "/inbox" ? "" : `?callbackUrl=${encodeURIComponent(callbackUrl)}`}`;

  const preview = async () => {
    setState({ kind: "checking" });
    try {
      const res = await fetch(withBase("/api/connect/preview"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: tokenRef.current }),
      });
      const data = (await res.json().catch(() => null)) as
        | { ok: true; login: string; avatarUrl: string | null }
        | { ok: false; reason: Reason | "forbidden"; missing?: string[] }
        | null;
      if (data?.ok) setState({ kind: "confirm", login: data.login, avatarUrl: data.avatarUrl });
      else if (data && data.reason !== "forbidden") setState({ kind: "error", reason: data.reason, missing: data.missing });
      else setState({ kind: "error", reason: "unavailable" });
    } catch {
      setState({ kind: "error", reason: "unavailable" });
    }
  };

  useEffect(() => {
    if (tokenRef.current) return; // dev StrictMode re-runs effects; the hash is already gone
    const token = new URLSearchParams(window.location.hash.slice(1)).get("token");
    if (!token) return;
    window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    tokenRef.current = token;
    void preview(); // eslint-disable-line react-hooks/set-state-in-effect
  }, []);

  const reset = () => {
    tokenRef.current = null;
    setState({ kind: "idle" });
  };

  const confirm = async () => {
    if (state.kind !== "confirm" || !tokenRef.current) return;
    setState({ kind: "signing", login: state.login, avatarUrl: state.avatarUrl });
    const res = await signIn("gh-token", { token: tokenRef.current, redirect: false }).catch(() => null);
    tokenRef.current = null;
    if (!res || res.error) setState({ kind: "error", reason: "invalid" });
    else window.location.assign(withBase(callbackUrl));
  };

  return (
    <div className="flex min-h-[70vh] items-center justify-center p-4 sm:p-6">
      <div className="panel w-full max-w-xl space-y-4 p-5 sm:p-6">
        <div className="flex items-center gap-2">
          <GithubIcon className="size-5 text-wall" />
          <h1 className="text-lg font-semibold">Connect with gh</h1>
        </div>

        {state.kind === "checking" && (
          <p className="flex items-center gap-2 text-sm text-sub">
            <Loader2 className="size-4 animate-spin" /> Checking your token with GitHub…
          </p>
        )}

        {(state.kind === "confirm" || state.kind === "signing") && (
          <div className="space-y-4 text-center">
            <Avatar login={state.login} url={state.avatarUrl ?? undefined} size={56} className="mx-auto" />
            <p className="text-sm">
              Continue as <b>@{state.login}</b>?
            </p>
            <div className="flex justify-center gap-2">
              <Button tone="cyan" onClick={() => void confirm()} disabled={state.kind === "signing"}>
                {state.kind === "signing" ? <Loader2 className="size-3.5 animate-spin" /> : <GithubIcon className="size-3.5" />}
                Continue as @{state.login}
              </Button>
              <Button onClick={reset} disabled={state.kind === "signing"}>Not me</Button>
            </div>
          </div>
        )}

        {state.kind === "error" && (() => {
          const e = errorCopy(state.reason, state.missing);
          return (
            <div role="alert" className="space-y-2 rounded-shape-sm border border-fail/40 bg-fail/5 p-3 text-sm">
              <div className="font-medium text-fail">{e.title}</div>
              <p className="text-xs text-sub">{e.body}</p>
              {e.fix && <CopyLine text={e.fix} />}
              {state.reason === "unavailable" && (
                <Button tone="cyan" onClick={() => void preview()}>Try again</Button>
              )}
            </div>
          );
        })()}

        {(state.kind === "idle" || state.kind === "error") && (
          <div className="space-y-3">
            <p className="text-sm text-sub">
              Sign in with the GitHub CLI you already use. Run this in a terminal where <code className="text-wall">gh</code> is signed in:
            </p>
            <div role="tablist" aria-label="Operating system" className="flex flex-wrap gap-1">
              {(Object.keys(OS_LABEL) as Os[]).map((o) => (
                <button
                  key={o}
                  role="tab"
                  aria-selected={os === o}
                  onClick={() => setChosenOs(o)}
                  className={cx("rounded-full border px-3 py-1 text-xs", os === o ? "border-wall/60 bg-wall/10 text-ink" : "border-line text-sub hover:text-ink")}
                >
                  {OS_LABEL[o]}
                </button>
              ))}
            </div>
            {origin ? <CopyLine text={command(os, url)} /> : <div className="h-9 rounded-shape-sm border border-line bg-canvas" />}
            <ul className="list-disc space-y-1 pl-5 text-[11.5px] text-sub/80">
              <li>Your token travels after the <code>#</code>, which browsers never send to servers, and this page removes it from your history right away.</li>
              <li>jetwall needs the <code>repo</code> and <code>read:org</code> scopes, which <code>gh</code> has by default.</li>
              <li>If your organization&apos;s repos are missing, authorize <code>gh</code> for the org&apos;s SSO on GitHub (Settings → Applications).</li>
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
