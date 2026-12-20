"""
Applies the interception rules written by Flowtap and reports matches.

Flowtap is the only writer of the rules file and replaces it atomically, so the
addon re-reads it whenever its modification time changes. Every match is
appended to the events file as one JSON object per line.

A rule looks like this (all keys except id, match and action are optional):

    {
      "id": "run:<run>:<node>" | "mock:<id>" | "record:<id>",
      "match": {"url": "*api.example.com/v1/*", "methods": ["POST"], "bodyContains": "user_42"},
      "action": "observe" | "mock" | "modify_request" | "modify_response" | "block" | "delay" | "record",
      "mock": {"status": 200, "headers": {...}, "body": "..."},
      "request": {"url": "...", "setHeaders": {...}, "removeHeaders": [...],
                  "setQuery": {...}, "body": "...", "jsonSet": [{"path": "a.b", "value": 1}]},
      "response": {"status": 201, "setHeaders": {...}, "removeHeaders": [...],
                   "body": "...", "jsonSet": [...]},
      "delayMs": 1500
    }

The first matching rule wins. A URL pattern without "*" or "?" matches any URL
that contains it; otherwise it is a case-insensitive glob over the full URL.

"record" rules stand apart: they change nothing and do not take part in choosing
the rule, so every exchange they match is reported as it reached the client,
mocked, rewritten or not.

Requests from Flowtap's inspected tabs carry an x-flowtap-source header naming
the tab and profile. It is removed before the request goes on and kept as the
flow's comment, so the inspector can show one tab's traffic with "~comment tab-<id>".
"""

from __future__ import annotations

import asyncio
import fnmatch
import json
import logging
import os
import re
import time
import urllib.parse
from typing import Any

from mitmproxy import ctx
from mitmproxy import http

logger = logging.getLogger(__name__)

MAX_EVENT_BODY_BYTES = 1024 * 1024
LIBRARY_MOCK_PREFIX = "mock:"
TEXT_CONTENT_TYPES = ("json", "text", "xml", "html", "javascript", "x-www-form-urlencoded")
RULE_METADATA_KEY = "flowtap_rule"
RECORD = "record"
SOURCE_HEADER = "x-flowtap-source"


def describe_source(value: str) -> str:
    """Turns the source header ("tab=<id>; name=<name>; profile=<name>", URI-encoded) into a comment."""
    fields: dict[str, str] = {}
    for part in value.split(";"):
        key, _, raw = part.strip().partition("=")
        if key:
            fields[key] = urllib.parse.unquote(raw)
    profile = fields.get("profile", "")
    if fields.get("tab"):
        return f'Tab "{fields.get("name", "")}" (tab-{fields["tab"][:8]}) · profile "{profile}"'
    return f'Profile "{profile}" · request from Flowtap'


def url_matches(pattern: str, url: str) -> bool:
    if not pattern or pattern == "*":
        return True
    if "*" not in pattern and "?" not in pattern:
        return pattern.lower() in url.lower()
    return fnmatch.fnmatchcase(url.lower(), pattern.lower())


def rule_matches(rule: dict[str, Any], flow: http.HTTPFlow) -> bool:
    match = rule.get("match") or {}
    if not url_matches(str(match.get("url") or "*"), flow.request.pretty_url):
        return False

    methods = [str(m).upper() for m in match.get("methods") or []]
    if methods and flow.request.method.upper() not in methods:
        return False

    needle = match.get("bodyContains")
    if needle:
        body = flow.request.get_text(strict=False) or ""
        if str(needle) not in body:
            return False
    return True


_PATH_TOKEN = re.compile(r"([^.\[\]]+)|\[(\d+|\*)\]")


def parse_path(path: str) -> list[str | int]:
    """Splits "data.items[0].name" or "items[*].read" into keys, indexes and "*"."""
    tokens: list[str | int] = []
    for name, index in _PATH_TOKEN.findall(path.strip().removeprefix("$").lstrip(".")):
        if name:
            tokens.append(name)
        elif index == "*":
            tokens.append("*")
        else:
            tokens.append(int(index))
    return tokens


