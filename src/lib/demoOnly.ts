/**
 * Public demo deployments (e.g. a hosted showcase): set NEXT_PUBLIC_JETWALL_DEMO_ONLY=true
 * at build time and at runtime. The app then always shows Demo Mode, cannot be switched
 * to live data, and the server refuses every route that could take a token, reach
 * GitHub or Slack, or write team data. Inlined at build time for the browser.
 */
export const DEMO_ONLY = process.env.NEXT_PUBLIC_JETWALL_DEMO_ONLY === "true";

/** What any blocked API route answers in a demo-only deployment. */
export const demoOnlyResponse = () =>
  Response.json({ error: "This is a demo-only jetwall. It never connects to GitHub or Slack." }, { status: 404 });

/** What /api/me answers in a demo-only deployment: no auth, no token, no Slack. */
export const demoOnlyMe = () => ({
  authConfigured: false,
  oauthConfigured: false,
  signedIn: false,
  login: null,
  tokenSource: null,
  serverConfig: false,
  slackServer: { bot: false, webhook: false },
  demoOnly: true,
});
