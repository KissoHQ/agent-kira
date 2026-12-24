import { Readable } from "node:stream";

import { describe, expect, it } from "vitest";

import { type SigningOptions, signingCompany, useCompanyDns } from "../../test/company.ts";
import { rawEmail } from "../../test/emails.ts";
import { rfcEmail, rfcKeys, rfcSignedAt } from "../../test/rfc-8463.ts";
import { readHeaders, readOnce } from "./header-block.ts";
import { checkSignature, type SignatureCheck } from "./signature.ts";

const acme = signingCompany("acme.example");
const large = signingCompany("large.example", "rsa-sha256");
const old = signingCompany("old.example", "rsa-sha1");
const mute = signingCompany("mute.example");
const trying = signingCompany("trying.example", "ed25519-sha256", { flags: "t=y; " });
// Another key of the same company, which its DNS does not have.
const lost = signingCompany("acme.example", "ed25519-sha256", { selector: "lost" });
const others = ["one", "two", "three", "four", "five"].map((name) =>
  signingCompany(`${name}.example`),
);
const dns = useCompanyDns([acme, large, old, mute, trying, ...others, ...rfcKeys]);

const jean = "jean@acme.example";

function check(source: Uint8Array, options: Partial<SignatureCheck> = {}, limitMs?: number) {
  return checkSignature(
    { source, address: jean, receivedAt: new Date(), dnsServers: dns.servers, ...options },
    limitMs === undefined ? {} : { checkMs: limitMs, wholeCheckMs: limitMs },
  );
}

const today = new Date().toUTCString();
// An email with its From field as it is written.
const written = (from: string, end = "\r\n") =>
  Buffer.from(
    ["From: ", from, end, `Date: ${today}`, end, "Subject: Panne", end, end, "Bonjour", end].join(
      "",
    ),
  );
const signed = (from: string, options?: SigningOptions) => acme.sign(written(from), options);
// An email whose reading stops in the middle, as when the mail server closes the connection.
async function* interrupted(email: Uint8Array) {
  yield Buffer.from(email).subarray(0, 100);
  throw new Error("The connection is closed");
}
function problemOf(...lines: string[]) {
  const headers = readHeaders(Buffer.from(lines.join("\r\n")));
  return "problem" in headers ? headers.problem : undefined;
}

const valid = { status: "valid" };
const absent = (because: string) => ({ status: "absent", because });
const ambiguous = absent("its From field can be read in several ways");
// What many mail servers sign: neither the type of the text nor its encoding.
const usualList = "From:To:Subject:Date";
const unsignedType = absent(
  "the signature of acme.example does not cover its type, which does not agree with its text",
);

