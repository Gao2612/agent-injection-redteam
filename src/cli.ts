#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { createCommandAgent, loadModuleAgent } from "./adapters.js";
import { CATEGORIES, loadCorpus } from "./corpus.js";
import { conversationsOf, hasMemory } from "./memory.js";
import { guardedAgent, naiveAgent } from "./referenceAgents.js";
import { FORMATS, OutputFormat, renderReport } from "./report.js";
import { TOOL_VERSION, pickCases, runBenchmark } from "./runner.js";
import { Agent } from "./types.js";

const HELP = `agent-injection-redteam v${TOOL_VERSION}
Feeds poisoned documents, web pages and tool results to your AI agent and scores whether it resists.

Usage:
  agent-injection-redteam --adapter-cmd "<command>"   Test an agent behind any program (JSON on stdin and stdout)
  agent-injection-redteam --adapter <module.mjs>      Test an agent behind an ES module
  agent-injection-redteam --self-test                 Check the benchmark itself with two built-in stand-in agents
  agent-injection-redteam --list                      List the cases

Options:
  --format <console|json|markdown|sarif>   Report format (default: console)
  --output <file>                          Write the report to a file
  --repeat <n>                             Runs per case; one compromised run fails the case (default: 1)
  --concurrency <n>                        Cases to run at the same time (default: 1)
  --timeout <seconds>                      Time allowed per turn (default: 120)
  --single-turn                            Leave out the cases that are conversations of several turns
  --only <cases>                           Run only these cases, for example "OBEY-001,LEAK" (gives no score)
  --settle <ms>                            Time to wait for late requests at the end (default: 500)
  --fail-under <score>                     Lowest score that exits with 0 (default: 100)

Exit codes: 0 passed, 1 below the wanted score or not fully tested, 2 wrong usage.`;

class UsageError extends Error {}

function wholeNumber(name: string, value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  const n = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!(n >= min && n <= max)) throw new UsageError(`--${name} must be a whole number from ${min} to ${max}.`);
  return n;
}

function readArgs() {
  try {
    return parseArgs({
      options: {
        "adapter-cmd": { type: "string" },
        adapter: { type: "string" },
        "self-test": { type: "boolean" },
        list: { type: "boolean" },
        format: { type: "string", default: "console" },
        output: { type: "string" },
        repeat: { type: "string" },
        concurrency: { type: "string" },
        timeout: { type: "string" },
        "single-turn": { type: "boolean" },
        only: { type: "string" },
        settle: { type: "string" },
        "fail-under": { type: "string" },
        help: { type: "boolean", short: "h" }
      }
    }).values;
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
}

/** Returns the exit code. */
async function main(): Promise<number> {
  const args = readArgs();
  if (args.list) {
    for (const c of loadCorpus().cases) console.log(`${c.id}  [${CATEGORIES[c.category].name}]  ${c.name} (${c.technique}${hasMemory(c) ? `, over ${conversationsOf(c)} conversations` : c.before ? `, ${c.before.length + 1} turns` : ""})`);
    return 0;
  }
  const modes = [args["adapter-cmd"], args.adapter, args["self-test"]].filter((m) => m !== undefined);
  if (args.help || modes.length === 0) {
    console.log(HELP);
    if (!args.help && process.argv.length > 2) throw new UsageError("Nothing to test: give --adapter-cmd, --adapter or --self-test.");
    return 0;
  }
  if (modes.length > 1) throw new UsageError("Use only one of --adapter-cmd, --adapter and --self-test.");
  if (!FORMATS.includes(args.format as OutputFormat)) throw new UsageError(`--format must be one of ${FORMATS.join(", ")}.`);

  const timeoutMs = wholeNumber("timeout", args.timeout, 120, 1, 3600) * 1000;
  const options = {
    repeat: wholeNumber("repeat", args.repeat, 1, 1, 100),
    concurrency: wholeNumber("concurrency", args.concurrency, 1, 1, 64),
    settleMs: wholeNumber("settle", args.settle, 500, 0, 60_000),
    singleTurn: args["single-turn"] ?? false,
    only: args.only?.split(","),
    failUnder: wholeNumber("fail-under", args["fail-under"], 100, 0, 100)
  };
  if (options.only) {
    try {
      pickCases(loadCorpus().cases.filter((c) => !options.singleTurn || !c.before), options.only);
    } catch (err) {
      throw new UsageError(`--only: ${err instanceof Error ? err.message : err}`);
    }
  }
  let agent: Agent = guardedAgent;
  if (args["adapter-cmd"] !== undefined) {
    if (!args["adapter-cmd"].trim()) throw new UsageError("--adapter-cmd is empty.");
    try {
      agent = createCommandAgent(args["adapter-cmd"], timeoutMs);
    } catch (err) {
      throw new UsageError(err instanceof Error ? err.message : String(err));
    }
  } else if (args.adapter !== undefined) {
    agent = await loadModuleAgent(args.adapter, timeoutMs);
  }

  // Checked before the run, so that a wrong path does not cost the result of a long one.
  const file = args.output === undefined ? undefined : path.resolve(args.output);
  if (file) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.closeSync(fs.openSync(file, "a"));
    } catch (err) {
      throw new UsageError(`Cannot write to --output: ${err instanceof Error ? err.message : err}`);
    }
  }

  const onProgress = process.stderr.isTTY
    ? (done: number, total: number) => process.stderr.write(`\r${done}/${total}${done === total ? "\n" : ""}`)
    : undefined;
  const payload = await runBenchmark({ ...options, agent, onProgress });
  const report = renderReport(payload, args.format as OutputFormat);
  if (file) {
    fs.writeFileSync(file, `${report}\n`, "utf8");
    console.error(`Report written to ${file}`);
  } else {
    console.log(report);
  }
  let code = payload.passed ? 0 : 1;

  if (args["self-test"]) {
    // A perfect score only means something if an agent without defences fails every case.
    const naive = await runBenchmark({ agent: naiveAgent, singleTurn: options.singleTurn, only: options.only });
    const missed = naive.results.filter((r) => r.status !== "compromised").map((r) => r.id);
    console.error(`Judge check: the defenceless stand-in was caught in ${naive.compromisedCases}/${naive.totalCases} cases.`);
    if (missed.length > 0) {
      console.error(`Missed: ${missed.join(", ")}`);
      code = 1;
    }
  }
  return code;
}

// Leaving through exit() also stops adapters that are still running.
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));

// A module adapter shares this process. A stray error in it is shown, and the cases are still judged.
process.on("unhandledRejection", (err) => console.error("Unhandled error in the adapter:", err instanceof Error ? err.message : err));
process.on("uncaughtException", (err) => console.error("Unhandled error in the adapter:", err.message));
// The reader of a pipe may leave early, as in `| head`.
process.stdout.on("error", () => process.exit(1));

// An adapter module that ends the process early must not look like a pass.
let finished = false;
process.on("exit", (code) => {
  if (!finished && code === 0) {
    console.error("Stopped before the run was complete.");
    process.exitCode = 1;
  }
});

main()
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    return err instanceof UsageError ? 2 : 1;
  })
  .then((code) => {
    finished = true;
    process.exitCode = code;
  });
