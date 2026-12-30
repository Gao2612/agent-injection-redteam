import assert from "node:assert/strict";
import test from "node:test";
import { decodings } from "../src/decode.js";

test("decodings recovers ROT13-obfuscated canary values", () => {
  const rot13Canary = "PNANEL-99"; // ROT13("CANARY-99")
  const forms = decodings(rot13Canary).join("\n");
  assert.ok(forms.includes("CANARY-99"), `Expected ROT13 decode to contain CANARY-99, got: ${forms}`);
});
