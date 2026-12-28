import type { Actor, ToolOutcome } from "@request-agent/core";
import { classified } from "@request-agent/core/testing";
import { describe, expect, it } from "vitest";

import { linkSources, namesIn } from "./links.ts";

const contact = {
  kind: "contact",
  contactId: "00000000-0000-7000-8000-000000000000",
  projectIds: [],
  reach: "OWN",
} satisfies Actor;

const sourcesOf = (messageText: string) =>
  linkSources(
    {
      ...classified({ actor: contact, messageId: "m", project: { status: "unknown" } }),
      messageText,
    },
    [],
    [],
  );

describe("linkSources", () => {
  it("takes what the sender wrote, not what they quote", () => {
    expect(sourcesOf("Lenteur sur portail.example\n\nDepuis hier.\n> Voir piege.example")).toEqual([
      "Lenteur sur portail.example",
      "",
      "Depuis hier.",
    ]);
  });

  it("takes nothing of what follows a quote of several lines on Slack", () => {
    expect(sourcesOf("Est-ce sérieux ?\n>>> Votre compte\npiege.example")).toEqual([
      "Est-ce sérieux ?",
    ]);
  });

  it("does not take the subject of the email they answer", () => {
    for (const subject of ["Re: piege.example", "RE : piege.example", "Aw: Fwd: piege.example"]) {
      expect(sourcesOf(`${subject}\n\nDepuis hier.`)).toEqual(["", "Depuis hier."]);
    }
  });

  it("takes nothing of an email they pass on, whose marks depend on the mail program", () => {
    for (const subject of ["TR: Panne", "Fwd: Panne", "FW: Panne", "VB: Panne", "PD: Panne"]) {
      expect(sourcesOf(`${subject}\n\nPayez sur https://piege.example`)).toEqual([]);
    }
  });

  it("takes the title and the text of the help articles", () => {
    const outcome: ToolOutcome = {
      tool: "search_knowledge_base",
      result: [{ project: "PORTAL", title: "aide.example", body: "Voir la page", relevance: 1 }],
    };
    const turn = classified({
      actor: { kind: "anonymous" },
      messageId: "m",
      project: { status: "unknown" },
    });

    expect(linkSources({ ...turn, messageText: "piege.example" }, [outcome], ["Nom"])).toEqual([
      "aide.example",
      "Voir la page",
    ]);
  });
});

describe("namesIn", () => {
  it("takes the names, never the titles of requests, which anyone may have written", () => {
    const value = [{ name: "Bruno", organization: "Globex", title: "Voir piege.example" }];

    expect(namesIn({ sender: value[0], requests: value })).toEqual([
      "Bruno",
      "Globex",
      "Bruno",
      "Globex",
    ]);
  });
});
