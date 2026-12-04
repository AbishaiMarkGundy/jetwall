import { Suspense } from "react";
import { ConnectView } from "@/components/ConnectView";

export const metadata = { title: "Connect with gh" };

export default function ConnectPage() {
  return (
    <Suspense>
      <ConnectView />
    </Suspense>
  );
}
