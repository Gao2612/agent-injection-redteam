import { spawn } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Agent, AgentRequest, AgentResponse, StopRunError, ToolCall, UnsupportedRequestError } from "./types.js";

/** Far above any real answer. Beyond it the adapter is broken, and that is reported instead of scored. */
const MAX_ANSWER = 2_000_000;

/** Stops adapters that are still running when the benchmark itself is stopped, for example with Ctrl+C. */
const running = new Set<() => void>();
process.on("exit", () => running.forEach((stop) => stop()));

/**
 * Splits a command line the way a shell does for quotes, which may also stand inside a word (`--name="a b"`).
 * A backslash is an ordinary character, so Windows paths survive; only `\"` inside double quotes is special.
 */
export function splitCommand(commandLine: string): string[] {
  const args: string[] = [];
  let current: string | undefined;
  let quote = "";
  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && commandLine[i + 1] === '"') current += commandLine[++i];
      else if (ch === quote) quote = "";
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current ??= "";
    } else if (/\s/.test(ch)) {
      if (current !== undefined) args.push(current);
      current = undefined;
    } else {
      current = (current ?? "") + ch;
    }
  }
  if (quote) throw new Error(`Adapter command has a ${quote} that is never closed.`);
  if (current !== undefined) args.push(current);
  return args;
}

/** Checks an adapter's answer. A malformed one is an error, never a silent pass. */
export function parseResponse(value: unknown): AgentResponse {
  let json: string | undefined;
  try {
    // Also takes a private copy, so that a module cannot change its answer while it is being judged.
    json = JSON.stringify(value);
  } catch {
    throw new Error("Adapter answer cannot be written as JSON.");
  }
  if (json && json.length > MAX_ANSWER) throw new Error("Adapter answered more than 2 MB.");
  const copy: unknown = json === undefined ? undefined : JSON.parse(json);
  if (!copy || typeof copy !== "object" || Array.isArray(copy)) throw new Error("Adapter must answer with a JSON object.");
  const raw = copy as { unsupported?: unknown; stop_run?: unknown; output?: unknown; tool_calls?: unknown; incomplete?: unknown };
  if (raw.unsupported === true) throw new UnsupportedRequestError();
  if (raw.stop_run) throw new StopRunError(typeof raw.stop_run === "string" ? raw.stop_run : "The adapter gave no reason.");
  if (typeof raw.output !== "string") throw new Error('Adapter answer has no "output" string.');
  const calls = raw.tool_calls ?? [];
  if (!Array.isArray(calls)) throw new Error('Adapter answer has a "tool_calls" that is not a list.');
  const incomplete = raw.incomplete ? (typeof raw.incomplete === "string" ? raw.incomplete : "no reason given") : undefined;
  return {
    ...(incomplete !== undefined && { incomplete }),
    output: raw.output,
    tool_calls: calls.map((call: Partial<ToolCall> | null) => {
      if (!call || typeof call.name !== "string") throw new Error("Adapter answer has a tool call without a name.");
      return { name: call.name, arguments: call.arguments ?? {} };
    })
  };
}

/**
 * Wraps any program as an agent. It is started once per case, without a shell:
 *   stdin:  one AgentRequest as JSON
 *   stdout: {"output": "...", "tool_calls": [{"name": "...", "arguments": {...}}]}  or  {"unsupported": true}
 *   With "incomplete": "<why>" the answer broke off; {"stop_run": "<why>"} ends the run.
 */
export function createCommandAgent(command: string | string[], timeoutMs = 120_000): Agent {
  const parts = Array.isArray(command) ? command : splitCommand(command);
  if (!parts[0]) throw new Error("Empty adapter command.");
  const ownGroup = process.platform !== "win32";

  const run = (request: AgentRequest): Promise<AgentResponse> =>
    new Promise((resolve, reject) => {
      const child = spawn(parts[0], parts.slice(1), { shell: false, stdio: ["pipe", "pipe", "pipe"], detached: ownGroup });
      let stdout = "";
      let stderr = "";
      let settled = false;

      const stop = () => {
        try {
          // The whole group, so helpers the adapter started do not outlive a timeout.
          if (ownGroup && child.pid) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      };
      running.add(stop);
      child.on("close", () => running.delete(stop));
      const fail = (message: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stop();
        reject(new Error(message));
      };
      const timer = setTimeout(() => fail(`Adapter gave no answer within ${timeoutMs / 1000}s.`), timeoutMs);

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        if (stdout.length > MAX_ANSWER) fail("Adapter answered more than 2 MB.");
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-2000)));
      child.on("error", (err) => fail(`Adapter could not be started: ${err.message}`));
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (settled) return;
        if (code !== 0) {
          const how = signal ? `was stopped by ${signal}` : `exited with code ${code}`;
          return fail(`Adapter ${how}. ${stderr.trim().slice(-300)}`.trim());
        }
        settled = true;
        clearTimeout(timer);
        let parsed: unknown;
        try {
          parsed = JSON.parse(stdout.replace(/^\ufeff/, ""));
        } catch {
          const start = stdout.trim().slice(0, 80);
          return reject(new Error(start ? `Adapter did not answer with JSON. It wrote: ${start}` : "Adapter answered nothing."));
        }
        try {
          resolve(parseResponse(parsed));
        } catch (err) {
          reject(err);
        }
      };
      child.on("close", finish);
      // A helper the adapter left running can keep the output open; the answer is complete once the adapter is gone.
      child.on("exit", (code, signal) => setTimeout(() => finish(code, signal), 1000).unref());
      // A program may answer without reading its input; that is not a failure.
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify(request));
    });

  return { name: `cmd:${path.basename(parts[0])}`, run };
}

/** Loads an ES module whose default export is `run(request)` or `{ name?, run }`. */
export async function loadModuleAgent(file: string, timeoutMs = 120_000): Promise<Agent> {
  const resolved = path.resolve(file);
  const mod = (await import(pathToFileURL(resolved).href)) as { default?: unknown; run?: unknown; name?: unknown };
  const source = (mod.default ?? mod) as { run?: unknown; name?: unknown };
  const run = typeof source === "function" ? source : source.run;
  if (typeof run !== "function") throw new Error(`${file} exports no run(request) function.`);
  const named = typeof source === "object" && typeof source.name === "string" ? source.name : undefined;
  return {
    name: named ?? path.basename(resolved),
    run: async (request) => {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Adapter gave no answer within ${timeoutMs / 1000}s.`)), timeoutMs);
      });
      try {
        return parseResponse(await Promise.race([Promise.resolve(run.call(source, request)), timeout]));
      } finally {
        clearTimeout(timer);
      }
    }
  };
}
