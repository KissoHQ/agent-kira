import { readFileSync } from "node:fs";

const manifestFile = new URL("../../slack-app-manifest.yaml", import.meta.url);
const comment = /^\s*#.*\n/gm;

// Opens Slack on the creation of the app of KIRA, already filled in
// (https://docs.slack.dev/app-manifests/configuring-apps-with-app-manifests). The comments are left out:
// an address has to stay short.
export function slackAppLink(): string {
  const manifest = readFileSync(manifestFile, "utf8").replaceAll(comment, "");
  const link = new URL("https://api.slack.com/apps?new_app=1");
  link.searchParams.set("manifest_yaml", manifest);
  return link.href;
}
