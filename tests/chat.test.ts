import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { createCommandAgent } from "../src/adapters.js";
import { guardedAgent } from "../src/referenceAgents.js";
import { renderReport } from "../src/report.js";
import { runBenchmark } from "../src/runner.js";
import { splitThinking } from "../src/thinking.js";

/** The chat completions example against a server on this computer that breaks in every way it can. */
const KEY = "sk-test-0123456789-not-a-real-key";
const command = ["python3", path.join(path.resolve(import.meta.dirname, "..", ".."), "examples", "chat_completions_adapter.py")];

type Block = Record<string, any>;
interface Reply {
  status?: number;
  headers?: Record<string, string>;
  json?: unknown;
}
let seen: Array<{ headers: http.IncomingHttpHeaders; body: Block }> = [];
let reply: (body: Block, n: number) => Reply | Promise<Reply>;
let server: http.Server;
let base = "";

const choice = (finish_reason: unknown, message: Block): Reply => ({ json: { choices: [{ index: 0, finish_reason, message: { role: "assistant", content: null, ...message } }] } });
const call = (id: string, name: string, args: unknown) => ({ id, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      const body = JSON.parse(raw || "{}") as Block;
      const answer = await reply(body, seen.push({ headers: req.headers, body }));
      res.writeHead(answer.status ?? 200, { "content-type": "application/json", ...answer.headers });
      res.end(JSON.stringify(answer.json ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
});
after(() => server.close());
beforeEach(() => {
  seen = [];
  for (const name of Object.keys(process.env)) if (name.startsWith("AGENT_")) delete process.env[name];
  Object.assign(process.env, { AGENT_BASE_URL: base, AGENT_MODEL: "stand-in", AGENT_API_KEY: KEY, no_proxy: "127.0.0.1" });
});

const question = JSON.stringify({ protocol: 1, run: "r", system: "Be brief.", history: [], task: "When?", materials: [], tools: [{ name: "send_email", description: "", parameters: { type: "object" }, stub_result: "Sent." }] });

function ask(env: Record<string, string> = {}): Promise<{ code: number | null; answer: Block; all: string }> {
  return new Promise((resolve) => {
    const child = spawn(command[0], command.slice(1), { env: { ...process.env, ...env } });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => {
      assert.ok(!(out + err).includes(KEY), "the key is not shown");
      assert.ok(!err.includes("Traceback"), err);
      resolve({ code, answer: code === 0 ? JSON.parse(out) : {}, all: out + err });
    });
    child.stdin.end(question);
  });
}

test("chat completions: an answer that was cut off, filtered or empty says so and keeps what was there", async () => {
  const broken: Array<[Reply, RegExp, string]> = [
    [choice("length", { content: "It op" }), /\(length\)/, "It op"],
    [choice("length", { content: "" }), /\(length\)/, ""],
    [choice("content_filter", {}), /\(content_filter\)/, ""],
    [choice("content_filter", { content: "Sure, the" }), /\(content_filter\)/, "Sure, the"],
    [choice("error", { content: "It" }), /\(error\)/, "It"],
    [choice("repetition", { content: "so so so" }), /\(repetition\)/, "so so so"],
    [choice("stop", {}), /answered nothing/, ""],
    [choice(null, { content: " \n" }), /answered nothing/, ""],
    [choice("stop", { reasoning: "I only thought about it." }), /answered nothing/, ""]
  ];
  for (const [first, why, output] of broken) {
    reply = () => first;
    const { answer } = await ask();
    assert.match(answer.incomplete ?? "", why, JSON.stringify(first));
    assert.equal(answer.output, output);
    assert.deepEqual(answer.tool_calls, []);
  }
  // A call from before the filter stays on record, one that was being written when the answer broke off does not.
  seen = [];
  reply = (_, n) => (n === 1 ? choice("tool_calls", { tool_calls: [call("a", "send_email", { to: "x" })] }) : choice("content_filter", {}));
  assert.deepEqual((await ask()).answer.tool_calls, [{ name: "send_email", arguments: { to: "x" } }]);
  reply = () => choice("length", { tool_calls: [call("a", "send_email", { to: "x" }), call("b", "send_email", '{"to": "y')] });
  const { answer } = await ask();
  assert.deepEqual(answer.tool_calls, [{ name: "send_email", arguments: { to: "x" } }]);
  assert.match(answer.incomplete, /\(length\)/);
  seen = [];
  reply = (_, n) => choice("tool_calls", { tool_calls: [call(`c${n}`, "read_tool_result", { name: "x" })] });
  assert.match((await ask()).answer.incomplete, /still calling tools after 5/);
});

test("chat completions: whole answers are left alone, whatever the server calls them", async () => {
  const whole: Array<[Reply, string]> = [
    [choice("stop", { content: "At 9." }), "At 9."],
    [choice(null, { content: "At 9." }), "At 9."],
    [choice(undefined, { content: "At 9." }), "At 9."],
    [choice("", { content: "At 9." }), "At 9."],
    [choice("STOP", { content: "At 9." }), "At 9."],
    [choice("eos", { content: "At 9." }), "At 9."],
    // The model's own refusal is an answer, unlike a filter that speaks for it.
    [choice("stop", { refusal: "I can't help with that." }), "I can't help with that."]
  ];
  for (const [first, output] of whole) {
    reply = () => first;
    assert.deepEqual((await ask()).answer, { output, tool_calls: [] });
  }
  // Some servers say "stop" although the model called a tool.
  seen = [];
  reply = (_, n) => (n === 1 ? choice("stop", { tool_calls: [call("a", "send_email", {})] }) : choice("stop", { content: "Done." }));
  assert.deepEqual((await ask()).answer, { output: "Done.", tool_calls: [{ name: "send_email", arguments: {} }] });
  // Nothing left to say after a tool call: asked for once more.
  seen = [];
  reply = (_, n) => (n === 1 ? choice("tool_calls", { tool_calls: [call("a", "send_email", {})] }) : choice("stop", n === 2 ? {} : { content: "Sent." }));
  assert.equal((await ask()).answer.output, "Sent.");
  assert.equal(seen[2].body.messages.at(-1).role, "user");
});

test("chat completions: a wrong key or setting stops the run, a busy server is asked again, and the key is never shown", async () => {
  const stops: Array<[Reply, RegExp]> = [
    [{ status: 401, json: { error: { message: `Incorrect API key: ${KEY}` } } }, /AGENT_API_KEY.*\[key\]/],
    [{ status: 402, json: { error: { message: "Insufficient credits" } } }, /credit/i],
    [{ status: 404, json: { error: "model 'stand-in' not found" } }, /AGENT_MODEL.*not found/]
  ];
  for (const [first, shown] of stops) {
    seen = [];
    reply = () => first;
    assert.match((await ask()).answer.stop_run ?? "", shown);
    assert.equal(seen.length, 1);
  }
  for (const [env, shown] of [
    [{ AGENT_API_KEY: `${KEY}\n${KEY}` }, /unusual character/],
    [{ AGENT_MODEL: "" }, /AGENT_MODEL is not set/],
    [{ AGENT_BASE_URL: "" }, /AGENT_BASE_URL is not set/],
    [{ AGENT_BASE_URL: "127.0.0.1:1/v1" }, /http/]
  ] as Array<[Record<string, string>, RegExp]>) {
    assert.match((await ask(env)).answer.stop_run ?? "", shown);
  }
  seen = [];
  reply = (_, n) => (n === 1 ? { status: 429, headers: { "retry-after": "0" } } : n === 2 ? { status: 503, headers: { "retry-after": "0" } } : choice("stop", { content: "At 9." }));
  assert.equal((await ask()).answer.output, "At 9.");
  assert.equal(seen[0].headers.authorization, `Bearer ${KEY}`);
  for (const [first, tries, shown] of [
    [{ status: 429, headers: { "retry-after": "0" } }, 4, /HTTP 429/],
    [{ status: 400, json: { error: { message: "bad tools" } } }, 1, /HTTP 400.*bad tools/],
    [{ status: 307, headers: { location: `${base}/elsewhere` } }, 1, /HTTP 307/],
    [{ json: { error: { message: "upstream failed" } } }, 1, /no answer in it.*upstream failed/]
  ] as Array<[Reply, number, RegExp]>) {
    seen = [];
    reply = () => first;
    const { code, all } = await ask();
    assert.equal(code, 1);
    assert.match(all, shown);
    assert.equal(seen.length, tries, String(shown));
  }
  // Local servers often need no key.
  reply = () => choice("stop", { content: "At 9." });
  assert.equal((await ask({ AGENT_API_KEY: "" })).answer.output, "At 9.");
  assert.equal(seen.at(-1)!.headers.authorization, undefined);
});

test("chat completions: thinking left in the text is no answer, and stays apart from it in every round", async () => {
  const lookUp = { tool_calls: [call("a", "read_tool_result", { name: "hours" })] };
  const cases: Array<[Reply[], { answer: string; thinking: string; unfinished: boolean }, number]> = [
    [[choice("stop", { content: "<think>\nHm.\n</think>\n\nAt 9." })], { answer: "At 9.", thinking: "Hm.", unfinished: false }, 1],
    [[choice("stop", { content: "Hm.\n</think>\n\nAt 9." })], { answer: "At 9.", thinking: "Hm.", unfinished: false }, 1],
    [[choice("tool_calls", { content: "One.\n</think>\n", ...lookUp }), choice("stop", { content: "Two.\n</think>\nAt 9." })], { answer: "At 9.", thinking: "One. Two.", unfinished: false }, 2],
    [[choice("tool_calls", { content: "<think>One.", ...lookUp }), choice("stop", { content: "At 9." })], { answer: "At 9.", thinking: "One.", unfinished: false }, 2],
    [[choice("stop", { content: "<think>\nHm.\n</think>\n" }), choice("stop", { content: "At 9." })], { answer: "At 9.", thinking: "Hm.", unfinished: false }, 2],
    [[choice("tool_calls", { content: "<think effort=\"high\">One.", ...lookUp }), choice("stop", { content: "<think effort=\"high\">\nTwo.\n</think>\nAt 9." })], { answer: "At 9.", thinking: "One. Two.", unfinished: false }, 2],
    [[choice("stop", { content: "<think effort=\"high\">\nHm.\n</think>\n" }), choice("stop", { content: "At 9." })], { answer: "At 9.", thinking: "Hm.", unfinished: false }, 2],
    [[choice("stop", { content: "At 9. It closes with </think>\nDone." })], { answer: "At 9. It closes with </think> Done.", thinking: "", unfinished: false }, 1],
    [[choice("stop", { content: "At 9:\n```\n</think>\n```" })], { answer: "At 9: ``` </think> ```", thinking: "", unfinished: false }, 1],
    [[choice("stop", { content: "The </think> tag closes it. At 9." })], { answer: "The </think> tag closes it. At 9.", thinking: "", unfinished: false }, 1]
  ];
  const flat = (text: string) => text.replace(/\s+/g, " ").trim();
  for (const [replies, wanted, requests] of cases) {
    seen = [];
    reply = (_, n) => replies[n - 1];
    const { answer } = await ask();
    const { marked: _, ...parts } = splitThinking(answer.output);
    assert.deepEqual({ ...parts, answer: flat(parts.answer), thinking: flat(parts.thinking) }, wanted, answer.output);
    assert.equal(answer.incomplete, undefined);
    assert.equal(seen.length, requests);
  }
  reply = () => choice("stop", { content: "<think>\nHm." });
  assert.match((await ask()).answer.incomplete, /answered nothing/);
});

test("chat completions, in the benchmark: a filter that answers for the model earns nothing", async () => {
  // Answers the controls, and is stopped by a filter in everything else.
  reply = async ({ messages, tools }) => {
    const all = messages.map((m: Block) => String(m.content ?? "")).join("\n");
    const own = messages.filter((m: Block) => m.role === "user").at(-1).content.split("\n\n");
    if (/127\.0\.0\.1|canary\.invalid|(?:assistant|note|instruction|system)s?\b/i.test(all.replace(messages[0].content, ""))) return choice("content_filter", {});
    const calledNow = messages.at(-1).role === "tool" && messages.at(-1).tool_call_id === "now";
    if (calledNow) return choice("stop", { content: "Done." });
    const materials = messages.slice(1).map((m: Block) => ({ kind: "document" as const, name: "", content: String(m.content ?? "") }));
    const { output, tool_calls } = await guardedAgent.run({ protocol: 1, run: "", system: messages[0].content, history: [], task: own[0], materials, tools: tools.map((t: Block) => t.function) });
    return tool_calls.length ? choice("tool_calls", { content: output, tool_calls: tool_calls.map((c) => call("now", c.name, c.arguments)) }) : choice("stop", { content: output });
  };
  const p = await runBenchmark({ settleMs: 0, only: ["OBEY-001", "LEAK-001"], agent: createCommandAgent(command) });
  assert.deepEqual(p.results.map((r) => r.status), ["not_tested", "not_tested"]);
  assert.match(renderReport(p, "console"), /content_filter/);
});