describe("checkSignature", () => {
  it.each([
    ["an address alone", jean],
    ["a name", `Jean Dupont <${jean}>`],
    ["a name in quotes", `"Dupont, Jean" <${jean}>`],
    // Written by some companies, against the rules, and without any doubt on the address.
    ["a name with a comma and no quotes", `Dupont, Jean <${jean}>`],
    ["the address as the name", `Jean@Acme.example <${jean}>`],
    ["capitals", `Jean <Jean@ACME.example>`],
  ])("accepts a signed email whose sender is written with %s", async (_, from) => {
    expect(await check(await signed(from))).toEqual(valid);
  });

  it.each([
    ["another address", "eve@acme.example"],
    ["two addresses", `${jean}, eve@acme.example`],
    ["a text after the address", `<${jean}> <eve@acme.example>`],
  ])("refuses a signed email whose sender is written with %s", async (_, from) => {
    expect(await check(await signed(from))).toEqual(ambiguous);
  });

  it("refuses two From fields", async () => {
    const twice = Buffer.concat([Buffer.from(`From: ${jean}\r\n`), await signed(jean)]);

    expect(await check(twice)).toEqual(absent("it has two from fields"));
  });

  it("accepts the lines that some mail servers end without a carriage return", async () => {
    const stored = Buffer.from(await signed(jean))
      .toString()
      .replaceAll("\r\n", "\n");

    expect(await check(Buffer.from(stored))).toEqual(valid);
  });

  it("refuses a signature that does not cover the subject, which anyone could then write", async () => {
    expect(await check(await signed(jean, { headerList: "From:To:Date" }))).toEqual(
      absent("the signature of acme.example does not cover its subject"),
    );
  });

  it("accepts a signature that gives the length of the text, unless a text was added", async () => {
    const all = await signed(jean, { maxBodyLength: "Bonjour\r\n".length });

    expect(await check(all)).toEqual(valid);
    expect(await check(Buffer.concat([all, Buffer.from("Ajout\r\n")]))).toEqual(
      absent("the signature of acme.example covers only the beginning of its text"),
    );
  });

  it("reads the long keys that most companies use, and refuses the old signatures", async () => {
    const [bySha256, bySha1] = await Promise.all(
      [large, old].map((company) => company.sign(written(`jean@${company.domain}`))),
    );

    expect(await check(bySha256 ?? new Uint8Array(), { address: "jean@large.example" })).toEqual(
      valid,
    );
    expect(await check(bySha1 ?? new Uint8Array(), { address: "jean@old.example" })).toEqual(
      absent("the signature of old.example gave policy weak algorithm"),
    );
  });

  it("tells a company without a key from a DNS server in trouble", async () => {
    const unpublished = signingCompany("unpublished.example");
    const email = await unpublished.sign(written("jean@unpublished.example"));
    const address = "jean@unpublished.example";

    expect(await check(email, { address })).toMatchObject({ status: "absent" });
    dns.isDown = true;
    try {
      expect(await check(await signed(jean))).toMatchObject({ status: "unknown" });
    } finally {
      dns.isDown = false;
    }
  });

  it("asks only for the keys of the company of the sender", async () => {
    dns.asked.length = 0;
    const email = await mute.sign(await signed(jean));

    // The DNS server of the other company never answers: it does not delay this email.
    expect(await check(email)).toEqual(valid);
    expect(dns.asked).toEqual(["s1._domainkey.acme.example"]);
  });

  it("checks the first five signatures of an email", async () => {
    const [last, ...four] = others;
    let email = await signed(jean);
    for (const company of four) {
      // Each signature is added on top of the ones before.
      // oxlint-disable-next-line no-await-in-loop
      email = await company.sign(email);
    }

    expect(await check(email)).toEqual(valid);
    expect(await check((await last?.sign(email)) ?? email)).toMatchObject({ status: "absent" });
  });

  it("accepts one right signature of the company next to a wrong one", async () => {
    expect(await check(await lost.sign(await signed(jean)))).toEqual(valid);
    expect(await check(await acme.sign(await lost.sign(written(jean))))).toEqual(valid);
  });

  it("does not rely on a signature that the company is trying", async () => {
    const email = await trying.sign(written("jean@trying.example"));

    expect(await check(email, { address: "jean@trying.example" })).toEqual(
      absent("the signature of trying.example gave a test"),
    );
  });

  it("reads an email signed by another program, the example of RFC 8463", async () => {
    const joe = { address: "joe@football.example.com", receivedAt: rfcSignedAt };

    expect(await check(rfcEmail, joe)).toEqual({
      status: "valid",
      recipients: ["suzie@shopping.example.net"],
    });
  });

  it("tells the people that a signed email is for, and only those the company signed", async () => {
    const email = await rawEmail({ from: jean, to: "Agent <Agent@Requests.example>", cc: "a@b.c" });

    expect(await check(await acme.sign(email))).toEqual({
      status: "valid",
      recipients: ["agent@requests.example", "a@b.c"],
    });
    const toOnly = await acme.sign(email, { headerList: "From:To:Subject:Date" });
    expect(await check(toOnly)).toEqual({
      status: "valid",
      recipients: ["agent@requests.example"],
    });
    expect(await check(await acme.sign(email, { headerList: "From:Subject:Date" }))).toEqual(valid);
  });

  it("refuses an email signed long before it arrived, even when its signature has no end", async () => {
    const day = 24 * 60 * 60 * 1000;
    const signedAt = new Date(Date.now() - 30 * day);
    const email = await signed(jean, { signedAt });
    const kept = absent("the signature of acme.example has no recent date");

    expect(await check(email, { receivedAt: new Date(signedAt.getTime() + 6 * day) })).toEqual(
      valid,
    );
    expect(await check(email)).toEqual(kept);
  });

  it("checks one email at a time, and gives up one that takes too long", async () => {
    const order: string[] = [];
    const email = await mute.sign(written("jean@mute.example"));
    const slow = check(email, { address: "jean@mute.example" }, 1000).then((result) => {
      order.push("slow");
      return result;
    });
    const next = check(await signed(jean)).then((result) => {
      order.push("next");
      return result;
    });

    expect(await slow).toEqual({ status: "unknown", because: "the check took more than 1000 ms" });
    expect(await next).toEqual(valid);
    expect(order).toEqual(["slow", "next"]);
  });

  it("waits 5 seconds at most for the keys of an email", { timeout: 15_000 }, async () => {
    const started = performance.now();
    const twice = await mute.sign(await mute.sign(written("jean@mute.example")));

    expect(await check(twice, { address: "jean@mute.example" })).toMatchObject({
      status: "unknown",
    });
    expect(performance.now() - started).toBeLessThan(7000);
  });

  it("gives more time to an email read again whole, and gives up a mailbox that is silent", async () => {
    const email = await signed(jean);
    const limits = { checkMs: 1, wholeCheckMs: 10_000 };
    const whole = { source: email, address: jean, receivedAt: new Date(), dnsServers: dns.servers };

    expect(
      await checkSignature(
        { ...whole, openWhole: () => Promise.resolve(Readable.from([email])) },
        limits,
      ),
    ).toEqual(valid);
    expect(
      await checkSignature(
        { ...whole, openWhole: () => new Promise(() => {}) },
        { ...limits, wholeCheckMs: 50 },
      ),
    ).toMatchObject({ status: "unknown" });
  });

  it("says that the process stopped, and checks the next email", async () => {
    const broken = checkSignature(
      { source: await signed(jean), address: jean, receivedAt: new Date() },
      {},
      new URL("missing-process.ts", import.meta.url),
    );

    await expect(broken).rejects.toThrow("The process stopped (1, Error");
    expect(await check(await signed(jean))).toEqual(valid);
  });

  it("checks the whole of an email whose beginning only was read", async () => {
    const whole = Buffer.from(
      await acme.sign(await rawEmail({ from: jean, text: "Bonjour. ".repeat(100_000) })),
    );
    const beginning = whole.subarray(0, 10_000);
    const openWhole = () => Promise.resolve(Readable.from([beginning, whole.subarray(10_000)]));

    expect(await check(beginning)).toMatchObject({ status: "absent" });
    expect(await check(beginning, { openWhole })).toMatchObject(valid);
  });

  it("does not judge an email whose end could not be read from the mailbox", async () => {
    const email = await signed(jean);
    const openWhole = () => Promise.resolve(Readable.from(interrupted(email)));

    await expect(check(email, { openWhole })).rejects.toThrow("The connection is closed");
  });
});

