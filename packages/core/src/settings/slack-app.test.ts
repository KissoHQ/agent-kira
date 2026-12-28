import { describe, expect, it } from "vitest";

import { slackAppLink } from "./slack-app.ts";

describe("the link that creates the Slack app", () => {
  const link = new URL(slackAppLink());
  const manifest = link.searchParams.get("manifest_yaml") ?? "";

  it("opens the creation page of Slack with the manifest", () => {
    expect(link.origin + link.pathname).toBe("https://api.slack.com/apps");
    expect(link.searchParams.get("new_app")).toBe("1");
    expect(manifest).toMatch(/^display_information:\n {2}name: KIRA\n/);
    expect(manifest).toContain("    display_name: KIRA\n");
    expect(manifest).toContain("  socket_mode_enabled: true\n");
    expect(manifest).toContain("      - app_mentions:read\n");
  });

  it("stays short, without the comments", () => {
    expect(manifest).not.toContain("#");
    expect(link.href.length).toBeLessThan(4_000);
  });
});
