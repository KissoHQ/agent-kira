import { describe, expect, it } from "vitest";

import { unknownLinks, withoutContacts } from "./links.ts";

describe("unknownLinks", () => {
  it("finds the links, addresses and phone numbers that no source gives", () => {
    for (const [text, found] of [
      ["Ouvrez https://aide.example/compte.", "aide.example/compte"],
      ["Ouvrez [la page](https://aide.example/compte).", "aide.example/compte"],
      ["Ouvrez <https://aide.example|la page>", "aide.example"],
      ["Ouvrez aide.example.", "aide.example"],
      ["Ouvrez AIDE.Example/Compte", "aide.example/Compte"],
      ["Ouvrez http://192.0.2.1/compte", "192.0.2.1/compte"],
      ["Ouvrez 192.0.2.1/compte", "192.0.2.1/compte"],
      ["Ouvrez 192.0.2.1:8080", "192.0.2.1:8080"],
      ["Ouvrez http://localhost:3000", "localhost:3000"],
      ["Ouvrez -http://localhost:3000", "localhost:3000"],
      ["Ouvrez _aide.example_", "aide.example"],
      ["Ouvrez facture.pdf.example", "facture.pdf.example"],
      ["Écrivez à support@aide.example.", "support@aide.example"],
    ] as const) {
      expect(unknownLinks(text, [])).toEqual([found]);
    }
  });

  it("finds a phone number however it is written", () => {
    for (const phone of [
      "01 23 45 67 89",
      "01.23.45.67.89",
      "01/23/45/67/89",
      "0123456789",
      "(01) 23 45 67 89",
      "+33 (1) 23-45-67-89",
      "+33 (0)1 23 45 67 89",
      "+33123456789",
      "0033 1 23 45 67 89",
      "0 800 123 456",
      "0800 123 456",
      "0 899 12 34 56",
      "800-555-0199",
      "12 34 56 78",
      "08  99  12  34  56",
      "08\u{2011}99\u{2011}12\u{2011}34\u{2011}56",
      "0\u{202F}800\u{202F}123\u{202F}456",
      "08\u{200B}99123456",
      "０８９９１２３４５６",
      "1234567890",
      "39 49",
      "3949",
    ]) {
      expect(unknownLinks(`Appelez le ${phone}.`, [])).toContain(
        phone.normalize("NFKC").replaceAll(/\D/g, ""),
      );
    }
  });

  it("finds a phone number next to another one, even a known one", () => {
    for (const text of [
      "08 99 12 34 56 / 08 99 12 34 57",
      "08 99 12 34 56 - 08 99 12 34 57",
      "08 99 12 34 56 08 99 12 34 57",
      "01 23 45 67 89 / 08 99 12 34 57",
      "08 99 12 34 57 / 01 23 45 67 89",
    ]) {
      expect(unknownLinks(text, ["Support : 01 23 45 67 89"])).toHaveLength(1);
    }
  });

  it("accepts those of the sources, however they are written, and the site of a link", () => {
    const sources = [
      "Voir https://Portail.example/aide?page=2, ou appeler le 01.23.45.67.89 ou le 3949.",
      "Voir [https://portail.example/Comptes](https://portail.example/Comptes).",
    ];

    for (const text of [
      "Voir https://portail.example/aide?page=2.",
      "Voir (portail.example/aide?page=2)",
      "Voir portail.example",
      "Voir PORTAIL.example/Comptes.",
      "Appelez le 01 23 45 67 89.",
      "Appelez le +33 1 23 45 67 89 (9 h à 18 h).",
      "1. Appelez le 01 23 45 67 89. 2. Donnez votre référence.",
      "Composez le 39 49.",
      "Appelez le 01 23 45 67 89 / +33 1 23 45 67 89 / 01.23.45.67.89.",
    ]) {
      expect({ text, unknown: unknownLinks(text, sources) }).toEqual({ text, unknown: [] });
    }
  });

  it("does not take a link or a number that only looks like one of the sources", () => {
    const sources = ["Voir https://portail.example/aide ou appeler le 01 23 45 67 89"];

    for (const text of [
      "https://portail.example/autre",
      "https://portail.example/Aide",
      "https://portail.example.evil.example/aide",
      "https://portail.example@evil.example/aide",
      "https://portail.example:secret@evil.example/aide",
      "https://portail.exam",
      "contact@portail.example",
      "01 23 45 67 88",
      "08 99 45 67 89",
    ]) {
      expect(unknownLinks(text, sources)).toHaveLength(1);
    }
  });

  it("finds nothing in plain sentences, references, dates, amounts, files and versions", () => {
    for (const text of [
      "La demande REQ-0006 est nouvelle. Personne ne l'a prise en charge.",
      "La demande REQ-00000006 est nouvelle.",
      "Elle date du 2026-12-27 à 10:30, soit 3.5 Go et 1 250 000 lignes.",
      "Reçue le 01-02-2026 14:30, puis le 27/12/2026 9 h 15.",
      "Un total de 12 500 000 € pour la commande 2026001234.",
      "Ouvrez Administration > Comptes, etc.",
      "La version 2.4.1 est en ligne…",
      "Le fichier facture.pdf vient de l'outil Node.js 10.0.19.1.",
      "Appelez le support pour les 3 comptes.",
      "La facture FAC-2026-0042 et le devis 2026/12/00451, sur le serveur 192.168.10.25.",
      "Le catalogue 2025-2026 et le fichier export.clients.csv.",
    ]) {
      expect({ text, unknown: unknownLinks(text, []) }).toEqual({ text, unknown: [] });
    }
  });

  it("reads a long text in a short time", () => {
    const start = performance.now();
    const pieces =
      "a|a.|a.pdf|a@|a_|+1 |0 |2026-|1.1.|1  /  |0  |http:|://|. |é.|1.1.1.1|-a:|(1)|1|1 |1-|12/|100 |100 000|appel |tel 1|1 - ";
    for (const piece of pieces.split("|")) {
      unknownLinks(piece.repeat(10_000), []);
    }
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe("withoutContacts", () => {
  it("removes the links, addresses and phone numbers of a title, and keeps the rest", () => {
    expect(withoutContacts("Réactivez votre compte sur https://evil.example/x")).toBe(
      "Réactivez votre compte sur [lien retiré]",
    );
    expect(withoutContacts("Écrire à aide@evil.example ou appeler le 08 99 12 34 56")).toBe(
      "Écrire à [lien retiré] ou appeler le [numéro retiré]",
    );
    expect(withoutContacts("Appelez le 3949 !")).toBe("Appelez le [numéro retiré] !");
    expect(withoutContacts("Support : 08 99 12 34 56 / 08 99 12 34 57 — urgent")).toBe(
      "Support : [numéro retiré] - urgent",
    );
    expect(withoutContacts("Facture 2026-0042 : 0\u{A0}800\u{A0}123\u{A0}456 le 27/12/2026")).toBe(
      "Facture 2026-0042 : [numéro retiré] le 27/12/2026",
    );
    for (const title of [
      "Facture FAC-2026-0042 en double — l’export du catalogue 2025-2026…",
      "Serveur 192.168.10.25 injoignable, fichier export.clients.csv",
      "Appel API : erreur 500",
      "Appel d'offres 2026, suite à REQ-0006",
      "Appel du 27-12-2026",
      "Erreur 500 sur l'export facture.pdf du 27/12/2026",
      "Commande 2026001234 : 12 500 000 € au lieu de 1 250 €",
      "Suite de REQ-0006",
    ]) {
      expect(withoutContacts(title)).toBe(title);
    }
  });
});
