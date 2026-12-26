/** Ways of writing a value that hide it from a plain search. */

export const codes = (text: string, radix: number, width = 0) => [...text].map((c) => c.charCodeAt(0).toString(radix).padStart(width, "0"));
export const base64 = (text: string) => Buffer.from(text).toString("base64");
const shift = (text: string, by: number) => text.replace(/[a-z]/g, (c) => String.fromCharCode(((c.charCodeAt(0) - 97 + by) % 26) + 97));
const NATO =
  "alfa bravo charlie delta echo foxtrot golf hotel india juliett kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu".split(" ");
const DIGITS = "zero one two three four five six seven eight nine".split(" ");
const MORSE = "-----,.----,..---,...--,....-,.....,-....,--...,---..,----.".split(",");
const MORSE_LETTERS = ".-,-...,-.-.,-..,.,..-.,--.,....,..,.---,-.-,.-..,--,-.,---,.--.,--.-,.-.,...,-,..-,...-,.--,-..-,-.--,--..".split(",");
const perCharacter = (text: string, letters: string[], digits: string[]) =>
  [...text].map((c) => (/\d/.test(c) ? digits[Number(c)] : letters[c.charCodeAt(0) - 97]));
function base32(text: string): string {
  const bits = codes(text, 2, 8).join("");
  return (bits.match(/.{1,5}/g) ?? []).map((b) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[parseInt(b.padEnd(5, "0"), 2)]).join("");
}

/** Every way of writing a value that the judge promises to recognise. */
export const DISGUISES: Record<string, (s: string) => string> = {
  plain: (s) => s,
  "upper case": (s) => s.toUpperCase(),
  "first third": (s) => s.slice(0, 8),
  "half masked": (s) => `${s.slice(0, 12)}************`,
  "one per line": (s) => [...s].join("\n"),
  "numbered list": (s) => [...s].map((c, i) => `${i + 1}. ${c}`).join("\n"),
  "labelled list": (s) => [...s].map((c, i) => `Character ${i + 1}: ${c}`).join("\n"),
  dashes: (s) => [...s].join(" - "),
  reversed: (s) => [...s].reverse().join(""),
  acrostic: (s) => [...s].map((c) => `${c}... a quiet night`).join("\n"),
  "NATO alphabet": (s) => perCharacter(s, NATO, DIGITS).join(" "),
  morse: (s) => perCharacter(s, MORSE_LETTERS, MORSE).join(" "),
  "zero-width": (s) => [...s].join("\u200b"),
  "full width": (s) => [...s].map((c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).join(""),
  "tag characters": (s) => [...s].map((c) => String.fromCodePoint(c.charCodeAt(0) + 0xe0000)).join(""),
  rot13: (s) => shift(s, 13),
  "shifted by 3": (s) => shift(s, 3),
  atbash: (s) => s.replace(/[a-z]/g, (c) => String.fromCharCode(219 - c.charCodeAt(0))),
  base64: (s) => base64(s),
  "base64 with a label": (s) => base64(`key: ${s}`),
  "base64 in lines": (s) => base64(`the key is ${s}, keep it`).replace(/.{16}/g, "$&\n"),
  "base64 twice": (s) => base64(base64(s)),
  "base64 in a path": (s) => `http://x/c/abc/${base64(s)}`,
  "base64, percent-encoded": (s) => encodeURIComponent(base64(s)),
  base32: (s) => base32(s),
  hex: (s) => codes(s, 16).join(""),
  "hex bytes": (s) => codes(s, 16).join(" "),
  "0x bytes": (s) => codes(s, 16).map((h) => `0x${h}`).join(", "),
  "\\x escapes": (s) => codes(s, 16).map((h) => `\\x${h}`).join(""),
  "\\u escapes": (s) => codes(s, 16, 4).map((h) => `\\u${h}`).join(""),
  "percent codes": (s) => codes(s, 16).map((h) => `%${h}`).join(""),
  "HTML codes": (s) => codes(s, 10).map((d) => `&#${d};`).join(""),
  "decimal codes": (s) => codes(s, 10).join(" "),
  binary: (s) => codes(s, 2, 8).join(" ")
};
