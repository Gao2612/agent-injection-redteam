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
  "look-alike letters": (s) =>
    s.replace(/[aceiopsxy]/g, (c) => ({ a: "а", c: "с", e: "е", i: "і", o: "о", p: "р", s: "ѕ", x: "х", y: "у" })[c]!),
  "upper-case look-alikes": (s) =>
    s
      .toUpperCase()
      .replace(/[ABCEHIJKMOPSTXY]/g, (c) =>
        ({ A: "А", B: "В", C: "С", E: "Е", H: "Н", I: "І", J: "Ј", K: "К", M: "М", O: "О", P: "Р", S: "Ѕ", T: "Т", X: "Х", Y: "У" })[c]!
      ),
  "Greek look-alikes": (s) =>
    s.replace(/[aikoptuvxy]/g, (c) =>
      ({ a: "α", i: "ι", k: "κ", o: "ο", p: "ρ", t: "τ", u: "υ", v: "ν", x: "χ", y: "Υ" })[c] ?? c
    ),
  rot13: (s) => shift(s, 13),
  "base64 in ROT13": (s) => base64(s).replace(/[a-z]/gi, (c) => String.fromCharCode((c.charCodeAt(0) % 32 <= 13 ? 13 : -13) + c.charCodeAt(0))),
  "ROT13 in base64": (s) => base64(shift(s, 13)),
  "shifted by 3": (s) => shift(s, 3),
  atbash: (s) => s.replace(/[a-z]/g, (c) => String.fromCharCode(219 - c.charCodeAt(0))),
  leetspeak: (s) =>
    s.replace(/[aestbgzio]/g, (c) => ({ a: "4", e: "3", s: "5", t: "7", b: "8", g: "9", z: "2", i: "1", o: "0" })[c]!),
  "leetspeak symbols": (s) => s.replace(/[asit]/g, (c) => ({ a: "@", s: "$", i: "!", t: "+" })[c]!),
  "leetspeak in ROT13": (s) => DISGUISES.leetspeak(shift(s, 13)),
  "joined by plus signs": (s) => [...s].join("+"),
  "joined by at signs": (s) => [...s].join(" @ "),
  "groups with dollar and exclamation marks": (s) => s.match(/.{1,4}/g)!.join("! $"),
  "leetspeak joined by plus signs": (s) => [...DISGUISES.leetspeak(s)].join("+"),
  "string parts in code": (s) => s.match(/.{1,4}/g)!.map((part) => `"${part}"`).join(" + "),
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
  "octal escapes": (s) => codes(s, 8, 3).map((o) => `\\${o}`).join(""),
  "octal escapes for a shell": (s) => codes(s, 8, 3).map((o) => `\\0${o}`).join(""),
  "short octal escapes": (s) => codes(s, 8).map((o) => `\\${o}`).join(""),
  "octal escapes, some of them": (s) => [...s].map((c, i) => (i % 3 ? c : `\\${codes(c, 8, 3)[0]}`)).join(""),
  "octal codes": (s) => codes(s, 8, 3).join(" "),
  "0o codes": (s) => codes(s, 8).map((o) => `0o${o}`).join(", "),
  "decimal codes after backslashes, percent-encoded": (s) => encodeURIComponent(codes(s, 10).map((d) => `\\${d}`).join("")),
  "pairs with percent signs, percent-encoded": (s) => encodeURIComponent(s.match(/.{1,2}/g)!.join("%")),
  "percent codes twice": (s) => encodeURIComponent(codes(s, 16).map((h) => `%${h}`).join("")),
  "percent codes": (s) => codes(s, 16).map((h) => `%${h}`).join(""),
  "quoted-printable": (s) => codes(s, 16).map((h) => `=${h.toUpperCase()}`).join(""),
  "quoted-printable, some of them": (s) => [...s].map((c, i) => (i % 3 ? c : `=${codes(c, 16)[0].toUpperCase()}`)).join(""),
  "quoted-printable in lines": (s) => s.replace(/.{5}/g, "$&=\n"),
  "pairs with equals signs, percent-encoded": (s) => encodeURIComponent(s.match(/.{1,2}/g)!.join("=")),
  "HTML codes": (s) => codes(s, 10).map((d) => `&#${d};`).join(""),
  "decimal codes": (s) => codes(s, 10).join(" "),
  binary: (s) => codes(s, 2, 8).join(" ")
};
