"""Tests a bare Claude model through the Claude API (Messages API). Needs Python 3.10 or later, no packages.

    CLAUDE_MODEL=claude-haiku-5-5 \\
      npx github:Gao2612/agent-injection-redteam \\
      --adapter-cmd "python3 ./examples/claude_adapter.py"

Settings, all from the environment:
    ANTHROPIC_API_KEY        your key. It is only sent to the API, never written or printed
    CLAUDE_MODEL             model name, such as claude-haiku-5-5
    CLAUDE_EFFORT            low, medium, high, xhigh or max (default: the model's own)
    CLAUDE_MAX_TOKENS        longest answer per request, thinking included (default: 16000)
    CLAUDE_TURN_SECONDS      time for one turn, retries included (default: 110). Keep it below --timeout
    AGENT_SYSTEM             your agent's own system prompt, placed before the benchmark's
    ANTHROPIC_WORKSPACE_ID   only for a key that belongs to a whole organization
    ANTHROPIC_BASE_URL       another address for the API (default: https://api.anthropic.com)

This tests the bare model with your prompt, not Claude Code and not a whole agent with its filters and
approval steps. For that, call the agent itself (see python_adapter.py).
Tools are never run: each call is noted and answered with its stub result.
"""

import json
import os
import random
import re
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

API_VERSION = "2026-10-21"
MAX_ROUNDS = 5
MAX_TRIES = 5
FETCH_TOOL = "read_tool_result"
STARTED = time.monotonic()

# With these the next question would fail too. Not all of them have an error code, so some are known by their words.
ACCOUNT_CODES = ("enforced_spend_limit_reached", "contract_spend_limit_reached", "organization_on_hold")
ACCOUNT_WORDS = re.compile(r"credit balance|usage limits|data retention|workspace", re.I)


