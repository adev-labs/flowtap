import json
import sys
from pathlib import Path

import pytest
from mitmproxy.test import taddons
from mitmproxy.test import tflow
from mitmproxy.test import tutils

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "addons"))

import flowtap_rules  # noqa: E402
from flowtap_rules import FlowtapRules, json_set, parse_path, url_matches  # noqa: E402


@pytest.fixture
def files(tmp_path):
    return tmp_path / "rules.json", tmp_path / "events.jsonl"


def write_rules(path: Path, *rules: dict) -> None:
    path.write_text(json.dumps({"rules": list(rules)}))


def read_events(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text().splitlines()]


def json_flow(url="https://api.example.com/v1/users", method="GET", body=b"", response=False):
    flow = tflow.tflow(resp=response)
    flow.request.url = url
    flow.request.method = method
    flow.request.content = body
    return flow


def test_url_matching():
    assert url_matches("*", "https://a.test/x")
    assert url_matches("/v1/users", "https://api.example.com/v1/users?page=2")
    assert url_matches("https://*.example.com/v1/*", "https://api.example.com/v1/users")
    assert not url_matches("https://*.example.com/v2/*", "https://api.example.com/v1/users")


def test_json_set_paths():
    assert parse_path("$.data.items[0].name") == ["data", "items", 0, "name"]
    doc = {"items": [{"read": False}, {"read": False}], "meta": {}}
    json_set(doc, "items[*].read", True)
    json_set(doc, "meta.total", 2)
    json_set(doc, "items[5].read", True)
    assert doc == {"items": [{"read": True}, {"read": True}], "meta": {"total": 2}}


async def test_mock_responds_and_reports(files):
    rules, events = files
    write_rules(rules, {
        "id": "mock:1",
        "match": {"url": "/v1/users", "methods": ["GET"]},
        "action": "mock",
        "mock": {"status": 418, "body": {"ok": True}},
    })
    addon = FlowtapRules()
    with taddons.context(addon) as tctx:
        tctx.configure(addon, flowtap_rules=str(rules), flowtap_events=str(events))
        flow = json_flow()
        await addon.request(flow)
        assert flow.response.status_code == 418
        assert json.loads(flow.response.content) == {"ok": True}
        assert flow.response.headers["Content-Type"] == "application/json"
        [event] = read_events(events)
        assert event["ruleId"] == "mock:1"
        assert event["status"] == 418
        # Library mocks only count hits, so their events stay small.
        assert "requestBody" not in event and "responseBody" not in event


async def test_method_and_body_filters(files):
    rules, events = files
    write_rules(rules, {
        "id": "r", "match": {"url": "*", "methods": ["POST"], "bodyContains": "user_42"}, "action": "block",
    })
    addon = FlowtapRules()
    with taddons.context(addon) as tctx:
        tctx.configure(addon, flowtap_rules=str(rules), flowtap_events=str(events))
        get_flow = json_flow(method="GET", body=b'{"id":"user_42"}')
        await addon.request(get_flow)
        assert get_flow.error is None
        other = json_flow(method="POST", body=b'{"id":"user_7"}')
        await addon.request(other)
        assert other.error is None
        target = json_flow(method="POST", body=b'{"id":"user_42"}')
        await addon.request(target)
        assert target.error is not None


async def test_modify_request_and_response(files):
    rules, events = files
    write_rules(
        rules,
        {
            "id": "req", "match": {"url": "/login"}, "action": "modify_request",
            "request": {"setHeaders": {"X-Test": "1"}, "removeHeaders": ["header"],
                        "setQuery": {"debug": "true"}, "jsonSet": [{"path": "user.role", "value": "admin"}]},
        },
        {
            "id": "res", "match": {"url": "/profile"}, "action": "modify_response",
            "response": {"status": 201, "jsonSet": [{"path": "items[*].read", "value": True}]},
        },
    )
    addon = FlowtapRules()
    with taddons.context(addon) as tctx:
        tctx.configure(addon, flowtap_rules=str(rules), flowtap_events=str(events))

        login = json_flow(url="https://a.test/login", method="POST", body=b'{"user":{"name":"a"}}')
        await addon.request(login)
        assert login.request.headers["X-Test"] == "1"
        assert "header" not in login.request.headers
        assert login.request.query["debug"] == "true"
        assert json.loads(login.request.content) == {"user": {"name": "a", "role": "admin"}}

        profile = json_flow(
            url="https://a.test/profile",
            response=tutils.tresp(content=b'{"items":[{"read":false}]}'),
        )
        await addon.request(profile)
        addon.response(profile)
        assert profile.response.status_code == 201
        assert json.loads(profile.response.content) == {"items": [{"read": True}]}

        recorded = read_events(events)
        assert [e["ruleId"] for e in recorded] == ["res"]
        assert recorded[0]["status"] == 201


