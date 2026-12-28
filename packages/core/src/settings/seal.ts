import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

// The keys of the channels that an administrator gives in the web interface, kept encrypted in the
// database: a copy of the database alone, such as a backup, gives access to no Slack and no mailbox.
// AES-256-GCM, which also refuses a text that was changed (NIST SP 800-38D).
const algorithm = "aes-256-gcm";
const keyBytes = 32;
// The size the standard recommends, drawn again for each text.
const nonceBytes = 12;
const tagBytes = 16;
const version = "v1";

export interface Sealer {
  // The context is what the text goes with, such as the server it signs in to. It is not hidden, and the
  // text only opens with the same one: nobody can move it elsewhere in the database.
  seal: (text: string, context: string) => string;
  // Undefined when it cannot be read: it was sealed with another secret, or changed since.
  open: (sealed: string, context: string) => string | undefined;
}

// The secret is a random value of the installation: a key of the right size is derived from it, for this
// use only (RFC 5869).
export function createSealer(secret: string): Sealer {
  const key = Buffer.from(hkdfSync("sha256", secret, "", `kira settings ${version}`, keyBytes));
  return {
    seal: (text, context) => {
      const nonce = randomBytes(nonceBytes);
      const cipher = createCipheriv(algorithm, key, nonce, { authTagLength: tagBytes });
      cipher.setAAD(Buffer.from(context));
      const sealed = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
      return `${version}.${Buffer.concat([nonce, cipher.getAuthTag(), sealed]).toString("base64url")}`;
    },
    open: (sealed, context) => {
      const [given, body = ""] = sealed.split(".");
      const bytes = Buffer.from(body, "base64url");
      if (given !== version || bytes.length < nonceBytes + tagBytes) {
        return undefined;
      }
      const decipher = createDecipheriv(algorithm, key, bytes.subarray(0, nonceBytes), {
        authTagLength: tagBytes,
      });
      decipher.setAAD(Buffer.from(context));
      decipher.setAuthTag(bytes.subarray(nonceBytes, nonceBytes + tagBytes));
      try {
        const text = decipher.update(bytes.subarray(nonceBytes + tagBytes));
        return Buffer.concat([text, decipher.final()]).toString("utf8");
      } catch {
        return undefined;
      }
    },
  };
}
