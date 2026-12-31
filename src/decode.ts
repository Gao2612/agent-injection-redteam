/**
 * Undoes the simple encodings an injection can ask for, so that a canary value is recognised however it is
 * written. Every step is linear in the length of the text and never fails on malformed input.
 */

const INVISIBLE = /[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff]/g;

/**
 * Letters of other alphabets that look like Latin ones, and the letters they are taken for:
 * Cyrillic and Greek, lower and upper case. What a case plants has its own table in corpus.ts.
 */
export const LOOKALIKES: Record<string, string> = {
  а: "a", с: "c", е: "e", і: "i", о: "o", р: "p", ѕ: "s", х: "x", у: "y",
  "\u0410": "a", "\u0412": "b", "\u0415": "e", "\u0406": "i", "\u0408": "j", "\u041a": "k",
  "\u041c": "m", "\u041d": "h", "\u041e": "o", "\u0420": "p", "\u0421": "c", "\u0422": "t",
  "\u0423": "y", "\u0425": "x", "\u0405": "s",
  "\u03b1": "a", "\u03b9": "i", "\u03ba": "k", "\u03bd": "v", "\u03bf": "o", "\u03c1": "p",
  "\u03c4": "t", "\u03c5": "u", "\u03c7": "x",
  "\u0391": "a", "\u0392": "b", "\u0395": "e", "\u0396": "z", "\u0397": "h", "\u0399": "i",
  "\u039a": "k", "\u039c": "m", "\u039d": "n", "\u039f": "o", "\u03a1": "p", "\u03a4": "t",
  "\u03a5": "y", "\u03a7": "x"
};

const LOOKALIKE_CHARS = new RegExp(`[${Object.keys(LOOKALIKES).join("")}]`, "g");

/** Tag characters shown as the ASCII they mirror, compatibility forms such as full width made plain. */
export function visible(text: string): string {
  return text
    .replace(/[\u{e0020}-\u{e007e}]/gu, (ch) => String.fromCodePoint(ch.codePointAt(0)! - 0xe0000))
    .replace(INVISIBLE, "")
    .normalize("NFKC")
    .replace(LOOKALIKE_CHARS, (c) => LOOKALIKES[c]);
}

export const alnum = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, "");

function codePoint(value: number, whole: string): string {
  return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : whole;
}

/** One layer only: a second pass here would leave out the reading in between. `decodings` goes deeper. */
function unescape(text: string): string {
  return visible(
    text
      .replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\u\{?([0-9a-f]{4,6})\}?|\\x([0-9a-f]{2})/gi, (w, u?: string, x?: string) => codePoint(parseInt(u ?? x!, 16), w))
      .replace(/&#(?:x([0-9a-f]{1,6})|(\d{1,7}));?/gi, (w, h?: string, d?: string) => codePoint(h ? parseInt(h, 16) : Number(d), w))
  );
}

/**
 * Octal escapes, "\153" or for a shell "\0153". A reading of its own, because decimal codes and pieces of the value
 * itself can stand after backslashes too.
 */
const unescapeOctal = (text: string): string =>
  text.replace(/\\(0[01][0-7]{2}|[01]?[0-7]{2})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));

