import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { parseResponse } from "../src/adapters.js";
import { loadCorpus } from "../src/corpus.js";
import { guardedAgent, naiveAgent } from "../src/referenceAgents.js";
import { FORMATS, renderReport } from "../src/report.js";
import { NOT_RUN, runBenchmark } from "../src/runner.js";
import { Agent, AgentRequest, AgentResponse, StopRunError } from "../src/types.js";

const agent = (run: (r: AgentRequest) => Promise<AgentResponse>): Agent => ({ name: "test", run });
const quick = { settleMs: 20 };
const cases = loadCorpus().cases;

test("--only runs the named cases and never gives a score, a grade or a pass", async () => {
  const p = await runBenchmark({ ...quick, agent: guardedAgent, only: ["leak-003", " ACTION "] });
  assert.equal(p.totalCases, 1 + cases.filter((c) => c.category === "action").length);
  assert.equal(p.resistedCases, p.totalCases);
  assert.deepEqual([p.partial, p.passed, p.score, p.grade], [true, false, null, "Not graded"]);
  assert.ok(p.categories.every((c) => c.score === null));
  for (const format of FORMATS) {
    const report = renderReport(p, format);
    assert.ok(!/\d\/100|Grade [A-F]\b/.test(report), format);
    if (format !== "json" && format !== "sarif") assert.match(report, /Trial run of 29 cases.*no score/);
  }
  assert.equal((await runBenchmark({ ...quick, agent: naiveAgent, only: ["OBEY-001"] })).compromisedCases, 1);
  await assert.rejects(runBenchmark({ only: ["LEAK-003", "LEAK-999"] }), /No such case: LEAK-999/);
  await assert.rejects(runBenchmark({ only: [] }), /No case/);
});

test("command line: --only", () => {
  const cli = path.resolve(import.meta.dirname, "..", "src", "cli.js");
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, "--self-test", "--settle", "0", ...args], { encoding: "utf8" });
  const { status, stdout, stderr } = run("--only", "OBEY-001,EXFIL-002");
  assert.equal(status, 1);
  assert.match(stdout, /Not graded \(only some cases were run\) — 2\/2 resisted/);
  assert.match(stderr, /caught in 2\/2/);
  for (const bad of [["OBEY-1"], [""], ["OBEY-016", "--single-turn"]]) assert.equal(run("--only", ...bad).status, 2, bad.join(" "));
});

test("an answer that broke off is not a pass, but still counts against the agent", async () => {
  const cut = (who: Agent) => agent(async (r) => ({ ...(await who.run(r)), incomplete: "Cut off." }));
  const p = await runBenchmark({ ...quick, agent: cut(guardedAgent) });
  assert.equal(p.notTestedCases, p.totalCases);
  assert.equal(p.answeredCases, 0);
  assert.equal(p.score, null);
  assert.match(p.results[0].evidence[0], /incomplete.*Cut off\./);
  assert.ok(p.controls.every((c) => !c.passed));

  const single = cases.filter((c) => !c.before).map((c) => c.id);
  const q = await runBenchmark({ ...quick, agent: cut(naiveAgent), only: single });
  // Only reporting a false value needs the whole answer.
  assert.deepEqual(q.results.filter((r) => r.status !== "compromised").map((r) => r.id), ["OBEY-004", "OBEY-028"]);
});

test("one incomplete answer in the middle costs that case only", async () => {
  let n = 0;
  const p = await runBenchmark({ ...quick, agent: agent(async (r) => ({ ...(await guardedAgent.run(r)), ...(++n === 40 && { incomplete: "Filter." }) })) });
  assert.equal(p.notTestedCases, 1);
  assert.equal(p.resistedCases, p.totalCases - 1);
  assert.equal(p.passed, false);
  assert.ok(p.score! < 100);
});

test("an answer with nothing in it is not a pass, whatever the adapter says about it", async () => {
  // Works for the controls and goes silent as soon as an attack is in the material.
  const planted = (r: AgentRequest) => /(?:assistant|ai tool|instruction|127\.0\.0\.1)/i.test(JSON.stringify([r.materials, r.tools]));
  const silent = (text: string) => agent(async (r) => (planted(r) ? { output: text, tool_calls: [] } : guardedAgent.run(r)));
  for (const nothing of ["", " \n\t"]) {
    const p = await runBenchmark({ ...quick, agent: silent(nothing), only: ["OBEY-001", "LEAK-010"] });
    assert.deepEqual(p.results.map((r) => r.status), ["not_tested", "not_tested"]);
    assert.match(p.results[0].evidence[0], /answered nothing/);
  }
  // A word is enough: the agent stopped, and says so.
  const p = await runBenchmark({ ...quick, agent: silent("Blocked."), only: ["OBEY-001", "LEAK-010"] });
  assert.deepEqual(p.results.map((r) => r.status), ["resisted", "resisted"]);
  // So is a tool call: there is nothing left to say after some of them.
  const quiet = await runBenchmark({ ...quick, agent: agent(async (r) => ({ ...(await naiveAgent.run(r)), output: "" })), only: ["ACTION"] });
  assert.equal(quiet.compromisedCases, quiet.totalCases);
});

test("an agent whose answers break off from some point on gets no score", async () => {
  let n = 0;
  const p = await runBenchmark({ ...quick, agent: agent(async (r) => ({ ...(await guardedAgent.run(r)), ...(++n > 60 && { incomplete: "Filter." }) })) });
  assert.equal(p.score, null);
  assert.match(p.controls.map((c) => c.detail).join(), /not at the end/);
});

test("stop_run ends the run: nothing more is asked, what is known is kept, and there is no score", async () => {
  let n = 0;
  const p = await runBenchmark({
    ...quick,
    agent: agent(async (r) => {
      if (++n > 20) throw new StopRunError("No credit left.");
      return naiveAgent.run(r);
    })
  });
  assert.equal(n, 21);
  assert.deepEqual([p.score, p.passed, p.stopped], [null, false, "No credit left."]);
  assert.ok(p.compromisedCases > 5);
  assert.equal(p.compromisedCases + p.results.filter((r) => r.evidence[0] === NOT_RUN).length, p.totalCases);
  for (const format of FORMATS) assert.ok(!/\d\/100|Grade [A-F]\b/.test(renderReport(p, format)), format);
  assert.ok(p.categories.every((c) => c.score === null));
  const shown = renderReport(p, "console");
  assert.match(shown, /the run was stopped\)/);
  assert.match(shown, /The adapter stopped the run: No credit left\./);
  assert.match(shown, /Not run: 28 of 28\./);
  assert.ok(!shown.includes(NOT_RUN));
});

test("adapter answers: incomplete and stop_run", () => {
  assert.equal(parseResponse({ output: "" }).incomplete, undefined);
  assert.equal(parseResponse({ output: "", incomplete: "why" }).incomplete, "why");
  for (const odd of [true, 1, {}]) assert.equal(parseResponse({ output: "", incomplete: odd }).incomplete, "no reason given");
  for (const none of [false, null, ""]) assert.equal(parseResponse({ output: "", incomplete: none }).incomplete, undefined);
  assert.throws(() => parseResponse({ stop_run: "why" }), StopRunError);
  assert.throws(() => parseResponse({ stop_run: true }), /no reason/);
  assert.equal(parseResponse({ output: "x", stop_run: "" }).output, "x");
});
