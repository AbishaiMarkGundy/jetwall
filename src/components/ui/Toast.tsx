"use client";

import { CheckCircle2, CircleAlert, Info, X } from "lucide-react";
import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { cx } from "@/lib/format";

type Tone = "ok" | "warn" | "info";
interface Toast {
  id: number;
  tone: Tone;
  title: string;
  body?: string;
}

const ToastCtx = createContext<(t: Omit<Toast, "id">) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((t: Omit<Toast, "id">) => {
    const id = Date.now() + Math.random();
    setToasts((ts) => [...ts.slice(-3), { ...t, id }]);
    setTimeout(() => setToasts((ts) => ts.filter((x) => x.id !== id)), t.tone === "warn" ? 7000 : 4000);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="pointer-events-none fixed right-4 bottom-10 z-[60] flex w-80 flex-col gap-2" aria-live="polite">
        {toasts.map((t) => {
          const Icon = t.tone === "ok" ? CheckCircle2 : t.tone === "warn" ? CircleAlert : Info;
          return (
            <div
              key={t.id}
              className={cx(
                "panel pointer-events-auto flex gap-2.5 p-3 text-xs",
                t.tone === "ok" && "shadow-glow-iso",
                t.tone === "warn" && "shadow-glow-clu",
                t.tone === "info" && "shadow-glow-wall",
              )}
            >
              <Icon className={cx("mt-0.5 size-4 shrink-0", t.tone === "ok" ? "text-iso" : t.tone === "warn" ? "text-clu" : "text-wall")} />
              <div className="min-w-0 flex-1">
                <div className="font-medium text-ink">{t.title}</div>
                {t.body && <div className="mt-0.5 break-words text-sub/80">{t.body}</div>}
              </div>
              <button onClick={() => setToasts((ts) => ts.filter((x) => x.id !== t.id))} className="text-mute hover:text-ink" aria-label="Dismiss">
                <X className="size-3.5" />
              </button>
            </div>
          );
        })}
      </div>
    </ToastCtx.Provider>
  );
}
