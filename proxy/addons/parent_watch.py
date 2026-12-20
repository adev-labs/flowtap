"""Shuts mitmweb down when the app that started it is gone, even after a crash."""

import asyncio
import os
import sys

from mitmproxy import ctx

CHECK_INTERVAL_SECONDS = 1.0

# Windows: rights to read a process's exit code, and the code of one that still runs.
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
STILL_ACTIVE = 259


class WindowsParent:
    """On Windows a process keeps its parent's id after the parent exits, so the parent is
    watched through a handle, which also keeps its id from going to another process."""

    def __init__(self, pid: int) -> None:
        import ctypes

        self.kernel32 = ctypes.windll.kernel32
        self.handle = self.kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)

    def alive(self) -> bool:
        import ctypes

        if not self.handle:
            return False
        code = ctypes.c_ulong()
        return bool(self.kernel32.GetExitCodeProcess(self.handle, ctypes.byref(code))) and code.value == STILL_ACTIVE


class ParentWatch:
    def __init__(self) -> None:
        self.parent = os.getppid()
        self.windows = WindowsParent(self.parent) if sys.platform == "win32" else None
        self.task: asyncio.Task | None = None

    def parent_alive(self) -> bool:
        if self.windows:
            return self.windows.alive()
        # Elsewhere an orphan is adopted by another process, so its parent's id changes.
        return os.getppid() == self.parent

    def running(self) -> None:
        self.task = asyncio.get_running_loop().create_task(self.watch())

    async def watch(self) -> None:
        while self.parent_alive():
            await asyncio.sleep(CHECK_INTERVAL_SECONDS)
        ctx.master.shutdown()

    def done(self) -> None:
        if self.task:
            self.task.cancel()


addons = [ParentWatch()]
