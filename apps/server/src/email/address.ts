import { domainToASCII } from "node:url";

// The longest address that can be written to (RFC 5321, 4.5.3.1.3, without its brackets).
const maxAddressLength = 254;
// Characters nobody sees: an address that holds one looks like another address.
const invisible = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const domainName = /^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/;

// The domain in its usual form, the one of the DNS, or an empty text when it is not a domain. A
// domain has several forms that lead to the same mailbox, with capitals, accents or invisible
// characters: only one is kept, so a domain in disguise is recognized.
export function usualDomain(written: string): string {
  // domainToASCII only reads what comes before these characters, as in the address of a page: another
  // domain that starts like the real one would become the real one.
  const domain = /[/?#%:\\]/.test(written) ? "" : domainToASCII(written);
  return domainName.test(domain) ? domain : "";
}

// The address in its usual form, or an empty text when nobody can be written to there. It is the one
// that is checked, stored, and whose answers are counted.
export function usualAddress(address: string): string {
  const at = address.lastIndexOf("@");
  const local = address.slice(0, at).toLowerCase();
  const domain = usualDomain(address.slice(at + 1));
  const usual = `${local}@${domain}`;
  const isUsable =
    at > 0 && domain !== "" && !invisible.test(local) && usual.length <= maxAddressLength;
  return isUsable ? usual : "";
}

// The address of a sender or a recipient. Contact forms and some mail clients write an address as the
// name too, without quotes, such as `client@x.example <form@y.example>`: postal-mime then gives no
// address. The one between the brackets is the right one (RFC 5322, 3.4) when the text holds nothing
// else that could be read as an address, a comment or a second person.
const nameThenAddress = /^[^<>,;:()"\\]*<([^\s<>,;:()"\\@]+@[^\s<>,;:()"\\@]+)>\s*$/;
export function addressIn(mailbox: { address?: string }, text: string | undefined): string {
  return usualAddress(mailbox.address || nameThenAddress.exec(text ?? "")?.[1] || "");
}

export const domainOf = (address: string) =>
  address.slice(address.lastIndexOf("@") + 1).toLowerCase();

// Mail services open to everyone: their addresses have nothing in common but the service.
const publicDomains = new Set([
  "aol.com",
  "bbox.fr",
  "club-internet.fr",
  "free.fr",
  "gmail.com",
  "gmx.at",
  "gmx.ch",
  "gmx.com",
  "gmx.de",
  "gmx.fr",
  "gmx.net",
  "googlemail.com",
  "hotmail.be",
  "hotmail.ch",
  "hotmail.co.uk",
  "hotmail.com",
  "hotmail.de",
  "hotmail.es",
  "hotmail.fr",
  "hotmail.it",
  "icloud.com",
  "laposte.net",
  "live.be",
  "live.co.uk",
  "live.com",
  "live.fr",
  "mac.com",
  "mail.com",
  "me.com",
  "msn.com",
  "neuf.fr",
  "numericable.fr",
  "orange.fr",
  "outlook.be",
  "outlook.com",
  "outlook.de",
  "outlook.es",
  "outlook.fr",
  "outlook.it",
  "pm.me",
  "proton.me",
  "protonmail.ch",
  "protonmail.com",
  "rocketmail.com",
  "sfr.fr",
  "skynet.be",
  "telenet.be",
  "wanadoo.fr",
  "web.de",
  "yahoo.co.uk",
  "yahoo.com",
  "yahoo.de",
  "yahoo.es",
  "yahoo.fr",
  "yahoo.it",
  "ymail.com",
]);
export const isPublicDomain = (domain: string) => publicDomains.has(domain);

// One way to write the addresses that lead to the same mailbox: without what follows a "+" and, at
// Gmail, without dots.
export function mailboxOf(address: string): string {
  const untagged = address.toLowerCase().replace(/\+[^@]*(?=@)/, "");
  return /@g(?:oogle)?mail\.com$/.test(untagged)
    ? `${untagged.slice(0, untagged.indexOf("@")).replaceAll(".", "")}@gmail.com`
    : untagged;
}
