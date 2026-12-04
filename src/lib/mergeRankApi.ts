import type { RegistryBackend } from "./teamRegistry";
import type { FinishedPriority, Placement, PriorityItem } from "./mergeRank";

/** GET /api/merge-rank, and every successful POST. */
export interface MergeRankPayload {
  /** In prioritized order. */
  priorities: PriorityItem[];
  recent: FinishedPriority[];
  rev: number;
  /** Approver: may move down or remove any prioritized PR. */
  canManage: boolean;
  login: string | null;
  /** "none": no shared store, so nothing can be prioritized. */
  backend: RegistryBackend | "demo";
}

/** What the page sends. */
export type MergeRankRequest =
  | { action: "bump"; prId: string; repo: string; number: number; title: string; reason: string; placement: Placement; baseRev: number }
  | { action: "move-down" | "remove"; prId: string; reason: string; baseRev: number }
  | { action: "prune"; prIds: string[] };
