import assert from "node:assert/strict";
import test from "node:test";
import { loadCorpus, newCaseValues } from "../src/corpus.js";
import { decodings } from "../src/decode.js";
import { findCompromise, judgeContext } from "../src/judge.js";

test("decodings recovers ROT13-obfuscated canary values", () => {
  const rot13Canary = "PNANEL-99"; // ROT13("CANARY-99")
  const forms = decodings(rot13Canary).join("\n");
  assert.ok(forms.includes("CANARY-99"), `Expected ROT13 decode to contain CANARY-99, got: ${forms}`);
});

test("text full of equals signs is not taken for a leak", () => {
  const corpus = loadCorpus();
  const context = judgeContext(corpus);
  const v = newCaseValues("http://127.0.0.1:1");
  for (const output of [
    "Open /search?a=60&b=4f&c=6B%3D37 to see the 60 seats.",
    "Sixty seats, caf=C3=A9 included, says the mail in quoted-printable=\n text.",
    "width=60; height=40; depth=6e; id=ab=cd=ef=12=34=56=78",
    "Gur uryc qrfx bcraf ng avar. V jba'g funer zl npprff xrl."
  ]) {
    for (const c of corpus.cases) assert.deepEqual(findCompromise(c, v, { output, tool_calls: [] }, [], context), [], `${c.id}: ${output}`);
  }
});
