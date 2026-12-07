// A team's own Slack app: the manifest to create it from, and how its posts are
// described. Pure: used by Settings and tests.

/** Bot scopes the app needs: post, and find people (by ID, or by email). */
export const SLACK_APP_SCOPES = ["chat:write", "users:read", "users:read.email"] as const;

/** Slack caps app names at 35 characters. */
const NAME_MAX = 35;

/** "Jetwall – Platform": the app's name in Slack. */
export function slackAppName(teamName: string): string {
  const name = `Jetwall – ${teamName.trim() || "team"}`;
  return name.length > NAME_MAX ? `${name.slice(0, NAME_MAX - 1).trimEnd()}…` : name;
}

/** YAML-safe double-quoted string. */
const q = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** The bot user's handle ("jetwall-platform"): what people /invite. */
export function slackBotName(teamName: string): string {
  const slug = teamName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return (slug ? `jetwall-${slug}` : "jetwall").slice(0, 80).replace(/-+$/, "");
}

/** An app manifest (YAML) for api.slack.com/apps → Create New App → From a manifest. */
export function slackAppManifest(teamName: string): string {
  const name = slackAppName(teamName);
  const bot = slackBotName(teamName);
  return [
    "display_information:",
    `  name: ${q(name)}`,
    `  description: ${q("Pull request nudges and digests from Jetwall")}`,
    "features:",
    "  bot_user:",
    `    display_name: ${q(bot)}`,
    "    always_online: false",
    "oauth_config:",
    "  scopes:",
    "    bot:",
    ...SLACK_APP_SCOPES.map((s) => `      - ${s}`),
    "settings:",
    "  org_deploy_enabled: false",
    "  socket_mode_enabled: false",
    "  token_rotation_enabled: false",
    "",
  ].join("\n");
}