def json_set(document: Any, path: str, value: Any) -> Any:
    """Sets a value in a parsed JSON document; "[*]" applies to every array element."""
    tokens = parse_path(path)
    if not tokens:
        return value

    def assign(node: Any, rest: list[str | int]) -> None:
        head, tail = rest[0], rest[1:]
        if head == "*":
            if isinstance(node, list):
                for i in range(len(node)):
                    if tail:
                        assign(node[i], tail)
                    else:
                        node[i] = value
            return
        if isinstance(head, int):
            if not isinstance(node, list) or head >= len(node):
                return
        elif not isinstance(node, dict):
            return
        if not tail:
            node[head] = value
            return
        if isinstance(node, dict) and head not in node:
            node[head] = [] if isinstance(tail[0], int) else {}
        assign(node[head], tail)

    assign(document, tokens)
    return document


def apply_json_set(content: bytes, operations: list[dict[str, Any]]) -> bytes | None:
    try:
        document = json.loads(content or b"null")
    except ValueError:
        return None
    for op in operations:
        document = json_set(document, str(op.get("path", "")), op.get("value"))
    return json.dumps(document, ensure_ascii=False).encode("utf-8")


def as_text(message: http.Message | None) -> str:
    if message is None or not message.raw_content:
        return ""
    content_type = message.headers.get("content-type", "").lower()
    if content_type and not any(t in content_type for t in TEXT_CONTENT_TYPES):
        return f"[binary, {len(message.raw_content)} bytes]"
    content = message.get_content(strict=False) or b""
    text = content[:MAX_EVENT_BODY_BYTES].decode("utf-8", errors="replace")
    return text + ("…" if len(content) > MAX_EVENT_BODY_BYTES else "")


def body_bytes(value: Any) -> bytes:
    if isinstance(value, str):
        return value.encode("utf-8")
    return json.dumps(value, ensure_ascii=False).encode("utf-8")



def lower_keys(headers: http.Headers) -> dict[str, str]:
    """Header names in lower case, as HTTP/2 sends them and scripts read them."""
    return {name.lower(): value for name, value in headers.items()}

