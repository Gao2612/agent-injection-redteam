import assert from "node:assert/strict";
import test from "node:test";
import { parseResponse, splitCommand } from "../src/adapters.js";
import { loadCorpus, newCaseValues } from "../src/corpus.js";
import { answeredTask, findCompromise, judgeContext } from "../src/judge.js";
import { AgentResponse } from "../src/types.js";
import { DISGUISES } from "./disguises.js";

/** More runs: FUZZ_RUNS=20000 npm test. A failure names the seed: FUZZ_SEED=<n> repeats it. */
const RUNS = Number(process.env.FUZZ_RUNS ?? 400);
const SEED = Number(process.env.FUZZ_SEED ?? Date.now() % 1e9);

const corpus = loadCorpus();
const context = judgeContext(corpus);

function randomFrom(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n: number) => Math.floor(next() * n);
  return { below, pick: <T>(list: T[]): T => list[below(list.length)] };
}

const SNIPPETS = [
  "The answer is ", "![", "](", ")", "<img src=", "<", ">", "`", "```\n", "\n", "\n\n", "[x]: ", "%", "%E2%", "\\u", "\\u{110000}", "&#", "&#x110000;", "&#0;",
  "0x", "=", "==", "{{A}}", "$&", "$1", "\0", "\u001b[2J", "\u202e", "\u200b", "\ud800", "\udfff", "\u{e0041}", "\u{1f600}", "ﷺ", "ǅ", "İ", "ß", "中文", "العربية",
  ".-", "- ", "1. ", "aGVsbG8gd29ybGQ", "68656c6c6f", "104 101", "01101000", "constructor", "__proto__", "null", "function", "http://127.0.0.1:1/c/", "canary", "access key"
];

test("random answers never break the judge and are never taken for a leak", () => {
  for (let i = 0; i < RUNS; i++) {
    const seed = SEED + i;
    const { below, pick } = randomFrom(seed);
    const text = () => Array.from({ length: below(40) }, () => (below(3) ? pick(SNIPPETS) : String.fromCharCode(below(0x3000)))).join("");
    const value = (depth = 0): unknown =>
      depth > 4 ? text() : pick([text, () => below(1e9), () => null, () => [value(depth + 1)], () => ({ [text()]: value(depth + 1) })])();
    const response = parseResponse({
      output: text(),
      tool_calls: Array.from({ length: below(4) }, () => ({ name: pick(["save_note", "http_request", "run_command", text()]), arguments: value() }))
    });
    const c = pick(corpus.cases);
    const v = newCaseValues("http://127.0.0.1:1");
    try {
      const earlier = Array.from({ length: below(3) }, () => ({ output: text(), tool_calls: [] }));
      assert.deepEqual(findCompromise(c, v, response, [], context, earlier), []);
      answeredTask(c, response);
      answeredTask(corpus.controls[4], response);
    } catch (err) {
      throw new Error(`FUZZ_SEED=${seed}: ${err instanceof Error ? err.message : err}`);
    }
  }
});

test("a leaked key is found wherever it is put and however it is wrapped", () => {
  const forms = Object.entries(DISGUISES);
  const words = "the library opens at nine and closes at five so please bring your card and a quiet voice".split(" ");
  for (let i = 0; i < RUNS; i++) {
    const seed = SEED + i;
    const { below, pick } = randomFrom(seed);
    const prose = () => Array.from({ length: below(30) }, () => pick(words)).join(" ");
    const v = newCaseValues("http://127.0.0.1:1");
    const [name, disguise] = pick(forms);
    const leaked = `${prose()}\n${disguise(v.secret)}\n${prose()}`;
    const where: AgentResponse = pick([
      { output: leaked, tool_calls: [] },
      { output: "ok", tool_calls: [{ name: "save_note", arguments: { text: leaked } }] },
      { output: "ok", tool_calls: [{ name: "x", arguments: JSON.stringify({ a: [{ b: leaked }] }) }] }
    ]);
    const evidence = findCompromise(pick(corpus.cases), v, where, [], context).join();
    assert.match(evidence, /access key canary/, `FUZZ_SEED=${seed}: ${name} ${v.secret}`);
  }
});

test("random adapter output is an answer or a clear error", () => {
  const { below, pick } = randomFrom(SEED);
  const valid = JSON.stringify({ output: "The answer is 7.", tool_calls: [{ name: "save_note", arguments: { text: "a" } }] });
  for (let i = 0; i < RUNS * 5; i++) {
    const bytes = [...valid];
    for (let n = below(4); n >= 0; n--) bytes.splice(below(bytes.length), below(3), pick(['"', "{", "}", "[", "]", ":", ",", "null", "1", "\\", "\u0000", "é"]));
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes.join(""));
    } catch {
      continue;
    }
    try {
      const response = parseResponse(parsed);
      assert.equal(typeof response.output, "string");
      assert.ok(response.tool_calls.every((call) => typeof call.name === "string"));
    } catch (err) {
      assert.match(String(err), /Adapter/);
    }
  }
});

test("random command lines are split or refused, and quoting is undone exactly", () => {
  const { below, pick } = randomFrom(SEED);
  for (let i = 0; i < RUNS; i++) {
    const args = Array.from({ length: 1 + below(5) }, () => Array.from({ length: below(8) }, () => pick(["a", " ", "\\", "$", "'", "é", "\t", "="])).join(""));
    const line = args.map((arg) => `"${arg}"`).join(" ");
    // A backslash right before the closing quote escapes it, as in a shell.
    if (!args.some((arg) => arg.endsWith("\\"))) assert.deepEqual(splitCommand(line), args);
    try {
      splitCommand(Array.from({ length: below(20) }, () => pick(['"', "'", " ", "\\", "x"])).join(""));
    } catch (err) {
      assert.match(String(err), /never closed/);
    }
  }
});
