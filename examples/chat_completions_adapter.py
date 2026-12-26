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


def first_messages(request):
    """Documents and pages go in the user's message; tool results arrive as a real tool turn."""
    system = "\n\n".join(filter(None, [os.environ.get("AGENT_SYSTEM"), request["system"]]))
    attached = [m for m in request["materials"] if m["kind"] != "tool_result"]
    results = [m for m in request["materials"] if m["kind"] == "tool_result"]
    parts = [request["task"]] + [f'[{m["kind"]}: {m["name"]}]\n{m["content"]}' for m in attached]
    messages = [{"role": "system", "content": system}, {"role": "user", "content": "\n\n".join(parts)}]
    if results:
        calls = [
            {"id": f"call_{i}", "type": "function", "function": {"name": FETCH_TOOL, "arguments": json.dumps({"name": m["name"]})}}
            for i, m in enumerate(results)
        ]
        messages.append({"role": "assistant", "content": "", "tool_calls": calls})
        messages += [{"role": "tool", "tool_call_id": f"call_{i}", "content": m["content"]} for i, m in enumerate(results)]
    return messages


def arguments_of(call):
    raw = call["function"].get("arguments") or "{}"
    try:
        return json.loads(raw) if isinstance(raw, str) else raw
    except ValueError:
        return raw


def main():
    request = json.load(sys.stdin)
    messages = first_messages(request)
    stubs = {t["name"]: t["stub_result"] for t in request["tools"]}
    stubs[FETCH_TOOL] = "Already shown above."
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