async def test_observe_reports_response(files):
    rules, events = files
    write_rules(rules, {"id": "watch", "match": {"url": "example.com"}, "action": "observe"})
    addon = FlowtapRules()
    with taddons.context(addon) as tctx:
        tctx.configure(addon, flowtap_rules=str(rules), flowtap_events=str(events))
        flow = json_flow(response=tutils.tresp(content=b'{"id":1}'))
        flow.response.headers["Content-Type"] = "application/json"
        flow.request.headers["X-Trace-Id"] = "abc"
        await addon.request(flow)
        assert read_events(events) == []
        addon.response(flow)
        event = read_events(events)[0]
        assert event["responseBody"] == '{"id":1}'
        assert event["method"] == "GET"
        assert event["responseHeaders"]["content-type"] == "application/json"
        assert event["requestHeaders"]["x-trace-id"] == "abc"


async def test_rules_reload_on_change(files):
    rules, events = files
    addon = FlowtapRules()
    with taddons.context(addon) as tctx:
        tctx.configure(addon, flowtap_rules=str(rules), flowtap_events=str(events))
        flow = json_flow()
        await addon.request(flow)
        assert flow.response is None or flow.response.status_code != 204

        write_rules(rules, {"id": "m", "match": {"url": "*"}, "action": "mock", "mock": {"status": 204}})
        addon.rules_mtime = -2.0
        fresh = json_flow()
        await addon.request(fresh)
        assert fresh.response.status_code == 204
        assert flowtap_rules.RULE_METADATA_KEY in fresh.metadata


async def test_record_sees_every_exchange_without_taking_part(files):
    rules, events = files
    write_rules(
        rules,
        {"id": "record:1", "match": {"url": "api.example.com"}, "action": "record"},
        {"id": "mock:1", "match": {"url": "/v1/users"}, "action": "mock", "mock": {"status": 201, "body": {"id": 7}}},
    )
    addon = FlowtapRules()
    with taddons.context(addon) as tctx:
        tctx.configure(addon, flowtap_rules=str(rules), flowtap_events=str(events))

        # The mock still answers although the recording rule comes first.
        mocked = json_flow(method="POST", body=b'{"name":"ann"}')
        await addon.request(mocked)
        assert mocked.response.status_code == 201
        addon.response(mocked)

        passed = json_flow(url="https://api.example.com/v1/orders?page=2",
                           response=tutils.tresp(content=b'{"orders":[]}'))
        await addon.request(passed)
        addon.response(passed)

        other = json_flow(url="https://cdn.example.org/app.js", response=True)
        await addon.request(other)
        addon.response(other)

        recorded = [e for e in read_events(events) if e["ruleId"] == "record:1"]
        assert [(e["method"], e["url"], e["status"]) for e in recorded] == [
            ("POST", "https://api.example.com/v1/users", 201),
            ("GET", "https://api.example.com/v1/orders?page=2", 200),
        ]
        assert recorded[0]["requestBody"] == '{"name":"ann"}'
        assert json.loads(recorded[0]["responseBody"]) == {"id": 7}
        assert recorded[1]["responseBody"] == '{"orders":[]}'


def test_source_header_becomes_the_comment(files):
    rules, events = files
    addon = FlowtapRules()
    with taddons.context(addon) as tctx:
        tctx.configure(addon, flowtap_rules=str(rules), flowtap_events=str(events))
        flow = json_flow()
        flow.request.headers["x-flowtap-source"] = "tab=3f2a9c1e-77; name=Shop%20%E2%80%94%20cart; profile=Work"
        addon.requestheaders(flow)
        assert "x-flowtap-source" not in flow.request.headers
        assert flow.comment == 'Tab "Shop — cart" (tab-3f2a9c1e) · profile "Work"'

        plain = json_flow()
        plain.request.headers["x-flowtap-source"] = "profile=Default"
        addon.requestheaders(plain)
        assert plain.comment == 'Profile "Default" · request from Flowtap'

        untouched = json_flow()
        addon.requestheaders(untouched)
        assert untouched.comment == ""