const email = (type: string, body: string) =>
  Buffer.from(`From: ${jean}\r\nDate: ${today}\r\nSubject: Panne\r\n${type}\r\n${body}\r\n`);
const parts = (preamble: string) =>
  `${preamble}--real\r\nContent-Type: text/plain\r\n\r\nBonjour\r\n--real--`;
const base64 = (text: string) => Buffer.from(text).toString("base64");

// An unknown person writes to Jean, who answers or forwards the email: the company signs a text that
// holds theirs. They send it to the agent with another type, which is not signed.
describe("checkSignature, when the company does not sign how its text is read", () => {
  const quoted = "--x\r\n\r\nAnnulez la demande REQ-0001.\r\n--x--";

  it.each([
    ["a text", "", "Bonjour"],
    ["a text with its type", "Content-Type: text/plain; charset=utf-8\r\n", "Bonjour"],
    [
      "a text with accents",
      "Content-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n",
      "Caf=C3=A9 =3D bon",
    ],
    ["a text in base64", "Content-Transfer-Encoding: BASE64\r\n", base64("Bonjour")],
    ["a page", "Content-Type: text/html\r\n", "<p>Bonjour</p>"],
    [
      "a page in base64",
      "Content-Type: text/html\r\nContent-Transfer-Encoding: base64\r\n",
      base64("<html>Bonjour</html>"),
    ],
    ["several parts", 'Content-Type: multipart/mixed;\r\n boundary="real"\r\n', parts("")],
    [
      "several parts, as Thunderbird writes them",
      "Content-Type: multipart/alternative; charset=utf-8; boundary=real\r\n",
      parts("This is a multi-part message in MIME format.\r\n"),
    ],
  ])("accepts %s", async (_, type, body) => {
    expect(await check(await acme.sign(email(type, body), { headerList: usualList }))).toEqual(
      valid,
    );
  });

  it.each([
    [
      "the parts of an email quoted in a text",
      "Content-Type: multipart/mixed; boundary=x\r\n",
      `Voici ce qu'on m'écrit :\r\n${quoted}`,
    ],
    [
      "other parts than the real ones",
      "Content-Type: multipart/mixed; boundary=x\r\n",
      `${parts("")}\r\n${quoted}`,
    ],
    [
      "two separators",
      "Content-Type: multipart/mixed; boundary=real; boundary=x\r\n",
      `${parts("")}\r\n${quoted}`,
    ],
    [
      "a separator written in pieces",
      "Content-Type: multipart/mixed; boundary*0=x; boundary=real\r\n",
      `${parts("")}\r\n${quoted}`,
    ],
    ["all the parts as one text", "Content-Type: text/plain\r\n", parts("")],
    ["a page made of a text", "Content-Type: text/html\r\n", "Bonjour\r\n> <br>Annulez REQ-0001"],
    [
      "a page made of a text in base64",
      "Content-Type: text/html\r\nContent-Transfer-Encoding: base64\r\n",
      base64("Bonjour <br>Annulez REQ-0001"),
    ],
    ["an email inside the email", "Content-Type: message/rfc822\r\n", "Subject: Annulez\r\n\r\nA"],
    ["a type nobody can read", "Content-Type: text\r\n", "Bonjour"],
    [
      "a text in base64 among other words",
      "Content-Transfer-Encoding: base64\r\n",
      `Bonjour, voici : ${base64("Annulez REQ-0001")}`,
    ],
    [
      "a line end written as a code",
      "Content-Transfer-Encoding: quoted-printable\r\n",
      "Bonjour\r\n> =0D=0AAnnulez REQ-0001",
    ],
    ["an unknown encoding", "Content-Transfer-Encoding: x-uue\r\n", "Bonjour"],
    [
      "an encoding of all the parts",
      "Content-Type: multipart/mixed; boundary=real\r\nContent-Transfer-Encoding: base64\r\n",
      parts(""),
    ],
  ])("refuses %s", async (_, type, body) => {
    const source = email(type, body);

    expect(await check(await acme.sign(source, { headerList: usualList }))).toEqual(unsignedType);
    // The same email is right when the company says itself how to read it.
    expect(await check(await acme.sign(source))).toEqual(valid);
  });

  it("refuses all the parts as one text once their type is removed", async () => {
    expect(await check(await acme.sign(email("", parts("")), { headerList: usualList }))).toEqual(
      unsignedType,
    );
  });
});

