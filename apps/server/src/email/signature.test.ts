import { Readable } from "node:stream";

import { describe, expect, it } from "vitest";

import { type SigningOptions, signingCompany, useCompanyDns } from "../../test/company.ts";
import { rawEmail } from "../../test/emails.ts";
import { headerProblem } from "./header-block.ts";
import { checkSignature, type SignatureCheck } from "./signature.ts";

const acme = signingCompany("acme.example");
const large = signingCompany("large.example", "rsa-sha256");
const old = signingCompany("old.example", "rsa-sha1");
const mute = signingCompany("mute.example");
const others = ["one", "two", "three", "four", "five"].map((name) =>
  signingCompany(`${name}.example`),
);
const dns = useCompanyDns([acme, large, old, mute, ...others]);

const jean = "jean@acme.example";

function check(source: Uint8Array, options: Partial<SignatureCheck> = {}, limitMs?: number) {
  return checkSignature(
    { source, address: jean, receivedAt: new Date(), dnsServers: dns.servers, ...options },
    limitMs === undefined ? {} : { checkMs: limitMs, wholeCheckMs: limitMs },
  );
}

// An email with its From field as it is written.
const written = (from: string, end = "\r\n") =>
  Buffer.from(["From: ", from, end, "Subject: Panne", end, end, "Bonjour", end].join(""));
const signed = (from: string, options?: SigningOptions) => acme.sign(written(from), options);
// An email whose reading stops in the middle, as when the mail server closes the connection.
async function* interrupted(email: Uint8Array) {
  yield Buffer.from(email).subarray(0, 100);
  throw new Error("The connection is closed");
}
const problemOf = (...lines: string[]) => headerProblem(Buffer.from(lines.join("\r\n")));

const valid = { status: "valid" };
const absent = (because: string) => ({ status: "absent", because });
const ambiguous = absent("its From field can be read in several ways");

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
    expect(await check(await signed(jean, { headerList: "From:To" }))).toEqual(
      absent("the signature of acme.example covers only a part of it"),
    );
  });

  it("accepts a signature that gives the length of the text, unless a text was added", async () => {
    const all = await signed(jean, { maxBodyLength: "Bonjour\r\n".length });

    expect(await check(all)).toEqual(valid);
    expect(await check(Buffer.concat([all, Buffer.from("Ajout\r\n")]))).toEqual(
      absent("the signature of acme.example covers only a part of it"),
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
      absent("the signature of old.example gave: policy weak algorithm"),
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

  it("gives up a check that is too long, without keeping the next ones waiting", async () => {
    const email = await mute.sign(written("jean@mute.example"));
    const next = check(await signed(jean));

    expect(await check(email, { address: "jean@mute.example" }, 1000)).toEqual({
      status: "unknown",
      because: "the check took more than 1000 ms",
    });
    expect(await next).toEqual(valid);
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
    expect(await check(beginning, { openWhole })).toEqual(valid);
  });

  it("does not judge an email whose end could not be read from the mailbox", async () => {
    const email = await signed(jean);
    const openWhole = () => Promise.resolve(Readable.from(interrupted(email)));

    await expect(check(email, { openWhole })).rejects.toThrow("The connection is closed");
  });
});

describe("headerProblem", () => {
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
        "Subject : Une panne",
        "",
        "Un texte qui n'est pas un champ",
        "Subject: cité",
      ),
    ).toBeUndefined();
  });

  it.each([
    ["a text", ["Subject: a", "Un texte", ""]],
    ["a text at the top", [" Un texte", "Subject: a", ""]],
    ["a field without a name", ["Subject: a", ": b", ""]],
    ["a separator of mailbox files", ["From jean@acme.example Mon Oct 26", "Subject: a", ""]],
    ["a line that starts with a space only some readers know", ["Subject: a", "\u000Bb: c", ""]],
    ["a carriage return alone", ["Subject: a\rb", ""]],
    ["an empty line in disguise", ["Subject: a", "\r", "b: c", ""]],
  ])("refuses %s", (_, lines) => {
    expect(problemOf(...lines)).toBe("a line of its headers is not a field");
  });
});
