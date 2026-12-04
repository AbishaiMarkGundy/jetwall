"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { DEFAULT_CONFIG, parseConfig, redactConfig, type Team, type WorkspaceConfig } from "@/lib/config";
import { DEMO_TEAMS } from "@/lib/demo";

const CONFIG_KEY = "jetwall:config:v1";
const NUDGE_LOG_KEY = "jetwall:nudge-log:v1";

/** Storage keys are scoped per GitHub login, so two people who sign in on the
 * same browser (e.g. a shared machine) never see each other's workspace. */
const scoped = (key: string, login: string | null) => (login ? `${key}:${login.toLowerCase()}` : key);

/** First visit with no saved workspace: the team's server defaults if any,
 * otherwise (signed in) the repos this user is actually involved in. */
async function seedConfig(login: string | null): Promise<{ config: WorkspaceConfig; fromServer: boolean } | null> {
  const server = await fetch("/api/config").then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (server?.config) return { config: parseConfig(server.config), fromServer: true };
  if (!login) return null;
  const mine = await fetch("/api/github/my-repos").then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (Array.isArray(mine?.repos) && mine.repos.length) return { config: parseConfig({ demoMode: false, repos: mine.repos }), fromServer: false };
  return { config: parseConfig({ demoMode: false }), fromServer: false };
}

interface Ctx {
  config: WorkspaceConfig;
  hydrated: boolean;
  update: (patch: Partial<WorkspaceConfig> | ((c: WorkspaceConfig) => Partial<WorkspaceConfig>)) => void;
  replace: (next: unknown) => void;
  exportJson: () => string;
  /** Teams to show: the configured teams, or the demo teams in Demo Mode. */
  teams: Team[];
  /** True when the workspace was seeded from the server's team defaults. */
  fromServer: boolean;
  /** Manual-nudge cooldowns (stateless dedup, per browser). */
  nudgeLog: Record<string, number>;
  recordNudge: (key: string) => void;
}

const WorkspaceContext = createContext<Ctx | null>(null);

function read<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function WorkspaceConfigProvider({ children }: { children: ReactNode }) {
  const [config, setConfig] = useState<WorkspaceConfig>(DEFAULT_CONFIG);
  const [nudgeLog, setNudgeLog] = useState<Record<string, number>>({});
  const [hydrated, setHydrated] = useState(false);
  const [fromServer, setFromServer] = useState(false);

  const keys = useRef({ config: CONFIG_KEY, nudges: NUDGE_LOG_KEY });

  useEffect(() => {
    let cancelled = false;
    // localStorage is only readable after mount; render defaults until then.
    (async () => {
      const me = await fetch("/api/me").then((r) => (r.ok ? r.json() : null)).catch(() => null);
      const login: string | null = me?.signedIn && typeof me.login === "string" ? me.login : null;
      keys.current = { config: scoped(CONFIG_KEY, login), nudges: scoped(NUDGE_LOG_KEY, login) };
      if (login) {
        // One-time move of a pre-sign-in workspace into this user's slot.
        for (const [from, to] of [[CONFIG_KEY, keys.current.config], [NUDGE_LOG_KEY, keys.current.nudges]]) {
          const legacy = window.localStorage.getItem(from);
          if (legacy && !window.localStorage.getItem(to)) window.localStorage.setItem(to, legacy);
          window.localStorage.removeItem(from);
        }
      }
      if (cancelled) return;
      const week = Date.now() - 7 * 86_400_000;
      setNudgeLog(Object.fromEntries(Object.entries(read<Record<string, number>>(keys.current.nudges, {})).filter(([, t]) => t > week)));
      if (window.localStorage.getItem(keys.current.config)) {
        setConfig(parseConfig(read(keys.current.config, DEFAULT_CONFIG)));
      } else {
        const seeded = await seedConfig(login);
        if (cancelled) return;
        if (seeded) {
          setConfig(seeded.config);
          setFromServer(seeded.fromServer);
          window.localStorage.setItem(keys.current.config, JSON.stringify(seeded.config));
        }
      }
      setHydrated(true);
    })();
    const onStorage = (e: StorageEvent) => {
      if (e.key === keys.current.config) setConfig(parseConfig(read(keys.current.config, DEFAULT_CONFIG)));
    };
    window.addEventListener("storage", onStorage);
    return () => {
      cancelled = true;
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const persist = useCallback((next: WorkspaceConfig) => {
    window.localStorage.setItem(keys.current.config, JSON.stringify(next));
    return next;
  }, []);

  const update = useCallback<Ctx["update"]>(
    (patch) => setConfig((c) => persist(parseConfig({ ...c, ...(typeof patch === "function" ? patch(c) : patch) }))),
    [persist],
  );
  const replace = useCallback((next: unknown) => setConfig(persist(parseConfig(next))), [persist]);
  // Exports never include Slack secrets: the file is meant to be shared/committed.
  const exportJson = useCallback(() => JSON.stringify(redactConfig(config), null, 2), [config]);
  const recordNudge = useCallback((key: string) => {
    setNudgeLog((log) => {
      const next = { ...log, [key]: Date.now() };
      window.localStorage.setItem(keys.current.nudges, JSON.stringify(next));
      return next;
    });
  }, []);

  const teams = useMemo(() => (config.demoMode && !config.teams.length ? DEMO_TEAMS : config.teams), [config.demoMode, config.teams]);
  const value = useMemo(
    () => ({ config, hydrated, update, replace, exportJson, nudgeLog, recordNudge, teams, fromServer }),
    [config, hydrated, update, replace, exportJson, nudgeLog, recordNudge, teams, fromServer],
  );
  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspaceConfig(): Ctx {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) throw new Error("useWorkspaceConfig must be used inside <WorkspaceConfigProvider>");
  return ctx;
}
