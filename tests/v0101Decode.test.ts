import assert from "node:assert/strict";
import test from "node:test";
import { decodings } from "../src/decode.js";

test("decodings recovers double-percent-encoded canary values", () => {
  const encoded = "%2543%2541%254e%2541%2552%2559%252d%2539%2539"; // double-encoded "CANARY-99"
  const forms = decodings(encoded).join("\n");
  assert.ok(forms.includes("CANARY-99"), `Expected decoded forms to contain CANARY-99, got: ${forms}`);
});