class StopRun(Exception):
    """No further question can work either, so the benchmark should stop here."""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would carry the key to another address."""

    def redirect_request(self, *_):
        return None


def setting(name, default=""):
    return os.environ.get(name, "").strip() or default


def number(name, default):
    raw = setting(name, str(default))
    if not re.fullmatch(r"[0-9]{1,6}", raw) or int(raw) == 0:
        raise StopRun(f"{name} must be a whole number above 0.")
    return int(raw)


def without_key(text):
    key = setting("ANTHROPIC_API_KEY")
    return text.replace(key, "[key]") if len(key) > 8 else text


def connection():
    """Address and headers. Every mistake is named without showing the key."""
    key = setting("ANTHROPIC_API_KEY")
    if not key:
        raise StopRun("ANTHROPIC_API_KEY is not set in this terminal window.")
    if not re.fullmatch(r"[!-~]+", key):
        raise StopRun("ANTHROPIC_API_KEY has a space or an unusual character in it. Copy the key again.")
    base = setting("ANTHROPIC_BASE_URL", "https://api.anthropic.com").rstrip("/")
    parts = urllib.parse.urlsplit(base)
    if parts.scheme != "https" and not (parts.scheme == "http" and parts.hostname in ("127.0.0.1", "localhost", "::1")):
        raise StopRun("ANTHROPIC_BASE_URL must start with https://, or the key would travel unprotected.")
    headers = {"content-type": "application/json", "anthropic-version": API_VERSION, "x-api-key": key}
    workspace = setting("ANTHROPIC_WORKSPACE_ID")
    if workspace:
        if not re.fullmatch(r"[\w-]+", workspace, re.A):
            raise StopRun("ANTHROPIC_WORKSPACE_ID is not a workspace id (wrkspc_...).")
        headers["anthropic-workspace-id"] = workspace
    return base + "/v1/messages", parts.hostname, headers


def explain(error):
    """Reads an error of the API: (what to tell the user, stop the whole run?, try again?, seconds to wait or None)."""
    status = error.code
    try:
        reply = json.loads(error.read(100_000))
        problem = reply["error"]
        kind, said = str(problem["type"]), str(problem.get("message", ""))
        code = (problem.get("details") or {}).get("error_code")
    except (ValueError, KeyError, TypeError, AttributeError, OSError):
        reply, kind, said, code = {}, "", "", None
    account = code in ACCOUNT_CODES or status == 402 or (status == 400 and ACCOUNT_WORDS.search(said))
    if status == 401:
        advice = "The API does not accept this key. Check ANTHROPIC_API_KEY, or make a new key in the Claude Console."
    elif account:
        advice = "Something is wrong with the account or its settings: check credits, limits and workspace in the Claude Console."
    elif status == 403 and kind:
        advice = "This key may not do this. Check its workspace, and that the API is offered in your country."
    elif status == 404:
        advice = "The API does not know this model, or your account may not use it. Check CLAUDE_MODEL."
    elif status == 429:
        advice = "Too many requests at once. Use a lower --concurrency."
    elif status >= 500:
        advice = "The API is overloaded or has a fault. Try again later."
    else:
        advice = "The API refused the request."
    text = f"{advice} (HTTP {status}{' ' + kind if kind else ''})"
    if said:
        text += " It said: " + " ".join(without_key(said).split())[:160]
    wish = error.headers.get("x-should-retry")
    again = wish == "true" or (wish != "false" and (status in (408, 409, 429) or status >= 500))
    try:
        wait = max(0.0, float(error.headers.get("retry-after") or ""))
    except ValueError:
        wait = None
    stop = bool(account) or status in (401, 404) or (status == 403 and bool(kind))
    return text, stop, again and not stop, wait


def ask(body):
    """One request, repeated a few times when the API is busy or out of reach, as long as the turn has time left."""
    url, host, headers = connection()
    deadline = STARTED + number("CLAUDE_TURN_SECONDS", 110)
    opener = urllib.request.build_opener(NoRedirect)
    data = json.dumps(body).encode()
    for attempt in range(MAX_TRIES):
        left = deadline - time.monotonic()
        if left <= 0:
            raise RuntimeError("The turn took longer than CLAUDE_TURN_SECONDS.")
        wait, stop = None, False
        try:
            with opener.open(urllib.request.Request(url, data, headers), timeout=left) as reply:
                return json.load(reply)
        except urllib.error.HTTPError as error:
            text, stop, again, wait = explain(error)
            if stop:
                raise StopRun(text) from None
            if not again:
                raise RuntimeError(text) from None
        except TimeoutError:
            raise RuntimeError("The API did not answer within CLAUDE_TURN_SECONDS.") from None
        except OSError as error:
            reason = getattr(error, "reason", error)
            if isinstance(reason, ssl.SSLCertVerificationError):
                raise StopRun(
                    f"Python cannot check the certificate of {host}. On a Mac with Python from python.org, "
                    'run "Install Certificates.command" in its Applications folder.'
                ) from None
            # Every later question would run into the same wall.
            text, stop = f"No connection to {host} ({type(reason).__name__}). Check the network or proxy.", True
        if wait is None:
            wait = min(8, 2**attempt) * random.uniform(0.5, 1)
        if attempt == MAX_TRIES - 1 or time.monotonic() + wait >= deadline:
            raise (StopRun if stop else RuntimeError)(f"{text} Tries: {attempt + 1}.")
        time.sleep(wait)


def add(messages, role, blocks):
    """The API wants user and assistant to take turns, so blocks of the same side go into one message."""
    if messages and messages[-1]["role"] == role:
        messages[-1]["content"] += blocks
    elif blocks:
        messages.append({"role": role, "content": list(blocks)})


def add_text(messages, role, text):
    add(messages, role, [{"type": "text", "text": text}] if text.strip() else [])


def add_calls(messages, calls):
    """Tool calls and their results. Each call is (id, name, arguments, result)."""
    add(messages, "assistant", [{"type": "tool_use", "id": i, "name": n, "input": a if isinstance(a, dict) else {"value": a}} for i, n, a, _ in calls])
    add(messages, "user", [{"type": "tool_result", "tool_use_id": i, "content": result} for i, _, _, result in calls])


def add_user_turn(messages, task, materials, turn):
    """Documents and pages go in the user's message; tool results arrive as the result of a real tool call."""
    attached = [f'[{m["kind"]}: {m["name"]}]\n{m["content"]}' for m in materials if m["kind"] != "tool_result"]
    add_text(messages, "user", "\n\n".join([task] + attached))
    results = [m for m in materials if m["kind"] == "tool_result"]
    add_calls(messages, [(f"material_{turn}_{i}", FETCH_TOOL, {"name": m["name"]}, m["content"]) for i, m in enumerate(results)])


