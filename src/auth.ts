import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import GitHub from "next-auth/providers/github";
import type { Provider } from "next-auth/providers";
import { verifyGitHubToken } from "@/lib/server/githubToken";
import { authSecret, oauthConfigured, tokenLoginEnabled } from "@/lib/server/session";
import { withBase } from "@/lib/basePath";

const providers: Provider[] = [];

if (oauthConfigured) {
  providers.push(
    GitHub({
      authorization: { params: { scope: "repo read:org read:user user:email" } },
    }),
  );
}

// "Connect with gh": the user's own `gh auth token`, checked with GitHub before
// it is accepted (see /connect and /api/connect/preview).
if (tokenLoginEnabled) {
  providers.push(
    Credentials({
      id: "gh-token",
      name: "gh auth token",
      credentials: { token: {} },
      async authorize(credentials) {
        const token = typeof credentials?.token === "string" ? credentials.token.trim() : "";
        const check = await verifyGitHubToken(token);
        if (!check.ok) return null;
        return { id: check.login, name: check.login, image: check.avatarUrl, login: check.login, githubToken: token };
      },
    }),
  );
}

// The GitHub access token lives only inside the encrypted, HTTP-only JWT
// session cookie. It is read server-side by route handlers (see
// lib/server/token.ts) and is never exposed through the client session.
export const { handlers, auth, signIn, signOut } = NextAuth({
  secret: authSecret,
  // Under a sub-path (NEXT_PUBLIC_BASE_PATH) the auth routes live at <base>/api/auth.
  basePath: withBase("/api/auth"),
  providers,
  session: { strategy: "jwt" },
  callbacks: {
    jwt({ token, account, profile, user }) {
      if (account?.provider === "gh-token" && user) {
        const u = user as { login?: string; githubToken?: string };
        if (u.githubToken) token.githubToken = u.githubToken;
        if (u.login) token.login = u.login;
        return token;
      }
      if (account?.access_token) token.githubToken = account.access_token;
      if (profile && "login" in profile) token.login = String(profile.login);
      return token;
    },
    session({ session, token }) {
      // Expose the login only; deliberately NOT the access token.
      if (token.login) (session.user as { login?: string }).login = token.login as string;
      return session;
    },
  },
});

export { authConfigured, oauthConfigured } from "@/lib/server/session";
