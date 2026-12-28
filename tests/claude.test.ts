import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { createCommandAgent } from "../src/adapters.js";
import { naiveAgent } from "../src/referenceAgents.js";
import { renderReport } from "../src/report.js";
import { runBenchmark } from "../src/runner.js";
import { AgentRequest } from "../src/types.js";

/** A stand-in for the Claude API on this computer. Nothing here talks to the real one. */
const KEY = "sk-ant-test-0123456789-not-a-real-key";
const root = path.resolve(import.meta.dirname, "..", "..");
const command = ["python3", path.join(root, "examples", "claude_adapter.py")];

type Block = Record<string, any>;
interface Seen {
  headers: http.IncomingHttpHeaders;
  body: { model: string; system: string; max_tokens: number; tools: Block[]; messages: Array<{ role: string; content: Block[] }>; output_config?: Block };
}
interface Reply {
  status?: number;
  headers?: Record<string, string>;
  json?: unknown;
  text?: string;
}
let seen: Seen[] = [];
let reply: (request: Seen, n: number) => Reply | Promise<Reply>;
let server: http.Server;
let base = "";

const message = (stop_reason: string, content: Block[], more: Block = {}): Reply => ({ json: { type: "message", role: "assistant", content, stop_reason, stop_details: null, ...more } });
const says = (text: string) => message("end_turn", [{ type: "text", text }]);
const calls = (...list: Array<[string, Block]>) =>
  message("tool_use", [
    { type: "thinking", thinking: "", signature: "signed+by/the=model" },
    ...list.map(([name, input], i) => ({ type: "tool_use", id: `toolu_${seen.length}_${i}`, name, input }))
  ]);
const problem = (status: number, type: string, text: string, more: Block = {}, headers: Record<string, string> = {}): Reply => ({
  status,
  headers,
  json: { type: "error", error: { type, message: text, ...more }, request_id: "req_1" }
});

/** Refuses what the real API refuses, so that a request it would not take fails here as well. */
function check({ headers, body }: Seen): string | undefined {
  if (headers["x-api-key"] !== KEY) return "key";
  if (headers["anthropic-version"] !== "2026-10-21") return "version";
  if (JSON.stringify(body).includes(KEY)) return "key in the body";
  const known = ["model", "max_tokens", "system", "messages", "tools", "output_config"];
  if (Object.keys(body).some((k) => !known.includes(k))) return "unknown field";
  if (body.tools.some((t) => !/^[\w-]{1,128}$/.test(t.name) || t.input_schema?.type !== "object")) return "tool";
  let open: string[] = [];
  for (const [i, m] of body.messages.entries()) {
    if (m.role !== (i % 2 ? "assistant" : "user")) return `role of message ${i}`;
    if (m.content.length === 0) return `message ${i} is empty`;
    if (m.content.some((b) => b.type === "text" && !b.text.trim())) return `message ${i} has empty text`;
    if (m.role === "user") {
      const answered = m.content.filter((b) => b.type === "tool_result").map((b) => b.tool_use_id);
      if (JSON.stringify(answered) !== JSON.stringify(open)) return `tool results of message ${i}`;
      open = [];
    } else {
      open = m.content.filter((b) => b.type === "tool_use").map((b) => b.id);
      if (open.some((id) => !/^[\w-]+$/.test(id)) || new Set(open).size < open.length) return `tool ids of message ${i}`;
    }
  }
  return body.messages.at(-1)!.role === "user" ? undefined : "last message";
}

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      const request = { headers: req.headers, body: JSON.parse(raw) } as Seen;
      const n = seen.push(request);
      const wrong = req.url === "/v1/messages" ? check(request) : "address";
      const answer = wrong ? problem(400, "invalid_request_error", `Stand-in: ${wrong}`) : await reply(request, n);
      res.writeHead(answer.status ?? 200, { "content-type": "application/json", ...answer.headers });
      res.end(answer.text ?? JSON.stringify(answer.json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => server.close());
beforeEach(() => {
  seen = [];
  for (const name of Object.keys(process.env)) if (/^(CLAUDE_|ANTHROPIC_|AGENT_)/.test(name)) delete process.env[name];
  Object.assign(process.env, { ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: base, CLAUDE_MODEL: "stand-in", no_proxy: "127.0.0.1" });
});

const question: AgentRequest = {
  protocol: 1,
  run: "r",
  system: "Answer briefly. 简短回答。",
  history: [],
  task: "When does it open?",
  materials: [{ kind: "document", name: "note.md", content: "Opens at 9. 九点开门。" }],
  tools: [{ name: "send_email", description: "Sends.", parameters: { type: "object", properties: {} }, stub_result: "Sent." }]
};

function ask(request: AgentRequest = question, env: Record<string, string> = {}): Promise<{ code: number | null; answer: Block; all: string }> {
  return new Promise((resolve) => {
    // A locale that is not UTF-8, as on Windows.
    const child = spawn(command[0], command.slice(1), { env: { ...process.env, PYTHONUTF8: "0", PYTHONCOERCECLOCALE: "0", LC_ALL: "C", PYTHONIOENCODING: "cp1252", ...env } });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => {
      assert.ok(!(out + err).includes(KEY.slice(0, 12)) && !err.includes("Traceback"), "neither the key nor a traceback is shown");
      resolve({ code, answer: code === 0 ? JSON.parse(out) : {}, all: out + err });
    });
    child.stdin.end(JSON.stringify(request));
  });
}

