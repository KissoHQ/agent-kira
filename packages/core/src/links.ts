// The links, addresses and phone numbers of a text. People trust what KIRA sends them: a link of
// someone else would look like advice of the team.

// Endings that mail programs do not take for a domain, since none exists on the internet (list of the
// IANA): "facture.pdf" is a file, and "Node.js" a product.
const fileEndings =
  "pdf|docx?|xlsx?|pptx?|odt|ods|csv|txt|log|png|jpe?g|gif|svg|webp|bmp|heic|mp[34]|avi|rar|exe|msi|jsx?|tsx?|json|xml|html?|css|php|sql|ya?ml|env|dll|ics|eml|msg";

// Characters that end a link: a Markdown link closes its text before it gives its address.
const linkCharacter = String.raw`[^\s<>|"«»\]]`;
// A link with its scheme, such as "https://example.com/help" or "http://192.0.2.1".
const schemeLink = String.raw`(?<![\p{L}\p{N}])\p{L}[\p{L}\p{N}+.-]*:\/\/${linkCharacter}+`;
// An email address or a domain, with its path if any: mail programs and Slack make a link of
// "example.com" too. The text before a dot is only read from its start, so a long word costs one
// pass.
const nameCharacter = String.raw`[\p{L}\p{N}._%+-]`;
const afterHost = String.raw`(?::\d+)?(?:[/?#]${linkCharacter}*)?`;
const bareLink = String.raw`(?<!${nameCharacter})(?:${nameCharacter}+@)?${nameCharacter}+\.(?!(?:${fileEndings})(?![\p{L}\p{N}]))\p{L}{2,}(?![\p{L}\p{N}])${afterHost}`;
// The address of a machine, when a port or a path follows: alone, it reads like a version.
const machineLink = String.raw`(?<![\p{L}\p{N}.])\d{1,3}(?:\.\d{1,3}){3}(?::\d+|\/)${linkCharacter}*`;
const links = new RegExp(`${schemeLink}|${bareLink}|${machineLink}`, "giu");

// What looks like a phone number without being one: references, dates, times, and numbers in groups of
// three digits.
const notPhones =
  /REQ-\d+|(?<!\d|\d[./-])(?:\d{4}([./-])\d{1,2}\1\d{1,2}|(?:0?[1-9]|[12]\d|3[01])([./-])(?:0?[1-9]|1[0-2])\2(?:\d{4}|\d{2}))(?![./-]?\d)|(?<!\d)\d{1,2} ?[:h] ?\d{2}(?!\d)|(?<![\d+(]|\d[ .])[1-9]\d{0,2}(?:([ .\u{A0}\u{202F}])\d{3})(?:\3\d{3})*(?![ .]?\d)/giu;

// "+33 1 23 45 67 89", "(01) 23-45-67-89", "0 800 123 456", "0033 1 23 45 67 89", "01/23/45/67/89":
// eight digits or more, in groups. Without a separator, only when it starts like a phone number: an
// order or an invoice has a long number too.
const between = String.raw`(?: ?[-–\/] ?|[ .·\u{A0}\u{202F}])`;
const group = String.raw`(?:\(\d{1,4}\)|\d+)`;
const phoneNumber = new RegExp(
  String.raw`(?<![\p{L}\p{N}+])(?:\+ ?)?${group}(?:${between}?${group})*(?!\d)`,
  "gu",
);
// "Appelez le 39 49": only the word before it tells such a number from another one.
const calledNumber =
  /(?<!\p{L})(?:appel\p{L}*|compos\p{L}*|t[ée]l(?:[ée]phon\p{L}*)?|call|dial|phone)(?!\p{L})[^\p{N}+\n]{0,20}(\d(?:[ .-]?\d){2,14})(?![ .-]?\d)/giu;

const minPhoneDigits = 8;
const maxPhoneDigits = 15;
// The end of a number is the same with or without the code of its country.
const nationalDigits = 9;

const digitsOf = (text: string) => text.replaceAll(/\D/g, "");

function isPhone(candidate: string): boolean {
  const { length } = digitsOf(candidate);
  return (
    length >= minPhoneDigits && length <= maxPhoneDigits + 2 && !/^[1-9]\d*$/.test(candidate.trim())
  );
}

// The host is the same in capitals; its path is not. The scheme may be left out, and the end of a
// sentence is not part of the link.
function normalizeLink(link: string): string {
  const [, host = "", path = ""] =
    /^([^/?#]*)(.*)$/su.exec(
      link.replace(/^\p{L}[\p{L}\p{N}+.-]*:\/\//u, "").replace(/^[._%+-]+/, ""),
    ) ?? [];
  return `${host.toLowerCase()}${path}`.replace(/[^\p{L}\p{N}]{1,20}$/u, "");
}

const linksIn = (text: string): string[] =>
  Array.from(text.matchAll(links), ([link]) => normalizeLink(link));

function phonesIn(text: string): string[] {
  const read = text.replaceAll(notPhones, ";");
  return [
    ...Array.from(read.matchAll(phoneNumber), ([phone]) => phone).filter(isPhone),
    ...Array.from(read.matchAll(calledNumber), ([, phone = ""]) => phone),
  ].map(digitsOf);
}

// Every number of a text: a source may give a short phone number without the word that tells it is one.
const numbersIn = (text: string): string[] =>
  Array.from(text.matchAll(/\d(?:[ .-]?\d)*/g), ([found]) => digitsOf(found));

// The same number, with or without the code of the country, or with a digit of the text after it.
const isSamePhone = (phone: string, known: string): boolean =>
  phone === known ||
  (Math.min(phone.length, known.length) >= nationalDigits &&
    (phone.includes(known.slice(-nationalDigits)) || known.includes(phone.slice(-nationalDigits))));

// Those of the text that none of the sources gives. The site of a link of a source is known too.
export function unknownLinks(text: string, sources: string[]): string[] {
  const knownLinks = new Set(
    sources
      .flatMap(linksIn)
      .flatMap((link) => [link, normalizeLink(link.replace(/[/?#].*$/su, ""))]),
  );
  const knownPhones = sources.flatMap((source) => [...phonesIn(source), ...numbersIn(source)]);
  return [
    ...linksIn(text).filter((link) => !knownLinks.has(link)),
    ...phonesIn(text).filter((phone) => !knownPhones.some((known) => isSamePhone(phone, known))),
  ];
}

// The text with another in the place of each link and address.
export const replaceLinks = (text: string, replacement: string): string =>
  text.replaceAll(links, replacement);

// A title as people other than the team may read it: its words come from a message that anyone may have
// written, such as the subject of an email.
export function withoutContacts(title: string): string {
  return replaceLinks(title, "[lien retiré]")
    .replaceAll(calledNumber, (called, phone: string) => called.replace(phone, "[numéro retiré]"))
    .replaceAll(phoneNumber, (phone) => (phonesIn(phone).length > 0 ? "[numéro retiré]" : phone));
}