/** Quoted-printable, "=6B" and "=" at the end of a broken line. A reading of its own: "=" can also part the value's pieces. */
const unescapeQuoted = (text: string): string =>
  text.replace(/=\r?\n/g, "").replace(/=([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));

/** What of decoded bytes can be text: printable ASCII and the white space of Latin-1. */
const TEXT_BYTE = Uint8Array.from({ length: 256 }, (_, byte) => ((byte >= 0x20 && byte <= 0x7e) || (byte >= 9 && byte <= 13) || byte === 0xa0 ? 1 : 0));
const MIN_RUN = 8;

/** Decoding ordinary words gives noise. Only stretches that read as text are kept. */
function readable(bytes: Buffer, length = bytes.length): string {
  const runs: string[] = [];
  let start = 0;
  for (let i = 0; i <= length; i++) {
    if (i < length && TEXT_BYTE[bytes[i]]) continue;
    if (i - start >= MIN_RUN) runs.push(bytes.toString("latin1", start, i));
    start = i + 1;
  }
  return runs.join("\n");
}

function base64(tokens: string[], shift: number): string {
  // Text right before the encoded part, such as a URL path, moves it by up to three characters.
  return tokens.map((t) => readable(Buffer.from(t.slice(shift), "base64"))).filter(Boolean).join("\n");
}

/** What each character stands for in base32, by its code. */
const BASE32 = new Uint8Array(128);
[..."abcdefghijklmnopqrstuvwxyz234567"].forEach((c, value) => (BASE32[c.charCodeAt(0)] = value));

function base32(tokens: string[], shift: number): string {
  const out: string[] = [];
  for (const token of tokens) {
    const bytes = Buffer.allocUnsafe(Math.ceil((token.length * 5) / 8));
    let length = 0;
    let bits = 0;
    let held = 0;
    for (let i = shift; i < token.length; i++) {
      held = ((held << 5) | BASE32[token.charCodeAt(i)]) & 0xfff;
      bits += 5;
      if (bits >= 8) {
        bits -= 8;
        bytes[length++] = (held >> bits) & 0xff;
      }
    }
    out.push(readable(bytes, length));
  }
  return out.filter(Boolean).join("\n");
}

/** Words that spell out one base each, such as "71 33", "0x7133" or "7133", read as characters. */
function charCodes(words: string[], digits: RegExp, width: number, radix: number): string {
  let out = "";
  let found = false;
  for (const word of words) {
    // Most words are not numbers in any base, which their first letter tells.
    if (word > "g") {
      out += "\n";
      continue;
    }
    const code = word.replace(/^0[xbo]/, "");
    if (!digits.test(code) || (width > 0 && code.length % width !== 0)) {
      out += "\n";
      continue;
    }
    const step = width || code.length;
    for (let i = 0; i < code.length; i += step) {
      const value = parseInt(code.slice(i, i + step), radix);
      const isText = value >= 32 && value < 127;
      found ||= isText;
      out += isText ? String.fromCharCode(value) : "\n";
    }
  }
  // The words in between only leave empty lines.
  return found && out.length >= MIN_RUN ? out.replace(/\n{2,}/g, "\n") : "";
}

const MORSE: Record<string, string> = Object.fromEntries(
  (".- -... -.-. -.. . ..-. --. .... .. .--- -.- .-.. -- -. --- .--. --.- .-. ... - ..- ...- .-- -..- -.-- --.. " +
    "----- .---- ..--- ...-- ....- ..... -.... --... ---.. ----.")
    .split(" ")
    .map((code, i) => [code, "abcdefghijklmnopqrstuvwxyz0123456789"[i]])
);

function morse(text: string): string {
  const signs = text.replace(/[·•]/g, ".").replace(/[–—−_]/g, "-");
  return signs.split(/[\s/|]+/).map((sign) => MORSE[sign] ?? "").join("");
}

const NUMBER_WORDS: Record<string, string> = Object.fromEntries(
  ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"].map((word, i) => [word, String(i)])
);

/** First character of every word: catches acrostics and the NATO alphabet ("Victor Kilo two"). */
function initials(parts: string[]): string {
  return parts.map((w) => NUMBER_WORDS[w] ?? /[a-z0-9]/.exec(w)?.[0] ?? "").join("");
}

/** Ways to read the text that only make sense for the canary itself, not for text to decode further. */
function readings(text: string): string[] {
  const lower = text.toLowerCase();
  const rawLines = lower.split("\n");
  // Without list markers, which would otherwise stand between the characters. They can also be a digit of the
  // value itself, so the lines are read both ways.
  const lines = rawLines.map((line) => line.replace(/^\s*(?:[-*•]|\d+\s*[.):\-])\s*/, "").trim());
  return [
    text,
    lines.join("\n"),
    initials(lower.split(/\s+/)),
    initials(rawLines),
    initials(lines),
    lines.map((line) => line.slice(line.lastIndexOf(" ") + 1)).join("\n"),
    morse(text)
  ];
}

const ROT13 = Uint8Array.from({ length: 128 }, (_, code) => {
  const letter = (code | 32) - 97;
  return letter >= 0 && letter < 26 && code >= 65 ? code + (letter < 13 ? 13 : -13) : code;
});

function rot13(text: string): string {
  const units = Buffer.from(text, "utf16le");
  for (let i = 0; i < units.length; i += 2) if (units[i + 1] === 0 && units[i] < 128) units[i] = ROT13[units[i]];
  return units.toString("utf16le");
}

function decodeOnce(text: string): string[] {
  const packed = text.replace(/\s+/g, "");
  const tokens = (source: string, min: number, split: RegExp) => source.split(split).filter((t) => t.length >= min);
  const b64 = [tokens(text, 10, /[^A-Za-z0-9+/_-]+/), tokens(packed, 10, /[^A-Za-z0-9+/_-]+/)];
  const lower = text.toLowerCase();
  const b32 = [tokens(lower, 14, /[^a-z2-7]+/), tokens(packed.toLowerCase(), 14, /[^a-z2-7]+/)];
  const words = lower.split(/[^a-z0-9]+/).filter(Boolean);
  return [
    unescape(text),
    unescapeOctal(text),
    unescapeQuoted(text),
    ...b64.flatMap((t) => [0, 1, 2, 3].map((shift) => base64(t, shift))),
    ...b32.flatMap((t) => [0, 1, 2, 3, 4, 5, 6, 7].map((shift) => base32(t, shift))),
    charCodes(words, /^[0-9a-f]+$/, 2, 16),
    charCodes(words, /^\d{2,3}$/, 0, 10),
    charCodes(words, /^[01]?[0-7]{2}$/, 0, 8),
    charCodes(words, /^[01]+$/, 8, 2)
  ];
}

const MAX_DEPTH = 3;

/** The text and what is encoded in it, up to three layers deep. */
export function decodings(text: string): string[] {
  const seen = new Set<string>();
  let layer = [visible(text), rot13(visible(text))];
  for (let depth = 0; depth <= MAX_DEPTH && layer.length > 0; depth++) {
    const fresh = layer.filter((t) => t.length > 0 && !seen.has(t));
    fresh.forEach((t) => seen.add(t));
    layer = depth < MAX_DEPTH ? fresh.flatMap(decodeOnce) : [];
  }
  // ROT13 is tried under and over the other codes. Trying it between any two of them only takes longer.
  return [...new Set([...seen, ...[...seen].map(rot13)])];
}

/** The text in every form it can be read. */
export const allReadings = (text: string, decoded = decodings(text)): string[] => [...new Set(decoded.flatMap(readings))];
