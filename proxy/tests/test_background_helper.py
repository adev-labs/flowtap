import os
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "addons"))

import background_helper  # noqa: E402


def test_does_nothing_outside_macos(monkeypatch):
    monkeypatch.setattr(sys, "platform", "linux")
    assert background_helper.hide_from_dock() is False


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS only")
def test_icon_lookup_keeps_process_out_of_dock():
    script = f"""
import sys
sys.path.insert(0, {str(Path(background_helper.__file__).parent)!r})
import background_helper, mitmproxy_rs
assert background_helper.hide_from_dock()
for proc in mitmproxy_rs.process_info.active_executables():
    try:
        mitmproxy_rs.process_info.executable_icon(str(proc.executable))
        break
    except Exception:
        pass
print(__import__("os").getpid(), flush=True)
sys.stdin.read()
"""
    child = subprocess.Popen([sys.executable, "-c", script], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    try:
        pid = child.stdout.readline().strip()
        listing = subprocess.run(["lsappinfo", "list"], capture_output=True, text=True).stdout
        entry = next((line for line in listing.splitlines() if f"pid = {pid} " in line), "")
        assert 'type="Foreground"' not in entry
    finally:
        child.stdin.close()
        child.wait(timeout=10)


def test_loads_without_ctypes_util():
    # The PyInstaller build of mitmweb ships ctypes without ctypes.util, and a script
    # that fails to import stops mitmweb from starting.
    script = f"""
import sys
sys.modules["ctypes.util"] = None
sys.path.insert(0, {str(Path(background_helper.__file__).parent)!r})
import background_helper
background_helper.BackgroundHelper().load(None)
print("ok")
"""
    result = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "ok"


def test_failure_is_only_logged(monkeypatch, caplog):
    def broken() -> bool:
        raise OSError("no CoreFoundation")

    monkeypatch.setattr(background_helper, "hide_from_dock", broken)
    background_helper.BackgroundHelper().load(None)
    assert "Could not keep mitmweb out of the Dock" in caplog.text
