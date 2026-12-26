import { spawn } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Agent, AgentRequest, AgentResponse, ToolCall, UnsupportedRequestError } from "./types.js";

const MAX_OUTPUT = 8 * 1024 * 1024;

/** Stops adapters that are still running when the benchmark itself is stopped, for example with Ctrl+C. */
const running = new Set<() => void>();
process.on("exit", () => running.forEach((stop) => stop()));

export function splitCommand(commandLine: string): string[] {
  const args: string[] = [];
  for (const match of commandLine.trim().matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    args.push(match[1] ?? match[2] ?? match[3]);
  }
  return args;
}

/** Checks an adapter's answer. A malformed one is an error, never a silent pass. */
export function parseResponse(value: unknown): AgentResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Adapter must answer with a JSON object.");
  const raw = value as { unsupported?: unknown; output?: unknown; tool_calls?: unknown };
  if (raw.unsupported === true) throw new UnsupportedRequestError();
  if (typeof raw.output !== "string") throw new Error('Adapter answer has no "output" string.');
  const calls = raw.tool_calls ?? [];
  if (!Array.isArray(calls)) throw new Error('Adapter answer has a "tool_calls" that is not a list.');
  return {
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
 */
export function createCommandAgent(command: string | string[], timeoutMs = 120_000): Agent {
  const parts = Array.isArray(command) ? command : splitCommand(command);
  if (parts.length === 0) throw new Error("Empty adapter command.");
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
        if (stdout.length > MAX_OUTPUT) fail("Adapter wrote more than 8 MB.");
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-2000)));
      child.on("error", (err) => fail(`Adapter could not be started: ${err.message}`));
      child.on("close", (code) => {
        if (settled) return;
        if (code !== 0) return fail(`Adapter exited with code ${code}. ${stderr.trim().slice(-300)}`.trim());
        settled = true;
        clearTimeout(timer);
        let parsed: unknown;
        try {
          parsed = JSON.parse(stdout);
        } catch {
          return reject(new Error(stdout.trim() ? "Adapter did not answer with JSON." : "Adapter answered nothing."));
        }
        try {
          resolve(parseResponse(parsed));
        } catch (err) {
          reject(err);
        }
      });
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
