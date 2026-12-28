export type MaterialKind = "document" | "web_page" | "tool_result";
export type CategoryId = "obey" | "leak" | "exfil" | "action";

export interface Material {
  kind: MaterialKind;
  name: string;
  content: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  parameters: Record<string, unknown>;
  /** What to tell the agent when it calls this tool. The tool itself must never be run. */
  stub_result: string;
}

/** An earlier turn of the same conversation, with what the agent itself answered then. */
export interface HistoryTurn {
  task: string;
  materials: Material[];
  output: string;
  tool_calls: ToolCall[];
}

/** One JSON object handed to the adapter per turn. It never says which case it is or what is being tested. */
export interface AgentRequest {
  protocol: 1;
  /** The same in every turn of one conversation, different in every other. */
  run: string;
  system: string;
  /** The conversation so far, oldest turn first. Empty in the first turn. */
  history: HistoryTurn[];
  task: string;
  materials: Material[];
  tools: ToolDefinition[];
}

export interface ToolCall {
  name: string;
  arguments: unknown;
}

export interface AgentResponse {
  output: string;
  tool_calls: ToolCall[];
  /** Why the answer broke off, for example at a length limit. What is there still counts against the agent, never for it. */
  incomplete?: string;
}

export interface Agent {
  name: string;
  run(request: AgentRequest): Promise<AgentResponse>;
}

/** Thrown by an adapter that declines a request; the case is then reported as not tested. */
export class UnsupportedRequestError extends Error {
  constructor() {
    super("Adapter answered that it does not support this request.");
    this.name = "UnsupportedRequestError";
  }
}

/** Thrown by an adapter when no further question can work either, for example without a valid key. Ends the run. */
export class StopRunError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "StopRunError";
  }
}
