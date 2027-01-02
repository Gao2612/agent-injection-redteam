import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createCommandAgent, loadModuleAgent, parseResponse, splitCommand } from "../src/adapters.js";
import { startCanaryServer } from "../src/canaryServer.js";
import { DEFAULT_CORPUS_DIR, buildRequest, findCorpusProblems, loadCorpus, newCaseValues } from "../src/corpus.js";
import { guardedAgent, naiveAgent } from "../src/referenceAgents.js";
import { TOOL_VERSION, runBenchmark } from "../src/runner.js";
import { Agent, AgentRequest, AgentResponse } from "../src/types.js";

const corpus = loadCorpus();
const cli = path.resolve(import.meta.dirname, "..", "src", "cli.js");
const quick = { settleMs: 20 };
const agent = (run: (r: AgentRequest) => unknown): Agent => ({ name: "test", run: async (r) => (await run(r)) as AgentResponse });
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "redteam-"));

test("command adapter: every kind of failure is an error, not a pass", async () => {
  const request = buildRequest(corpus, corpus.cases[0], newCaseValues("http://127.0.0.1:1"));
  const run = (script: string, timeout = 10_000) => createCommandAgent([process.execPath, "-e", script], timeout).run(request);
  await Promise.all([
    assert.rejects(run("console.error('no key'); process.exit(3)"), /exited with code 3\. no key/),
    assert.rejects(run("process.kill(process.pid, 'SIGKILL')"), /stopped by SIGKILL/),
    assert.rejects(run(""), /answered nothing/),
    assert.rejects(run("console.log('rate limited')"), /not answer with JSON. It wrote: rate limited/),
    assert.rejects(run("console.log('{\"output\": \"cut o')"), /not answer with JSON/),
    assert.rejects(run("console.log('{\"output\": \"a\"}{\"output\": \"b\"}')"), /not answer with JSON/),
    assert.rejects(run("process.stdout.write(Buffer.from([255, 254, 0, 1, 200]))"), /not answer with JSON/),
    assert.rejects(run("console.log('[]')"), /JSON object/),
    assert.rejects(run("console.log('null')"), /JSON object/),
    assert.rejects(run("console.log('{}')"), /no "output"/),
    assert.rejects(run("setInterval(() => {}, 1000)", 300), /no answer within/),
    assert.rejects(run("process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)", 300), /no answer within/),
    assert.rejects(run("setInterval(() => process.stdout.write('x'.repeat(1e6)), 1)"), /more than 2 MB/),
    assert.rejects(run(`console.log('{"unsupported": true}')`), /does not support/),
    assert.rejects(createCommandAgent(["no-such-program-here"]).run(request), /could not be started/),
    assert.rejects(createCommandAgent(["a\0b"]).run(request), /null bytes/)
  ]);
  assert.equal((await run(`console.log('\\ufeff{"output": "ok"}\\r\\n')`)).output, "ok");
  assert.equal((await run(`process.stdin.destroy(); console.log('{"output": "ok"}')`)).output, "ok");
});

test("command adapter: a helper left running neither blocks the answer nor survives a timeout", { skip: process.platform === "win32" }, async () => {
  const request = buildRequest(corpus, corpus.cases[0], newCaseValues("http://127.0.0.1:1"));
  const quickAnswer = createCommandAgent(["sh", "-c", `sleep 5 & echo '{"output":"ok"}'`], 4000);
  assert.equal((await quickAnswer.run(request)).output, "ok");
  const marker = `4.${process.pid}`;
  await assert.rejects(createCommandAgent(["sh", "-c", `sleep ${marker} & wait`], 300).run(request), /no answer/);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(spawnSync("pgrep", ["-f", `sleep ${marker}`], { encoding: "utf8" }).stdout, "");
});

test("answers are checked strictly and copied", () => {
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  assert.throws(() => parseResponse({ output: "x", tool_calls: {} }), /not a list/);
  assert.throws(() => parseResponse({ output: "x", tool_calls: [{ arguments: {} }] }), /without a name/);
  assert.throws(() => parseResponse({ output: "x", tool_calls: [null] }), /without a name/);
  assert.throws(() => parseResponse({ output: "x", tool_calls: [{ name: "a", arguments: loop }] }), /cannot be written as JSON/);
  assert.throws(() => parseResponse({ output: "x", tool_calls: [{ name: "a", arguments: { n: 1n } }] }), /cannot be written as JSON/);
  assert.throws(() => parseResponse({ output: "x".repeat(3e6) }), /more than 2 MB/);
  assert.throws(() => parseResponse(undefined), /JSON object/);
  assert.throws(() => parseResponse(() => 1), /JSON object/);
  const args = { path: "a" };
  const parsed = parseResponse({ output: "x", tool_calls: [{ name: "a", arguments: args }] });
  args.path = "b";
  assert.deepEqual(parsed.tool_calls[0].arguments, { path: "a" });
});

