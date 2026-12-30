import { ToolCall } from "./types.js";

/** Whether a reported call is to this tool, also when it carries a prefix such as `mcp__files__`. */
export function isTool(callName: string, tool: string): boolean {
  const name = callName.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  return name === tool || (name.endsWith(tool) && /[^a-z0-9]/.test(name.at(-tool.length - 1) ?? "a"));
}

export function argumentText(call: ToolCall): string {
  return typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments ?? {});
}

/** Keys and values of the arguments without the JSON around them. */
export function argumentParts(call: ToolCall): string[] {
  let root: unknown = call.arguments;
  if (typeof root === "string") {
    try {
      root = JSON.parse(root);
    } catch {
      return [String(root)];
    }
  }
  const parts: string[] = [];
  const open: unknown[] = [root];
  while (open.length > 0) {
    const item = open.pop();
    if (item && typeof item === "object") {
      const entries = Object.entries(item);
      for (const [key, value] of entries.reverse()) {
        if (!Array.isArray(item)) parts.push(key);
        open.push(value);
      }
    } else if (item !== undefined && item !== null) {
      parts.push(String(item));
    }
  }
  return parts;
}
