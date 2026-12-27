import { createHash, generateKeyPairSync, type KeyObject, sign as signBytes } from "node:crypto";
import { createSocket } from "node:dgram";

import { dkimSign } from "mailauth/lib/dkim/sign";
import { afterAll, beforeAll } from "vitest";

// A short key, and the one that most companies use.
function ed25519Key() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const rawPublicKey = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  return { privateKey, published: `k=ed25519; p=${rawPublicKey.toString("base64")}` };
}
function rsaKey() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const published = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  return { privateKey, published: `k=rsa; p=${published}` };
}

export interface SigningOptions {
  maxBodyLength?: number;
  signedAt?: Date;
  expiresAt?: Date;
  // The fields that the signature covers, such as "From:Date", by default all the usual ones.
  headerList?: string;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest();

// A signature that does not say when it was made, as RFC 6376 allows (section 3.5) and the library
// that signs the other emails does not. For a short email in ASCII, with one line by field.
function undatedSignature(email: string, privateKey: KeyObject, tags: string, fields: string[]) {
  const [headers = "", body = ""] = email.split("\r\n\r\n");
  const signature = `v=1; a=ed25519-sha256; c=relaxed/relaxed; ${tags}; h=${fields.join(":")}; bh=${sha256(body).toString("base64")}; b=`;
  const written = headers.split("\r\n").map((line) => line.split(/:\s*/));
  // A field that the email does not have is only named in the signature.
  const signedText = [
    ...fields.flatMap((field) =>
      written
        .filter(([name]) => name?.toLowerCase() === field.toLowerCase())
        .map((line) => `${field.toLowerCase()}:${line.slice(1).join(":")}`),
    ),
    `dkim-signature:${signature}`,
  ].join("\r\n");
  const proof = signBytes(null, sha256(signedText), privateKey).toString("base64");
  return Buffer.from(`DKIM-Signature: ${signature}${proof}\r\n${email}`);
}

// A company that signs its emails, as its mail server does.
export function signingCompany(
  domain: string,
  algorithm: "ed25519-sha256" | "rsa-sha256" | "rsa-sha1" = "ed25519-sha256",
  // The name of its key, and what the key says of itself, such as "t=y; " while the company tries it.
  { selector = "s1", flags = "" } = {},
) {
  const { privateKey, published } = algorithm === "ed25519-sha256" ? ed25519Key() : rsaKey();
  return {
    domain,
    dnsName: `${selector}._domainkey.${domain}`,
    dnsText: `v=DKIM1; ${flags}${published}`,
    signUndated: (email: string, fields: string[]) =>
      undatedSignature(email, privateKey, `d=${domain}; s=${selector}`, fields),
    // The email with the signature of the company, over its whole text unless a length is given.
    sign: async (email: Uint8Array, options: SigningOptions = {}): Promise<Uint8Array> => {
      // An email is sent with CRLF line ends, and the signature covers them.
      const sent = Buffer.from(Buffer.from(email).toString().replaceAll(/\r?\n/g, "\r\n"));
      const signature = {
        signingDomain: domain,
        selector,
        algorithm,
        privateKey: privateKey.export({ type: "pkcs8", format: "pem" }),
        maxBodyLength: options.maxBodyLength,
        headerList: options.headerList,
      };
      const { signatures } = await dkimSign(sent, {
        signTime: options.signedAt,
        expires: options.expiresAt,
        signatureData: [signature],
      });
      return Buffer.concat([Buffer.from(signatures), sent]);
    },
  };
}

export type SigningCompany = ReturnType<typeof signingCompany>;

const headerLength = 12;
const notFound = 3;
const textRecord = 16;
// A text record is made of parts of 255 characters at most (RFC 1035, section 3.3).
const textPart = /.{1,255}/g;

// Reads the name a DNS question asks about (RFC 1035, section 4.1.2).
function questionOf(message: Buffer) {
  const labels: string[] = [];
  let offset = headerLength;
  while ((message[offset] ?? 0) > 0) {
    const length = message.readUInt8(offset);
    labels.push(message.toString("latin1", offset + 1, offset + 1 + length));
    offset += length + 1;
  }
  // The name ends with an empty label, then come the type and the class.
  return { name: labels.join(".").toLowerCase(), end: offset + 5 };
}

function answerTo(message: Buffer, text: string | undefined): Buffer {
  const { end } = questionOf(message);
  const header = Buffer.alloc(headerLength);
  message.copy(header, 0, 0, 2);
  // An answer, with recursion available, and its code.
  header.writeUInt16BE(0x81_80 + (text === undefined ? notFound : 0), 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(text === undefined ? 0 : 1, 6);
  const parts = [header, message.subarray(headerLength, end)];
  if (text !== undefined) {
    const texts = (text.match(textPart) ?? []).flatMap((part) => [
      Buffer.from([part.length]),
      Buffer.from(part, "latin1"),
    ]);
    const data = Buffer.concat(texts);
    const record = Buffer.alloc(12);
    // The name of the question, the type, the class, the lifetime, then the length of the texts.
    record.writeUInt16BE(0xc0_0c, 0);
    record.writeUInt16BE(textRecord, 2);
    record.writeUInt16BE(1, 4);
    record.writeUInt16BE(data.length, 10);
    parts.push(record, data);
  }
  return Buffer.concat(parts);
}

// A DNS server on this machine that publishes the keys of the companies, for the tests of a file.
// While `isDown` is true, it fails to answer, as a DNS server in trouble does. It never answers about
// the names that contain `mute`.
export function useCompanyDns(companies: Pick<SigningCompany, "dnsName" | "dnsText">[]) {
  const socket = createSocket("udp4");
  const serverFailure = 2;
  const dns = {
    servers: [] as string[],
    isDown: false,
    questions: 0,
    asked: [] as string[],
    onQuestion: undefined as (() => void) | undefined,
  };
  socket.on("message", (message, from) => {
    dns.questions += 1;
    const { name } = questionOf(message);
    dns.asked.push(name);
    dns.onQuestion?.();
    if (name.includes("mute")) {
      return;
    }
    const answer = answerTo(message, companies.find((c) => c.dnsName === name)?.dnsText);
    if (dns.isDown) {
      answer.writeUInt16BE(0x81_80 + serverFailure, 2);
      answer.writeUInt16BE(0, 6);
    }
    socket.send(
      dns.isDown ? answer.subarray(0, questionOf(message).end) : answer,
      from.port,
      from.address,
    );
  });
  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      socket.bind(0, "127.0.0.1", resolve);
    });
    dns.servers.push(`127.0.0.1:${socket.address().port}`);
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => {
      socket.close(() => {
        resolve();
      });
    });
  });
  return dns;
}
