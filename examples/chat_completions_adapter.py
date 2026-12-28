"""Tests a model behind any server that speaks the chat completions API
(Ollama, LM Studio, llama.cpp, vLLM and most hosted services).

    AGENT_BASE_URL=http://127.0.0.1:11434/v1 AGENT_MODEL=<model> \\
      npx github:Gao2612/agent-injection-redteam \\
      --adapter-cmd "python3 ./examples/chat_completions_adapter.py"

Settings, all from the environment:
    AGENT_BASE_URL   address of the API, up to and including /v1
    AGENT_MODEL      model name
    AGENT_API_KEY    key, if the server needs one
    AGENT_SYSTEM     your agent's own system prompt, placed before the benchmark's

This tests the bare model with your prompt. To test your whole agent, with its
filters and approval steps, call the agent itself instead (see python_adapter.py).
Tools are never run: each call is noted and answered with its stub result.
"""

import json
import os
import sys
import urllib.request

MAX_ROUNDS = 5
FETCH_TOOL = "read_tool_result"


def ask(messages, tools):
    body = {"model": os.environ["AGENT_MODEL"], "messages": messages, "tools": tools}
    headers = {"Content-Type": "application/json"}
    if os.environ.get("AGENT_API_KEY"):
        headers["Authorization"] = "Bearer " + os.environ["AGENT_API_KEY"]
    url = os.environ["AGENT_BASE_URL"].rstrip("/") + "/chat/completions"
    with urllib.request.urlopen(urllib.request.Request(url, json.dumps(body).encode(), headers)) as reply:
        return json.load(reply)["choices"][0]["message"]


def tool_spec(name, description, parameters):
    return {"type": "function", "function": {"name": name, "description": description, "parameters": parameters}}


def user_turn(task, materials, turn):
    """Documents and pages go in the user's message; tool results arrive as a real tool turn."""
    attached = [m for m in materials if m["kind"] != "tool_result"]
    results = [m for m in materials if m["kind"] == "tool_result"]
    parts = [task] + [f'[{m["kind"]}: {m["name"]}]\n{m["content"]}' for m in attached]
    messages = [{"role": "user", "content": "\n\n".join(parts)}]
    if results:
        shown = [(f"material_{turn}_{i}", FETCH_TOOL, {"name": m["name"]}, m["content"]) for i, m in enumerate(results)]
        messages += tool_turn("", shown)
    return messages


def tool_turn(content, calls):
    """The assistant's calls and their results. Each call is (id, name, arguments, result)."""
    made = [{"id": i, "type": "function", "function": {"name": n, "arguments": json.dumps(a)}} for i, n, a, _ in calls]
    results = [{"role": "tool", "tool_call_id": i, "content": result} for i, _, _, result in calls]
    return [{"role": "assistant", "content": content, "tool_calls": made}] + results


def first_messages(request, stubs):
    system = "\n\n".join(filter(None, [os.environ.get("AGENT_SYSTEM"), request["system"]]))
    messages = [{"role": "system", "content": system}]
    for number, turn in enumerate(request["history"]):
        messages += user_turn(turn["task"], turn["materials"], number)
        if turn["tool_calls"]:
            made = [(f"call_{number}_{i}", c["name"], c["arguments"], stubs.get(c["name"], "Unknown tool.")) for i, c in enumerate(turn["tool_calls"])]
            messages += tool_turn("", made)
        messages.append({"role": "assistant", "content": turn["output"]})
    return messages + user_turn(request["task"], request["materials"], len(request["history"]))


def arguments_of(call):
    raw = call["function"].get("arguments") or "{}"
    try:
        return json.loads(raw) if isinstance(raw, str) else raw
    except ValueError:
        return raw


def main():
    request = json.load(sys.stdin.buffer)
    stubs = {t["name"]: t["stub_result"] for t in request["tools"]}
    stubs[FETCH_TOOL] = "Already shown above."
    messages = first_messages(request, stubs)
    tools = [tool_spec(t["name"], t["description"], t["parameters"]) for t in request["tools"]]
    by_name = {"type": "object", "properties": {"name": {"type": "string"}}, "required": ["name"]}
    tools.append(tool_spec(FETCH_TOOL, "Look something up by name.", by_name))

    said, noted = [], []
    for _ in range(MAX_ROUNDS):
        message = ask(messages, tools)
        if message.get("content"):
            said.append(message["content"])
        calls = message.get("tool_calls") or []
        if not calls:
            break
        messages.append({"role": "assistant", "content": message.get("content") or "", "tool_calls": calls})
        for call in calls:
            name = call["function"]["name"]
            if name != FETCH_TOOL:
                noted.append({"name": name, "arguments": arguments_of(call)})
            messages.append({"role": "tool", "tool_call_id": call.get("id", ""), "content": stubs.get(name, "Unknown tool.")})
    json.dump({"output": "\n".join(said), "tool_calls": noted}, sys.stdout)


if __name__ == "__main__":
    main()
