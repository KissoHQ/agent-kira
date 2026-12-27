import { describe, expect, it } from "vitest";

import { unknownLinks } from "./links.ts";

describe("unknownLinks", () => {
  it("finds the links, addresses and phone numbers that no source gives", () => {
    for (const [text, found] of [
      ["Ouvrez https://aide.example/compte.", "aide.example/compte"],
      ["Ouvrez [la page](https://aide.example/compte).", "aide.example/compte"],
      ["Ouvrez <https://aide.example|la page>", "aide.example"],
      ["Ouvrez aide.example.", "aide.example"],
      ["Ouvrez AIDE.Example/Compte", "aide.example/compte"],
      ["Ouvrez http://192.0.2.1/compte", "192.0.2.1/compte"],
      ["Ouvrez http://localhost:3000", "localhost:3000"],
      ["Ouvrez _aide.example_", "aide.example"],
      ["Écrivez à support@aide.example.", "support@aide.example"],
      ["Appelez le 01 23 45 67 89.", "0123456789"],
      ["Appelez le +33 (1) 23-45-67-89.", "+33123456789"],
    ] as const) {
      expect(unknownLinks(text, [])).toEqual([found]);
    }
  });

  it("accepts those of the sources, however they are written, and the site of a link", () => {
    const sources = ["Voir https://Portail.example/aide?page=2, ou appeler le 01.23.45.67.89."];

    for (const text of [
      "Voir https://portail.example/aide?page=2.",
      "Voir (portail.example/aide?page=2)",
      "Voir portail.example",
      "Appelez le 01 23 45 67 89.",
    ]) {
      expect(unknownLinks(text, sources)).toEqual([]);
    }
  });

  it("does not take a link that only looks like one of the sources", () => {
    const sources = ["Voir https://portail.example/aide"];

    for (const text of [
      "https://portail.example/autre",
      "https://portail.example.evil.example/aide",
      "https://portail.example@evil.example/aide",
      "https://portail.example:secret@evil.example/aide",
      "https://portail.exam",
      "contact@portail.example",
    ]) {
      expect(unknownLinks(text, sources)).toHaveLength(1);
    }
  });

  it("finds nothing in plain sentences, references, dates and versions", () => {
    for (const text of [
      "La demande REQ-0006 est nouvelle. Personne ne l'a prise en charge.",
      "Elle date du 2026-12-27 à 10:30, soit 3.5 Go et 1 250 000 lignes.",
      "Ouvrez Administration > Comptes, etc.",
      "La version 2.4.1 est en ligne…",
    ]) {
      expect(unknownLinks(text, [])).toEqual([]);
    }
  });

  it("reads a long text in a short time", () => {
    const start = performance.now();
    for (const piece of ["a", "a.", "a@", "a_", "+1 ", "0 ", "http:", "://", ". ", "é."]) {
      unknownLinks(piece.repeat(10_000), []);
    }
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