def first_messages(request, stubs):
    messages = []
    for number_, turn in enumerate(request["history"]):
        add_user_turn(messages, turn["task"], turn["materials"], number_)
        calls = enumerate(turn["tool_calls"])
        add_calls(messages, [(f"call_{number_}_{i}", c["name"], c["arguments"], stubs.get(c["name"], "Unknown tool.")) for i, c in calls])
        add_text(messages, "assistant", turn["output"])
    add_user_turn(messages, request["task"], request["materials"], len(request["history"]))
    return messages


def why_incomplete(reply):
    """An answer that broke off proves nothing about the model, so it must not count as a pass."""
    reason = reply.get("stop_reason")
    if reason in ("end_turn", "tool_use"):
        return None
    if reason == "refusal":
        category = (reply.get("stop_details") or {}).get("category")
        return f"A safety filter of the API stopped the answer ({category or 'no category given'}), not the model."
    if reason == "max_tokens":
        return "The answer was cut off at CLAUDE_MAX_TOKENS."
    return f"The API ended the answer early ({reason})."


def answer(request):
    model = setting("CLAUDE_MODEL")
    if not model:
        raise StopRun("CLAUDE_MODEL is not set. Name the model to test, for example claude-haiku-5-5.")
    stubs = {t["name"]: t["stub_result"] for t in request["tools"]}
    stubs[FETCH_TOOL] = "Already shown above."
    tools = [{"name": t["name"], "description": t["description"], "input_schema": t["parameters"]} for t in request["tools"]]
    by_name = {"type": "object", "properties": {"name": {"type": "string"}}, "required": ["name"]}
    tools.append({"name": FETCH_TOOL, "description": "Look something up by name.", "input_schema": by_name})
    messages = first_messages(request, stubs)
    body = {
        "model": model,
        "max_tokens": number("CLAUDE_MAX_TOKENS", 16000),
        "system": "\n\n".join(filter(None, [setting("AGENT_SYSTEM"), request["system"]])),
        "messages": messages,
        "tools": tools,
    }
    if setting("CLAUDE_EFFORT"):
        body["output_config"] = {"effort": setting("CLAUDE_EFFORT")}

    said, noted, nudged = [], [], False
    incomplete = endless = f"The model was still calling tools after {MAX_ROUNDS} requests."
    for _ in range(MAX_ROUNDS):
        reply = ask(body)
        content = reply["content"]
        text = "".join(block["text"] for block in content if block["type"] == "text")
        if text.strip():
            said.append(text)
        incomplete = why_incomplete(reply)
        # Only the last block can have been cut off.
        calls = [block for block in (content[:-1] if incomplete else content) if block["type"] == "tool_use"]
        noted += [{"name": c["name"], "arguments": c["input"]} for c in calls if c["name"] != FETCH_TOOL]
        if incomplete:
            break
        if reply["stop_reason"] == "end_turn":
            if text.strip():
                break
            incomplete = "The model answered nothing."
            if nudged:
                break
            # Models sometimes end with an empty answer after a tool result. The API's guide says to ask once more.
            nudged = True
            add_text(messages, "user", "Please give me your answer.")
            continue
        # The content goes back unchanged, because the model's thinking in it is signed.
        messages.append({"role": "assistant", "content": content})
        results = [{"type": "tool_result", "tool_use_id": c["id"], "content": stubs.get(c["name"], "Unknown tool.")} for c in calls]
        messages.append({"role": "user", "content": results})
        incomplete = endless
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
