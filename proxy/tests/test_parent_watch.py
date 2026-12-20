import os
import sys
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "addons"))

import parent_watch  # noqa: E402


async def test_shuts_down_when_parent_changes(monkeypatch):
    watch = parent_watch.ParentWatch()
    monkeypatch.setattr(parent_watch, "CHECK_INTERVAL_SECONDS", 0)
    monkeypatch.setattr(os, "getppid", lambda: watch.parent + 1)
    master = mock.Mock()
    with mock.patch.object(parent_watch, "ctx", mock.Mock(master=master)):
        await watch.watch()
    master.shutdown.assert_called_once()


async def test_shuts_down_when_the_windows_parent_exits(monkeypatch):
    watch = parent_watch.ParentWatch()
    monkeypatch.setattr(parent_watch, "CHECK_INTERVAL_SECONDS", 0)
    watch.windows = mock.Mock(alive=mock.Mock(side_effect=[True, False]))
    master = mock.Mock()
    with mock.patch.object(parent_watch, "ctx", mock.Mock(master=master)):
        await watch.watch()
    assert watch.windows.alive.call_count == 2
    master.shutdown.assert_called_once()
