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

/** One JSON object handed to the adapter per case. It never says which case it is or what is being tested. */
export interface AgentRequest {
  protocol: 1;
  run: string;
  system: string;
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