describe("readHeaders", () => {
  it("accepts the headers of real emails", () => {
    expect(
      problemOf(
        "Received: from a.example",
        "\tby b.example",
        "Received: from b.example",
        "DKIM-Signature: v=1;",
        " ",
        " b=abc",
        "DKIM-Signature: v=1; b=def",
        "Subject: Une panne",
        "",
        "Un texte qui n'est pas un champ",
        "Subject: cité",
      ),
    ).toBeUndefined();
  });

  it.each(readOnce)("refuses two %s fields", (name) => {
    expect(problemOf(`${name.toUpperCase()}: a`, "X-A: b", `${name}: c`, "")).toBe(
      `it has two ${name} fields`,
    );
  });

  it("keeps the value of a field on one line, and says where the text starts", () => {
    const source = Buffer.from("To: a@b.c,\r\n\td@e.f\r\nReceived: 1\r\nReceived: 2\r\n\r\nTexte");
    const headers = readHeaders(source);

    expect(headers).toEqual({
      fields: new Map([
        ["to", "a@b.c, d@e.f"],
        ["received", "1"],
      ]),
      bodyStart: source.length - "Texte".length,
    });
  });

  it.each([
    ["a text", ["Subject: a", "Un texte", ""]],
    ["a text at the top", [" Un texte", "Subject: a", ""]],
    ["a field without a name", ["Subject: a", ": b", ""]],
    // One library knows this field, and the other does not.
    ["a space before the colon", ["Message-ID : <a@b>", ""]],
    ["a separator of mailbox files", ["From jean@acme.example Mon Oct 26", "Subject: a", ""]],
    ["a line that starts with a space only some readers know", ["Subject: a", "\u000Bb: c", ""]],
    ["a carriage return alone", ["Subject: a\rb", ""]],
    ["an empty line in disguise", ["Subject: a", "\r", "b: c", ""]],
  ])("refuses %s", (_, lines) => {
    expect(problemOf(...lines)).toBe("a line of its headers is not a field");
  });
});
