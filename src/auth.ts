import NextAuth from "next-auth";
import GitHub from "next-auth/providers/github";

// The GitHub access token lives only inside the encrypted, HTTP-only JWT
// session cookie. It is read server-side by route handlers (see
// lib/server/token.ts) and is never exposed through the client session.
export const { handlers, auth, signIn, signOut } = NextAuth({
  providers: [
    GitHub({
      authorization: { params: { scope: "repo read:org read:user user:email" } },
    }),
  ],
  session: { strategy: "jwt" },
  callbacks: {
    jwt({ token, account, profile }) {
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

export const authConfigured = Boolean(
  process.env.AUTH_SECRET && process.env.AUTH_GITHUB_ID && process.env.AUTH_GITHUB_SECRET,
);