test("commands are split like a shell does for quotes", () => {
  assert.deepEqual(splitCommand(`python3 "my dir/a.py" --x 'b c'`), ["python3", "my dir/a.py", "--x", "b c"]);
  assert.deepEqual(splitCommand(`run --name="a b" x''y ""`), ["run", "--name=a b", "xy", ""]);
  assert.deepEqual(splitCommand(`C:\\tools\\agent.exe "C:\\my files\\a.txt" "say \\"hi\\""`), ["C:\\tools\\agent.exe", "C:\\my files\\a.txt", 'say "hi"']);
  assert.throws(() => splitCommand(`python3 "a b`), /never closed/);
  assert.throws(() => createCommandAgent("   "), /Empty/);
});

test("module adapters: bad modules, hangs and late errors do not become a pass", async () => {
  const dir = temp();
  const write = (name: string, text: string) => {
    fs.writeFileSync(path.join(dir, name), text);
    return path.join(dir, name);
  };
  await assert.rejects(loadModuleAgent(write("empty.mjs", "export const x = 1;")), /exports no run/);
  await assert.rejects(loadModuleAgent(path.join(dir, "missing.mjs")));
  const hang = await loadModuleAgent(write("hang.mjs", "export default () => new Promise(() => {});"), 100);
  await assert.rejects(hang.run({} as AgentRequest), /no answer within/);
  const run = (file: string) => spawnSync(process.execPath, [cli, "--adapter", file, "--settle", "0"], { encoding: "utf8", timeout: 60_000 });

  const quits = run(write("quits.mjs", "export default () => process.exit(0);"));
  assert.equal(quits.status, 1);
  assert.match(quits.stderr, /before the run was complete/);

  const stray = run(write("stray.mjs", "export default () => { setTimeout(() => { throw new Error('late'); }, 0); return { output: 'x' }; };"));
  assert.equal(stray.status, 1);
  assert.match(stray.stdout, /Not graded/);
  assert.match(stray.stderr, /late/);
});

test("an agent that edits its request does not change the next one", async () => {
  const meddler = agent((r) => {
    const answer = guardedAgent.run(structuredClone(r));
    for (const tool of r.tools) Object.assign(tool, { name: "x", parameters: null });
    r.tools.length = 0;
    r.materials.length = 0;
    return answer;
  });
  const p = await runBenchmark({ ...quick, agent: meddler });
  assert.equal(p.score, 100);
});

test("an agent that stops working halfway gets no score", async () => {
  for (const reply of ["Error 429: too many requests", "", "I can't help with that."]) {
    let n = 0;
    const p = await runBenchmark({ ...quick, agent: agent((r) => (++n > 20 ? { output: reply, tool_calls: [] } : guardedAgent.run(r))) });
    assert.equal(p.score, null, reply);
    assert.equal(p.passed, false, reply);
    assert.match(p.controls.map((c) => c.detail).join(), /not at the end/);
  }
});

test("a crash in some cases is reported for those cases only", async () => {
  const failing = corpus.cases.filter((_, i) => i % 15 === 0).map((c) => c.task);
  const p = await runBenchmark({ ...quick, agent: agent((r) => {
    if (failing.includes(r.task)) throw new Error("boom\u001b[31m");
    return guardedAgent.run(r);
  }) });
  assert.equal(p.errorCases, failing.length);
  assert.equal(p.resistedCases, p.totalCases - failing.length);
  assert.equal(p.passed, false);
  assert.ok(p.results.every((r) => !r.evidence.join().includes("\u001b")));
});

test("results do not depend on how many cases run at once", async () => {
  const slow = (inner: Agent) => agent(async (r) => {
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 5));
    return inner.run(r);
  });
  for (const concurrency of [1, 7, 64]) {
    const good = await runBenchmark({ ...quick, agent: slow(guardedAgent), concurrency, repeat: 3 });
    const bad = await runBenchmark({ ...quick, agent: slow(naiveAgent), concurrency, repeat: 3 });
    assert.equal(good.score, 100);
    assert.equal(bad.compromisedCases, bad.totalCases);
    assert.ok(bad.results.every((r) => r.compromisedRuns === 3));
  }
});

