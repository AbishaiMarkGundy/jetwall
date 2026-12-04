"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as Tooltip from "@radix-ui/react-tooltip";
import { useState, type ReactNode } from "react";
import { ToastProvider } from "@/components/ui/Toast";
import { WorkspaceConfigProvider } from "@/hooks/useWorkspaceConfig";

export function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { refetchOnWindowFocus: true, staleTime: 30_000 } },
      }),
  );
  return (
    <QueryClientProvider client={client}>
      <WorkspaceConfigProvider>
        <Tooltip.Provider delayDuration={250}>
          <ToastProvider>{children}</ToastProvider>
        </Tooltip.Provider>
      </WorkspaceConfigProvider>
    </QueryClientProvider>
  );
}
