import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "addons"))

from flowtap_capture import local_mode, read_request, read_spec, remove_stale_socket, socket_path, with_local  # noqa: E402


def test_local_mode_entries():
    assert local_mode(None) is None
    assert local_mode("") == "local"
    assert local_mode("/Applications/Slack.app/,curl") == "local:/Applications/Slack.app/,curl"


def test_with_local_keeps_other_modes():
    assert with_local(["regular"], "curl") == ["regular", "local:curl"]
    assert with_local(["regular", "local:curl"], "wget") == ["regular", "local:wget"]
    assert with_local(["regular", "local"], None) == ["regular"]
    assert with_local(["regular@8080", "wireguard"], "") == ["regular@8080", "wireguard", "local"]


def test_read_spec(tmp_path):
    path = tmp_path / "capture.json"
    assert read_spec(str(path)) is None
    path.write_text(json.dumps({"spec": "curl"}))
    assert read_spec(str(path)) == "curl"
    path.write_text(json.dumps({"spec": None}))
    assert read_spec(str(path)) is None
    path.write_text("not json")
    assert read_spec(str(path)) is None


def test_read_request_has_the_attempt(tmp_path):
    path = tmp_path / "capture.json"
    path.write_text(json.dumps({"spec": "curl", "attempt": 3}))
    assert read_request(str(path)) == ("curl", 3)
    path.write_text(json.dumps({"spec": "curl"}))
    assert read_request(str(path)) == ("curl", 0)
    assert read_request(str(tmp_path / "missing.json")) == (None, 0)


def test_removes_only_a_socket(tmp_path):
    import socket

    # AF_UNIX paths are short on macOS; bind in a short temp folder.
    import tempfile

    folder = tempfile.mkdtemp(prefix="ft", dir="/tmp")
    sock_path = os.path.join(folder, "s")
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(sock_path)
    server.close()
    assert remove_stale_socket(sock_path)
    assert not os.path.exists(sock_path)

    plain = tmp_path / "file"
    plain.write_text("x")
    assert not remove_stale_socket(str(plain))
    assert plain.exists()
    assert not remove_stale_socket(str(tmp_path / "missing"))
    os.rmdir(folder)


def test_socket_path_is_per_process():
    assert socket_path(42) == "/tmp/mitmproxy-42"


def test_app_name():
    from flowtap_capture import app_name

    assert app_name("/Applications/Slack.app/Contents/Frameworks/Slack Helper.app/Contents/MacOS/Slack Helper") == "Slack"
    assert app_name("/usr/bin/curl") == "curl"
    assert app_name("C:\\Program Files\\Git\\mingw64\\bin\\curl.exe") == "curl"
    assert app_name("curl") == "curl"


def test_describe_app():
    from flowtap_capture import describe_app

    assert describe_app("/Applications/Slack.app/Contents/MacOS/Slack", 812) == 'App "Slack" (pid 812)'
    assert describe_app("/usr/bin/curl", None) == 'App "curl"'
    assert describe_app(None, 812) is None


def test_requestheaders_labels_local_mode_flows_only(monkeypatch):
    import flowtap_capture
    from mitmproxy.proxy import mode_specs
    from mitmproxy.test import tflow

    monkeypatch.setattr(flowtap_capture, "process_of", lambda client: ("/usr/bin/curl", 42))
    addon = flowtap_capture.FlowtapCapture()

    local = tflow.tflow()
    local.client_conn.proxy_mode = mode_specs.ProxyMode.parse("local:curl")
    addon.requestheaders(local)
    assert local.comment == 'App "curl" (pid 42)'

    regular = tflow.tflow()
    addon.requestheaders(regular)
    assert regular.comment == ""

    labelled = tflow.tflow()
    labelled.client_conn.proxy_mode = mode_specs.ProxyMode.parse("local")
    labelled.comment = 'Tab "x" (tab-12345678) · profile "p"'
    addon.requestheaders(labelled)
    assert labelled.comment.startswith("Tab")
