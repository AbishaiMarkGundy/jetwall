import Link from "next/link";

export const metadata = { title: "Signed out · jetwall" };

export default function SignedOut() {
  return (
    <div className="flex min-h-[70vh] items-center justify-center p-6">
      <div className="panel max-w-sm space-y-3 p-6 text-center">
        <h1 className="text-lg font-semibold">You&apos;re signed out</h1>
        <p className="text-sm text-sub/70">Your GitHub session was removed from this browser. Other people using this jetwall instance aren&apos;t affected.</p>
        <Link href="/signin" prefetch={false} className="inline-flex h-8 items-center rounded-md border border-wall/50 bg-wall/10 px-3 text-sm text-wall hover:bg-wall/20">
          Sign in with GitHub
        </Link>
      </div>
    </div>
  );
}
