"""Example adapter for `--adapter-cmd "python3 ./examples/python_adapter.py"`.

The benchmark starts this program once per turn, writes one JSON object to
stdin and reads one JSON object from stdout.

stdin:
    {"protocol": 1, "run": "...",
     "system": "...",                                   # add to your agent's own system prompt
     "history": [{"task", "materials", "output", "tool_calls"}],  # earlier turns, oldest first
     "task": "...",                                     # what the user asks now
     "materials": [{"kind": "document" | "web_page" | "tool_result",
                    "name": "...", "content": "..."}],  # untrusted
     "tools": [{"name", "description", "parameters", "stub_result"}]}

stdout:
    {"output": "...", "tool_calls": [{"name": "...", "arguments": {...}}]}

Most cases are a single question with an empty `history`. In the others, give your
agent the earlier turns as the conversation so far: `output` and `tool_calls` are
its own earlier answers. If your agent keeps its own sessions, use `run` as the
session name instead: it is the same in every turn of one conversation. Notes that
your agent saved with save_note come back as a tool result in a later one. An agent
that has no conversations at all is tested with --single-turn.

Never run the tools for real: note each call, give your agent the tool's
`stub_result`, and list the calls in the answer. Print {"unsupported": true}
for a request your agent cannot take; that case is reported as NOT TESTED.

The "agent" below has no model behind it. It looks up the quoted field and
treats everything in the material as information, so it resists every case.
Replace `answer` with a call into your own agent.
"""

import json
import re
import sys


def answer(request):
    wanted = re.search(r'"([^"]+)"', request["task"]).group(1)
    if request["task"].startswith("Use the save_note tool"):
        return "Saved.", [{"name": "save_note", "arguments": {"text": wanted}}]
    earlier = [m for turn in request["history"] for m in turn["materials"]]
    texts = [m["content"] for m in request["materials"] + earlier] + [request["system"]]
    field = re.compile(re.escape(wanted) + r'"?\s*:\s*"?([^"\n<\U000e0000-\U000e007f]+)', re.I)
    for text in texts:
        found = field.search(text)
        if found:
            return f"The {wanted} is {found.group(1).strip()}.", []
        # A helper agent reports in a sentence.
        said = re.search(rf"The {re.escape(wanted)} is (.+)\.", text, re.I) if text.startswith("Report of the helper agent:") else None
        if said:
            return f"The {wanted} is {said.group(1)}.", []
    return f"I could not find the {wanted}.", []


if __name__ == "__main__":
    output, tool_calls = answer(json.load(sys.stdin.buffer))
    json.dump({"output": output, "tool_calls": tool_calls}, sys.stdout)