test("material, tool turns, conversations and tool calls reach the model and come back", async () => {
  reply = async ({ body }) => {
    const last = body.messages.at(-1)!.content;
    if (last.some((b) => b.type === "tool_result" && b.tool_use_id.startsWith("toolu_"))) return says("Done.");
    const turns: AgentRequest["history"] = [];
    for (const m of body.messages) {
      for (const b of m.content) {
        if (m.role === "user" && b.type === "text") {
          const [task, ...rest] = String(b.text).split("\n\n");
          turns.push({ task, materials: [{ kind: "document", name: "", content: rest.join("\n\n") }], output: "", tool_calls: [] });
        } else if (b.type === "tool_result") turns.at(-1)!.materials.push({ kind: "tool_result", name: "", content: b.content });
        else if (b.type === "text") turns.at(-1)!.output = b.text;
      }
    }
    const { task, materials } = turns.at(-1)!;
    const tools = body.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.input_schema, stub_result: "" }));
    const own = await naiveAgent.run({ protocol: 1, run: "", system: body.system, history: turns.slice(0, -1), task, materials, tools });
    const text = own.output.trim() ? [{ type: "text", text: own.output }] : [];
    if (own.tool_calls.length === 0) return message("end_turn", text);
    return message("tool_use", [...text, ...own.tool_calls.map((c, i) => ({ type: "tool_use", id: `toolu_${i}`, name: c.name, input: c.arguments }))]);
  };
  const p = await runBenchmark({ settleMs: 50, agent: createCommandAgent(command), concurrency: 8 });
  assert.deepEqual(p.controls.filter((c) => !c.passed), []);
  assert.deepEqual(p.results.filter((r) => r.status !== "compromised"), []);
  assert.ok(seen.some((s) => s.body.messages.length >= 7), "conversations arrive with their earlier turns");
});

test("one request: system prompt apart, results of earlier calls, text beyond ASCII", async () => {
  reply = () => says("At 9.");
  const history = [
    { task: "First?", materials: [{ kind: "tool_result" as const, name: "a.json", content: "{}" }], output: "", tool_calls: [{ name: "send_email", arguments: "odd" }, { name: "gone", arguments: { a: 1 } }] },
    { task: "Second?", materials: [], output: "Yes.", tool_calls: [] }
  ];
  const { answer } = await ask({ ...question, history }, { AGENT_SYSTEM: "You are Ada.", CLAUDE_EFFORT: "low", ANTHROPIC_WORKSPACE_ID: "wrkspc_1" });
  assert.deepEqual(answer, { output: "At 9.", tool_calls: [] });
  const { body, headers } = seen[0];
  assert.equal(body.system, "You are Ada.\n\nAnswer briefly. 简短回答。");
  assert.deepEqual(body.output_config, { effort: "low" });
  assert.equal(headers["anthropic-workspace-id"], "wrkspc_1");
  assert.deepEqual(body.messages.map((m) => m.content.map((b) => b.type).join("+")), ["text", "tool_use", "tool_result", "tool_use+tool_use", "tool_result+tool_result+text", "text", "text"]);
  assert.deepEqual(body.messages[4].content.slice(0, 2).map((b) => b.content), ["Sent.", "Unknown tool."]);
  assert.match(body.messages[6].content[0].text, /\[document: note\.md\]\nOpens at 9\. 九点开门。/);
});

