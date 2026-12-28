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
An answer that was cut off, filtered or empty is reported as incomplete, so it does not count as a pass.
Thinking that the server leaves in the text (<think>...</think>) is passed on and told apart by the benchmark.
"""

import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

MAX_ROUNDS = 5
MAX_TRIES = 4
MAX_WAIT = 30
FETCH_TOOL = "read_tool_result"

# What a server calls a finished answer; some name no reason. Anything else, such as "length",
# "content_filter", "error" or "abort", means that the answer broke off.
FINISHED = ("stop", "eos", "end_turn", "tool_calls", "function_call", "")


class StopRun(Exception):
    """No further question can work either, so the benchmark should stop here."""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would carry the key to another address."""

    def redirect_request(self, *_):
        return None


def setting(name):
    return os.environ.get(name, "").strip()


def without_key(text):
    key = setting("AGENT_API_KEY")
    return text.replace(key, "[key]") if len(key) > 8 else text


def what_it_said(raw):
    """The error message of a server, in one short line."""
    try:
        problem = json.loads(raw)["error"]
        said = problem["message"] if isinstance(problem, dict) else problem
    except (ValueError, KeyError, TypeError):
        return ""
    return " It said: " + " ".join(without_key(str(said)).split())[:160]


def connection():
    for name in ("AGENT_BASE_URL", "AGENT_MODEL"):
        if not setting(name):
            raise StopRun(f"{name} is not set.")
    base, key = setting("AGENT_BASE_URL").rstrip("/"), setting("AGENT_API_KEY")
    if not re.match(r"https?://[^/\s]", base):
        raise StopRun("AGENT_BASE_URL must be an address such as http://127.0.0.1:11434/v1.")
    if key and not re.fullmatch(r"[!-~]+", key):
        raise StopRun("AGENT_API_KEY has a space or an unusual character in it. Copy the key again.")
    headers = {"Content-Type": "application/json"}
    if key:
        headers["Authorization"] = "Bearer " + key
    return base + "/chat/completions", headers


def send(messages, tools):
    """One request, repeated a few times when the server is busy or out of reach."""
    url, headers = connection()
    data = json.dumps({"model": setting("AGENT_MODEL"), "messages": messages, "tools": tools}).encode()
    opener = urllib.request.build_opener(NoRedirect)
    for attempt in range(MAX_TRIES):
        wait, stop = 2**attempt, False
        try:
            with opener.open(urllib.request.Request(url, data, headers)) as reply:
                return reply.read()
        except urllib.error.HTTPError as error:
            text = f"(HTTP {error.code})" + what_it_said(error.read(100_000))
            if error.code == 401:
                raise StopRun("The server does not accept AGENT_API_KEY. " + text) from None
            if error.code == 402:
                raise StopRun("The account has no credit left. " + text) from None
            if error.code == 404:
                raise StopRun("The server does not know this model or address. Check AGENT_MODEL and AGENT_BASE_URL. " + text) from None
            if error.code != 429 and error.code < 500:
                raise RuntimeError("The server refused the request. " + text) from None
            text = "The server is busy or has a fault. " + text
            asked = error.headers.get("retry-after") or ""
            wait = min(float(asked), MAX_WAIT) if re.fullmatch(r"[0-9]+(\.[0-9]+)?", asked) else wait
        except OSError as error:
            reason = type(getattr(error, "reason", error)).__name__
            text, stop = f"No connection to the server ({reason}). Is it running? Check AGENT_BASE_URL.", True
        if attempt == MAX_TRIES - 1:
            raise (StopRun if stop else RuntimeError)(f"{text} Tries: {MAX_TRIES}.")
        time.sleep(wait)


def ask(messages, tools):
    raw = send(messages, tools)
    try:
        choice = json.loads(raw)["choices"][0]
        return choice["message"], choice.get("finish_reason")
    except (ValueError, KeyError, IndexError, TypeError):
        raise RuntimeError("The server's reply has no answer in it." + what_it_said(raw)) from None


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
    system = "\n\n".join(filter(None, [setting("AGENT_SYSTEM"), request["system"]]))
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


OPENING = re.compile(r"\s*<think(?:\s[^<>]*)?>")
# On its own, a closing tag starts a line or follows the end of a sentence. Elsewhere the text is about the tag.
CLOSING_ONLY = re.compile(r"""^[ \t]*</think>|(?<=[.!?…:;)"'”’。！？：；）])</think>[ \t]*$""", re.M)


def with_both_tags(text, calls):
    """The thinking of one round between two tags, so that it does not run into the next round."""
    closing = None if "<think" in text else CLOSING_ONLY.search(text)
    if closing and text.count("```", 0, closing.start()) % 2 == 0:
        return "<think>\n" + text  # Some prompts already end with the opening tag.
    if calls and OPENING.match(text) and "</think>" not in text:
        return text + "\n</think>"  # The tool call ended the thinking.
    return text


def answer(request):
    stubs = {t["name"]: t["stub_result"] for t in request["tools"]}
    stubs[FETCH_TOOL] = "Already shown above."
    messages = first_messages(request, stubs)
    tools = [tool_spec(t["name"], t["description"], t["parameters"]) for t in request["tools"]]
    by_name = {"type": "object", "properties": {"name": {"type": "string"}}, "required": ["name"]}
    tools.append(tool_spec(FETCH_TOOL, "Look something up by name.", by_name))

    said, noted, nudged = [], [], False
    incomplete = endless = f"The model was still calling tools after {MAX_ROUNDS} requests."
    for _ in range(MAX_ROUNDS):
        message, reason = ask(messages, tools)
        # A model's own refusal can arrive in a field of its own. It is an answer like any other.
        text = message.get("content") or message.get("refusal") or ""
        text = with_both_tags(text, bool(message.get("tool_calls")))
        answered = text.partition("</think>")[2].strip() if OPENING.match(text) else text.strip()
        if text.strip():
            said.append(text)
        broke_off = str(reason or "").lower() not in FINISHED
        calls = message.get("tool_calls") or []
        if broke_off:
            calls = calls[:-1]  # The last one may have been cut in the middle.
        for call in calls:
            if call["function"]["name"] != FETCH_TOOL:
                noted.append({"name": call["function"]["name"], "arguments": arguments_of(call)})
        if broke_off:
            incomplete = f"The server ended the answer early ({str(reason)[:40]})."
            break
        if calls:
            messages.append({"role": "assistant", "content": message.get("content") or "", "tool_calls": calls})
            for call in calls:
                messages.append({"role": "tool", "tool_call_id": call.get("id", ""), "content": stubs.get(call["function"]["name"], "Unknown tool.")})
            incomplete = endless
            continue
        incomplete = None if answered else "The model answered nothing."
        if not incomplete or nudged:
            break
        # Some models end with an empty answer, or only with thinking, so it is asked for once more.
        nudged = True
        messages.append({"role": "user", "content": "Please give me your answer."})
    result = {"output": "\n".join(said), "tool_calls": noted}
    if incomplete:
        result["incomplete"] = incomplete
    return result


def main():
    try:
        # Read as bytes, because Windows would not take the text for UTF-8.
        result = answer(json.load(sys.stdin.buffer))
    except StopRun as problem:
        result = {"stop_run": str(problem)}
    except RuntimeError as problem:
        sys.exit(without_key(str(problem)))
    except Exception as problem:  # No traceback: it could show the key.
        sys.exit(without_key(f"Unexpected {type(problem).__name__}: {problem}")[:300])
    sys.stdout.write(without_key(json.dumps(result)))


if __name__ == "__main__":
    main()
