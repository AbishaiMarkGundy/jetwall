"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as Tooltip from "@radix-ui/react-tooltip";
import { SessionProvider } from "next-auth/react";
import { useState, type ReactNode } from "react";
import { ToastProvider } from "@/components/ui/Toast";
import { WorkspaceConfigProvider } from "@/hooks/useWorkspaceConfig";
import { BASE_PATH, withBase } from "@/lib/basePath";

export function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { refetchOnWindowFocus: true, staleTime: 30_000 } },
      }),
  );
  const app = (
    <QueryClientProvider client={client}>
      <WorkspaceConfigProvider>
        <Tooltip.Provider delayDuration={250}>
          <ToastProvider>{children}</ToastProvider>
        </Tooltip.Provider>
      </WorkspaceConfigProvider>
    </QueryClientProvider>
  );
  // Only here to point next-auth's client signIn/signOut at <basePath>/api/auth.
  // At the domain root the defaults already match, so the tree is unchanged.
  // BASE_PATH is a build-time constant, so server and client always agree.
  return BASE_PATH ? (
    <SessionProvider basePath={withBase("/api/auth")} refetchOnWindowFocus={false}>
      {app}
    </SessionProvider>
  ) : (
    app
  );
}