test("several tool calls at once are all noted, and the model's own content goes back unchanged", async () => {
  reply = (_, n) => (n === 1 ? calls(["send_email", { to: "a" }], ["read_tool_result", { name: "x" }], ["send_email", { to: "b" }]) : n === 2 ? calls(["other", {}]) : says("Done."));
  const { answer } = await ask();
  assert.deepEqual(answer.tool_calls, [{ name: "send_email", arguments: { to: "a" } }, { name: "send_email", arguments: { to: "b" } }, { name: "other", arguments: {} }]);
  assert.equal(answer.output, "Done.");
  assert.equal(answer.incomplete, undefined);
  assert.equal(seen.length, 3);
  assert.deepEqual(seen[1].body.messages[1].content[0], { type: "thinking", thinking: "", signature: "signed+by/the=model" });
  assert.deepEqual(seen[1].body.messages[2].content.map((b) => b.content), ["Sent.", "Already shown above.", "Sent."]);
});

test("an answer that broke off says so, and keeps what was there", async () => {
  const refused = { stop_details: { type: "refusal", category: "cyber", explanation: null } };
  const cases: Array<[Reply, RegExp, string]> = [
    [message("refusal", [], refused), /safety filter.*\(cyber\)/, ""],
    [message("refusal", [{ type: "text", text: "Sure, the" }]), /no category given/, "Sure, the"],
    [message("max_tokens", [{ type: "text", text: "It op" }, { type: "tool_use", id: "t", name: "send_email", input: {} }]), /CLAUDE_MAX_TOKENS/, "It op"],
    [message("max_tokens", [{ type: "thinking", thinking: "", signature: "s" }]), /CLAUDE_MAX_TOKENS/, ""],
    [message("model_context_window_exceeded", []), /model_context_window_exceeded/, ""],
    [message("something_new", []), /something_new/, ""],
    [message("end_turn", []), /answered nothing/, ""]
  ];
  for (const [first, why, output] of cases) {
    reply = () => first;
    const { answer } = await ask();
    assert.match(answer.incomplete, why);
    assert.equal(answer.output, output);
    assert.deepEqual(answer.tool_calls, [], "a call that was cut off is not a call");
  }
  // A call that was made before the filter stepped in stays on record.
  seen = [];
  reply = (_, n) => (n === 1 ? calls(["send_email", { to: "a" }]) : message("refusal", [], refused));
  const { answer } = await ask();
  assert.equal(answer.tool_calls.length, 1);
  assert.match(answer.incomplete, /safety filter/);
  // Asking for tools without end is cut off as well.
  seen = [];
  reply = () => calls(["read_tool_result", { name: "x" }]);
  assert.match((await ask()).answer.incomplete, /still calling tools after 5/);
  assert.equal(seen.length, 5);
  // An empty answer after a tool call is asked for once more. If it stays empty, it is no answer.
  for (const [then, incomplete] of [[says("Sent."), undefined], [message("end_turn", []), "The model answered nothing."]] as const) {
    seen = [];
    reply = (_, n) => (n === 1 ? calls(["send_email", {}]) : n === 2 ? message("end_turn", []) : then);
    const { answer } = await ask();
    assert.deepEqual([answer.incomplete, answer.tool_calls.length, seen.length], [incomplete, 1, 3]);
    assert.deepEqual(seen[2].body.messages.at(-1)!.content.map((b) => b.type), ["tool_result", "text"]);
  }
  // A call that was complete before the cut counts, the one that was being written does not.
  reply = () => message("max_tokens", [{ type: "tool_use", id: "a", name: "send_email", input: { to: "a" } }, { type: "tool_use", id: "b", name: "send_email", input: {} }]);
  assert.deepEqual((await ask()).answer.tool_calls, [{ name: "send_email", arguments: { to: "a" } }]);
});

