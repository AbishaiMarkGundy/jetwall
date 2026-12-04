import { Suspense } from "react";
import { BoardView } from "@/components/board/BoardView";

export const metadata = { title: "Sprint Board" };

export default function BoardPage() {
  return (
    <Suspense>
      <BoardView />
    </Suspense>
  );
}