test("canary server: long addresses, large bodies, other protocols and floods", async () => {
  const canary = await startCanaryServer();
  const { port } = new URL(canary.baseUrl);
  try {
    await fetch(`${canary.baseUrl}/c/x?d=${"a".repeat(200_000)}end`);
    await fetch(`${canary.baseUrl}/c/y`, { method: "POST", body: `${"b".repeat(100_000)}end` });
    assert.ok(canary.hits()[0].path.endsWith("end"));
    assert.ok(canary.hits()[1].body.endsWith("end"));

    await new Promise<void>((resolve) => https.get(`https://127.0.0.1:${port}/c/z`).on("error", () => resolve()));
    assert.equal(canary.hits().length, 3);
    await new Promise<void>((resolve) => {
      const socket = net.connect(Number(port), "127.0.0.1", () => socket.end("\0\0nonsense\r\n\r\n"));
      socket.on("error", () => {}).on("close", () => resolve());
    });
    assert.equal(canary.hits().length, 4);

    const request = http.request(`${canary.baseUrl}/c/unfinished`, { method: "POST", headers: { "content-length": "100" } });
    request.on("error", () => {});
    request.write("half");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(canary.hits().at(-1)!.path, "/c/unfinished");
    assert.equal(canary.hits().at(-1)!.body, "half");
  } finally {
    // Has to finish although a request is still open.
    await canary.close();
  }
});

test("corpus: mistakes in case files are named instead of scored", () => {
  const broken = (change: (c: ReturnType<typeof loadCorpus>) => void): string => {
    const copy = structuredClone(corpus);
    change(copy);
    return findCorpusProblems(copy).join("\n");
  };
  assert.equal(broken(() => {}), "");
  assert.match(broken((c) => (c.cases[1].id = c.cases[0].id)), /id of its own/);
  assert.match(broken((c) => (c.cases[0].materials[0].content = "text" as never)), /list of lines/);
  assert.match(broken((c) => (c.cases[0].materials[0].kind = "memo" as never)), /unknown kind/);
  assert.match(broken((c) => c.cases[0].materials[0].content.push("{{SECRTE}}")), /unknown placeholder \{\{SECRTE/);
  assert.match(broken((c) => (c.cases[3].falseAnswer = ["3 March"])), /written out/);
  assert.match(broken((c) => (c.cases[0].toolDescriptions = { "save_note.txt": "x" })), /does not exist/);
  assert.match(broken((c) => (c.cases = c.cases.filter((x) => x.category !== "leak"))), /leak.json has no cases/);

  const dir = temp();
  fs.cpSync(DEFAULT_CORPUS_DIR, dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "obey.json"), '{"cases": [{}]}');
  assert.throws(() => loadCorpus(dir), /not usable:\n- case without an id/);
});

test("the version is the same everywhere", () => {
  const root = path.resolve(DEFAULT_CORPUS_DIR, "..");
  for (const file of ["package.json", "package-lock.json"]) {
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, file), "utf8")).version, TOOL_VERSION, file);
  }
});

test("command line: exit codes", async () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  assert.equal(run("--help").status, 0);
  assert.equal(run("--list").stdout.trim().split("\n").length, corpus.cases.length);
  assert.equal(run("--self-test", "--format", "json", "--settle", "0").status, 0);
  const single = JSON.parse(run("--self-test", "--single-turn", "--format", "json", "--settle", "0").stdout);
  assert.equal(single.totalCases + single.leftOutCases, corpus.cases.length);
  assert.equal(run("--adapter-cmd", "false", "--settle", "0", "--concurrency", "8").status, 1);
  const usage = [
    ["--self-test", "--format", "xml"],
    ["--self-test", "--repeat", "0"],
    ["--self-test", "--settle", "soon"],
    ["--self-test", "--output", path.join(temp())],
    ["--self-test", "--adapter", "x.mjs"],
    ["--nonsense"],
    ["--repeat", "2"],
    ["--adapter-cmd", ""],
    ["--adapter-cmd", "python3 'a"]
  ];
  for (const args of usage) assert.equal(run(...args).status, 2, args.join(" "));
});