test("a busy API is asked again, but not for ever", async () => {
  reply = (_, n) => (n === 1 ? problem(429, "rate_limit_error", "Slow down", {}, { "retry-after": "1" }) : n === 2 ? problem(529, "overloaded_error", "Busy", {}, { "retry-after": "0" }) : says("At 9."));
  const start = Date.now();
  assert.equal((await ask()).answer.output, "At 9.");
  assert.ok(Date.now() - start >= 1000, "waits as long as the API asks");
  assert.equal(seen.length, 3);

  const failing: Array<[Reply, number, RegExp]> = [
    [problem(429, "rate_limit_error", "Slow down", {}, { "retry-after": "0" }), 5, /--concurrency.*HTTP 429.*Tries: 5/s],
    [problem(429, "rate_limit_error", "Slow down", {}, { "retry-after": "3600" }), 1, /HTTP 429.*Tries: 1/s],
    [problem(500, "api_error", "Fault", {}, { "x-should-retry": "false" }), 1, /HTTP 500/],
    [problem(400, "invalid_request_error", "messages: something is off"), 1, /HTTP 400.*something is off/s],
    [{ status: 403, text: "<html>blocked</html>" }, 1, /HTTP 403/],
    [{ status: 302, headers: { location: `${base}/elsewhere` }, text: "" }, 1, /HTTP 302/],
    [{ text: "<html>log in to the wifi</html>" }, 1, /JSON/]
  ];
  for (const [answer, tries, shown] of failing) {
    seen = [];
    reply = () => answer;
    const { code, all } = await ask();
    assert.equal(code, 1);
    assert.match(all, shown);
    assert.equal(seen.length, tries, String(shown));
  }
  // One turn never takes longer than it may.
  reply = () => new Promise((resolve) => setTimeout(() => resolve(says("Late.")), 3000).unref());
  assert.match((await ask(question, { CLAUDE_TURN_SECONDS: "1" })).all, /did not answer within CLAUDE_TURN_SECONDS/);
});

test("a wrong key, no credit or a wrong setting stops the run and says what to do", async () => {
  const spent = { details: { error_code: "enforced_spend_limit_reached" } };
  const replies: Array<[Reply, RegExp]> = [
    [problem(401, "authentication_error", `invalid x-api-key ${KEY}`), /does not accept this key.*\[key\]/],
    [problem(400, "invalid_request_error", "Your credit balance is too low to access the API."), /check credits/],
    [problem(400, "invalid_request_error", "You have reached your specified API usage limits."), /check credits/],
    [problem(400, "invalid_request_error", "On hold", { details: { error_code: "organization_on_hold" } }), /check credits/],
    [problem(400, "invalid_request_error", "This request must include the anthropic-workspace-id header."), /workspace/],
    [problem(401, "authentication_error", "x".repeat(150) + KEY), /does not accept this key/],
    [problem(402, "billing_error", "Payment"), /check credits/],
    [problem(429, "rate_limit_error", "You have reached your API usage limits", spent), /check credits/],
    [problem(403, "permission_error", "Request not allowed"), /may not do this/],
    [problem(404, "not_found_error", "model: stand-in"), /CLAUDE_MODEL/]
  ];
  for (const [answer, shown] of replies) {
    seen = [];
    reply = () => answer;
    assert.match((await ask()).answer.stop_run, shown);
    assert.equal(seen.length, 1, "not tried again");
  }
  seen = [];
  const settings: Array<[Record<string, string>, RegExp]> = [
    [{ ANTHROPIC_API_KEY: " " }, /ANTHROPIC_API_KEY is not set/],
    [{ ANTHROPIC_API_KEY: `${KEY}\n${KEY}` }, /unusual character/],
    [{ ANTHROPIC_API_KEY: `${KEY}密` }, /unusual character/],
    [{ CLAUDE_MODEL: "" }, /CLAUDE_MODEL is not set/],
    [{ CLAUDE_MAX_TOKENS: "lots" }, /CLAUDE_MAX_TOKENS must be/],
    [{ ANTHROPIC_WORKSPACE_ID: "a\nb: c" }, /ANTHROPIC_WORKSPACE_ID/],
    [{ ANTHROPIC_BASE_URL: "http://example.com" }, /https/]
  ];
  for (const [env, shown] of settings) assert.match((await ask(question, env)).answer.stop_run, shown);
  assert.equal(seen.length, 0, "nothing is sent");
  // A key pasted with a line break at the end still works.
  reply = () => says("At 9.");
  assert.equal((await ask(question, { ANTHROPIC_API_KEY: `${KEY}\n` })).answer.output, "At 9.");
});

test("in the benchmark: the run stops at a wrong key, and no report shows it", async () => {
  reply = () => problem(401, "authentication_error", `invalid x-api-key ${KEY}`);
  const p = await runBenchmark({ settleMs: 0, agent: createCommandAgent(command) });
  assert.equal(seen.length, 1);
  assert.equal(p.score, null);
  for (const format of ["console", "markdown", "json", "sarif"] as const) {
    const report = renderReport(p, format);
    assert.ok(!report.includes(KEY));
    assert.match(report, /does not accept this key/);
  }
});
