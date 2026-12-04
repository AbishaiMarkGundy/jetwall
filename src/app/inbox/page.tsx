import { Suspense } from "react";
import { InboxView } from "@/components/inbox/InboxView";

export const metadata = { title: "PR Inbox" };

export default function InboxPage() {
  return (
    <Suspense>
      <InboxView />
    </Suspense>
  );
}
