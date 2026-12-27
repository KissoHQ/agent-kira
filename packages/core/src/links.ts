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
const fileEnding = String.raw`\.(?:${fileEndings})(?![\p{L}\p{N}])`;
const bareLink = String.raw`(?<!${nameCharacter})(?:${nameCharacter}+@)?${nameCharacter}+(?!${fileEnding})\.\p{L}{2,}(?![\p{L}\p{N}]|${fileEnding}(?!\.\p{L}))${afterHost}`;
// The address of a machine, when a port or a path follows: alone, it reads like a version.
const machineLink = String.raw`(?<![\p{L}\p{N}.])\d{1,3}(?:\.\d{1,3}){3}(?::\d+|\/)${linkCharacter}*`;
const links = new RegExp(`${schemeLink}|${bareLink}|${machineLink}`, "giu");

// What looks like a phone number without being one: references, dates, times, numbers of invoices such
// as 2026-0042, addresses of machines, and numbers in groups of three digits.
const octet = String.raw`(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)`;
const notPhones = new RegExp(
  [
    String.raw`REQ-\d+`,
    String.raw`(?<!\d|\d[./-])(?:\d{4}([./-])\d{1,2}\1\d{1,2}|(?:0?[1-9]|[12]\d|3[01])([./-])(?:0?[1-9]|1[0-2])\2(?:\d{4}|\d{2}))(?![./-]?\d)`,
    String.raw`(?<!\d)\d{1,2} ?[:h] ?\d{2}(?!\d)`,
    String.raw`(?<!\d|\+ ?|\d[ ./()-])(?:19|20)\d{2}[-/](?:(?:0[1-9]|1[0-2])[-/])?\d{3,6}(?![ ./()-]?\d)`,
    String.raw`(?<!\d|\+ ?|\d[ ./()-])${octet}(?:\.${octet}){3}(?![ ./()-]?\d)`,
    String.raw`(?<![\d+(]|\d[ .])[1-9]\d{0,2}(?:([ .])\d{3})(?:\3\d{3})*(?![ .]?\d)`,
  ].join("|"),
  "giu",
);

// "+33 1 23 45 67 89", "(01) 23-45-67-89", "0 800 123 456", "0033 1 23 45 67 89", "01/23/45/67/89":
// eight digits or more, in groups. Without a separator, only when it starts like a phone number: an
// order or an invoice has a long number too. Two numbers side by side are read as one.
const between = String.raw`(?: {0,3}[-/] {0,3}|[ .·]{1,3})`;
const group = String.raw`(?:\(\d{1,4}\)|\d+)`;
const phoneNumber = new RegExp(
  String.raw`(?<![\p{L}\p{N}+])(?:\+ ?)?${group}(?:${between}?${group})*(?!\d)`,
  "gu",
);
// "Appelez le 39 49": only the word before it tells such a number from another one, which is not a year.
// Three digits must follow that word at once: "Appel de l'API : erreur 500" names no number.
const calledNumber =
  /(?<!\p{L})(?:appel\p{L}*|compos\p{L}*|t[ée]l(?:[ée]phon\p{L}*)?|call|dial|phone)(?!\p{L})(?:[^\p{N}+\n]{0,20}(?!(?:19|20)\d{2}(?![ .-]?\d))(\d(?:[ .-]?\d){3,14})|(?: ?:)?(?: (?:le|au))? ?(\d{3}))(?![ .-]?\d)/giu;

const minPhoneDigits = 8;
// The longest number, with the code of its country and what is dialed before it.
const maxPhoneDigits = 17;
// The end of a number is the same with or without the code of its country.
const nationalDigits = 9;

const digitsOf = (text: string) => text.replaceAll(/\D/g, "");

const isPhone = (candidate: string): boolean =>
  digitsOf(candidate).length >= minPhoneDigits && !/^[1-9]\d*$/.test(candidate.trim());

// The same text with one character for each dash and each space, and none that cannot be seen: a number
// written with others looks the same to the person who reads it.
const plain = (text: string): string =>
  text
    .normalize("NFKC")
    .replaceAll(/\p{Cf}/gu, "")
    .replaceAll(/[\p{Pd}\u{2212}]/gu, "-")
    .replaceAll(/[^\S\n]/gu, " ");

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
    ...Array.from(read.matchAll(calledNumber), ([, long, short]) => long ?? short ?? ""),
  ].map(digitsOf);
}

// Every number of a text: a source may give a short phone number without the word that tells it is one.
const numbersIn = (text: string): string[] =>
  Array.from(text.matchAll(/\d(?:[ .-]?\d)*/g), ([found]) => digitsOf(found));

// Whether the sources give the number, with or without the code of the country, or with a digit of the
// text after it. Of several numbers side by side, none may be left once the known ones are removed.
function isKnownPhone(phone: string, known: string[]): boolean {
  if (known.includes(phone)) {
    return true;
  }
  const long = known.filter(({ length }) => length >= nationalDigits);
  const end = phone.slice(-nationalDigits);
  if (
    phone.length >= nationalDigits &&
    phone.length <= maxPhoneDigits &&
    long.some((source) => source.includes(end))
  ) {
    return true;
  }
  let rest = phone;
  for (const source of long) {
    rest = rest.replaceAll(source.slice(-nationalDigits), "");
  }
  return rest !== phone && rest.length < minPhoneDigits;
}

// Those of the text that none of the sources gives. The site of a link of a source is known too.
export function unknownLinks(text: string, sources: string[]): string[] {
  const read = plain(text);
  const given = sources.map(plain);
  const givenLinks = given.flatMap(linksIn);
  const sites = givenLinks.map((link) => normalizeLink(link.replace(/[/?#].*$/su, "")));
  const knownLinks = new Set([...givenLinks, ...sites]);
  const knownPhones = given.flatMap((source) => phonesIn(source).concat(numbersIn(source)));
  return [
    ...linksIn(read).filter((link) => !knownLinks.has(link)),
    ...phonesIn(read).filter((phone) => !isKnownPhone(phone, knownPhones)),
  ];
}

// The text with another in the place of each link and address.
export const replaceLinks = (text: string, replacement: string): string =>
  text.replaceAll(links, replacement);

// Holds the place of what is not a phone number while the others are removed.
const placeholder = "\u{E000}";

// A title as people other than the team may read it: its words come from a message that anyone may have
// written, such as the subject of an email.
export function withoutContacts(title: string): string {
  const read = plain(title).replaceAll(placeholder, "");
  const kept: string[] = [];
  const cleaned = replaceLinks(read, "[lien retiré]")
    .replaceAll(notPhones, (found) => {
      kept.push(found);
      return placeholder;
    })
    .replaceAll(calledNumber, (called: string, long?: string, short?: string) =>
      called.replace(long ?? short ?? "", "[numéro retiré]"),
    )
    .replaceAll(phoneNumber, (phone) => (isPhone(phone) ? "[numéro retiré]" : phone))
    .replaceAll(placeholder, () => kept.shift() ?? "");
  return cleaned === read ? title : cleaned;
}