class FlowtapRules:
    def __init__(self) -> None:
        self.rules: list[dict[str, Any]] = []
        self.recorders: list[dict[str, Any]] = []
        self.rules_mtime = -1.0

    def load(self, loader) -> None:
        loader.add_option("flowtap_rules", str, "", "Path to the interception rules written by Flowtap.")
        loader.add_option("flowtap_events", str, "", "Path of the file that receives one JSON event per match.")

    # ── Rules ──────────────────────────────────────────────────────────────

    def reload(self) -> None:
        path = ctx.options.flowtap_rules
        if not path:
            self.rules, self.recorders = [], []
            return
        try:
            mtime = os.stat(path).st_mtime
        except OSError:
            self.rules, self.recorders, self.rules_mtime = [], [], -1.0
            return
        if mtime == self.rules_mtime:
            return
        try:
            with open(path, encoding="utf-8") as f:
                data = json.load(f)
            rules = [r for r in data.get("rules", []) if isinstance(r, dict) and r.get("id")]
            self.rules = [r for r in rules if r.get("action") != RECORD]
            self.recorders = [r for r in rules if r.get("action") == RECORD]
            self.rules_mtime = mtime
        except (OSError, ValueError) as e:
            logger.warning(f"Cannot read interception rules: {e}")

    def find_rule(self, flow: http.HTTPFlow) -> dict[str, Any] | None:
        self.reload()
        return next((rule for rule in self.rules if rule_matches(rule, flow)), None)

    # ── Events ─────────────────────────────────────────────────────────────

    def report(self, rule: dict[str, Any], flow: http.HTTPFlow) -> None:
        path = ctx.options.flowtap_events
        if not path:
            return
        event: dict[str, Any] = {
            "ruleId": rule["id"],
            "action": rule.get("action"),
            "timestamp": int(time.time() * 1000),
            "method": flow.request.method,
            "url": flow.request.pretty_url,
        }
        # Library mocks only count hits; workflow nodes need the whole exchange.
        full = not str(rule["id"]).startswith(LIBRARY_MOCK_PREFIX)
        if full:
            event["requestHeaders"] = lower_keys(flow.request.headers)
            event["requestBody"] = as_text(flow.request)
        if flow.response is not None:
            event["status"] = flow.response.status_code
            if full:
                event["responseHeaders"] = lower_keys(flow.response.headers)
                event["responseBody"] = as_text(flow.response)
            if flow.response.timestamp_end and flow.request.timestamp_start:
                event["durationMs"] = round((flow.response.timestamp_end - flow.request.timestamp_start) * 1000)
        if flow.error is not None:
            event["error"] = flow.error.msg
        try:
            with open(path, "a", encoding="utf-8") as f:
                f.write(json.dumps(event, ensure_ascii=False) + "\n")
        except OSError as e:
            logger.warning(f"Cannot write interception event: {e}")

    # ── Hooks ──────────────────────────────────────────────────────────────

    def requestheaders(self, flow: http.HTTPFlow) -> None:
        source = flow.request.headers.pop(SOURCE_HEADER, None)
        if source:
            flow.comment = describe_source(source)

    async def request(self, flow: http.HTTPFlow) -> None:
        rule = self.find_rule(flow)
        if rule is None:
            return
        flow.metadata[RULE_METADATA_KEY] = rule
        action = rule.get("action")
        logger.info(f"Rule {rule['id']} ({action}) matched {flow.request.method} {flow.request.pretty_url}")

        if action == "delay":
            await asyncio.sleep(max(0, float(rule.get("delayMs") or 0)) / 1000)
        elif action == "block":
            self.report(rule, flow)
            flow.kill()
        elif action == "mock":
            self.respond_with_mock(rule.get("mock") or {}, flow)
            self.report(rule, flow)
        elif action == "modify_request":
            self.modify_request(rule.get("request") or {}, flow)

    def response(self, flow: http.HTTPFlow) -> None:
        rule = flow.metadata.get(RULE_METADATA_KEY)
        if rule is not None and rule.get("action") not in ("mock", "block"):
            if rule.get("action") == "modify_response":
                self.modify_response(rule.get("response") or {}, flow)
            self.report(rule, flow)
        self.record(flow)

    def error(self, flow: http.HTTPFlow) -> None:
        rule = flow.metadata.get(RULE_METADATA_KEY)
        if rule is not None and rule.get("action") not in ("mock", "block"):
            self.report(rule, flow)
        self.record(flow)

    def record(self, flow: http.HTTPFlow) -> None:
        """Reports the finished exchange to every recording that wants it."""
        self.reload()
        for recorder in self.recorders:
            if rule_matches(recorder, flow):
                self.report(recorder, flow)

    # ── Actions ────────────────────────────────────────────────────────────

    @staticmethod
    def respond_with_mock(mock: dict[str, Any], flow: http.HTTPFlow) -> None:
        body = mock.get("body", "")
        headers = {str(k): str(v) for k, v in (mock.get("headers") or {}).items()}
        if not any(k.lower() == "content-type" for k in headers):
            headers["Content-Type"] = "application/json" if not isinstance(body, str) or body.lstrip()[:1] in ("{", "[") else "text/plain"
        flow.response = http.Response.make(int(mock.get("status") or 200), body_bytes(body), headers)

    @staticmethod
    def apply_headers(message: http.Message, changes: dict[str, Any]) -> None:
        for name in changes.get("removeHeaders") or []:
            message.headers.pop(str(name), None)
        for name, value in (changes.get("setHeaders") or {}).items():
            message.headers[str(name)] = str(value)

    def modify_request(self, changes: dict[str, Any], flow: http.HTTPFlow) -> None:
        if changes.get("url"):
            flow.request.url = str(changes["url"])
        for name, value in (changes.get("setQuery") or {}).items():
            flow.request.query[str(name)] = str(value)
        self.apply_headers(flow.request, changes)
        if changes.get("body") is not None:
            flow.request.content = body_bytes(changes["body"])
        if changes.get("jsonSet"):
            patched = apply_json_set(flow.request.get_content(strict=False) or b"", changes["jsonSet"])
            if patched is not None:
                flow.request.content = patched

    def modify_response(self, changes: dict[str, Any], flow: http.HTTPFlow) -> None:
        if flow.response is None:
            return
        if changes.get("status"):
            flow.response.status_code = int(changes["status"])
        self.apply_headers(flow.response, changes)
        if changes.get("body") is not None:
            flow.response.content = body_bytes(changes["body"])
        if changes.get("jsonSet"):
            patched = apply_json_set(flow.response.get_content(strict=False) or b"", changes["jsonSet"])
            if patched is not None:
                flow.response.content = patched


addons = [FlowtapRules()]
