"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { DEFAULT_CONFIG, parseConfig, redactConfig, type Team, type WorkspaceConfig } from "@/lib/config";
import { DEMO_TEAMS } from "@/lib/demo";

const CONFIG_KEY = "jetwall:config:v1";
const NUDGE_LOG_KEY = "jetwall:nudge-log:v1";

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

  useEffect(() => {
    // localStorage is only readable after mount; render defaults until then.
    const saved = window.localStorage.getItem(CONFIG_KEY);
    const week = Date.now() - 7 * 86_400_000;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setNudgeLog(Object.fromEntries(Object.entries(read<Record<string, number>>(NUDGE_LOG_KEY, {})).filter(([, t]) => t > week)));
    if (saved) {
      setConfig(parseConfig(read(CONFIG_KEY, DEFAULT_CONFIG)));
      setHydrated(true);
    } else {
      // First visit: seed from the server's team defaults (JETWALL_CONFIG), if any.
      fetch("/api/config")
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => {
          if (j?.config) {
            setConfig(parseConfig(j.config));
            setFromServer(true);
          }
        })
        .catch(() => {})
        .finally(() => setHydrated(true));
    }
    const onStorage = (e: StorageEvent) => {
      if (e.key === CONFIG_KEY) setConfig(parseConfig(read(CONFIG_KEY, DEFAULT_CONFIG)));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const persist = useCallback((next: WorkspaceConfig) => {
    window.localStorage.setItem(CONFIG_KEY, JSON.stringify(next));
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
      window.localStorage.setItem(NUDGE_LOG_KEY, JSON.stringify(next));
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
