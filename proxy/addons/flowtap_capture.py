"""
Captures the traffic of other apps for Flowtap, through mitmproxy's local mode.

Flowtap writes the capture file, {"spec": "<local mode spec>", "attempt": n}, and
replaces it atomically: a spec of null captures nothing, "" captures every app, and
anything else is a list such as "/Applications/Slack.app/,curl". A new attempt number
asks for the capture to be set up again, as after the user allowed the macOS network
extension. The addon watches the file, swaps the "local" entry of the mode option, and
writes what the local redirector does to the status file:

    {"spec": ..., "attempt": n, "running": true, "starting": false, "error": null, "unavailable": null}

Other modes, such as the regular proxy Flowtap's tabs use, are left as they are.

Requests of captured apps get the app as the flow's comment, App "<name>" (pid <pid>),
so Flowtap's Traffic page and the inspector can show one app's traffic.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import stat
import sys
from typing import Any

from mitmproxy import ctx

logger = logging.getLogger(__name__)

POLL_SECONDS = 0.5
LOCAL = "local"


def local_mode(spec: str | None) -> str | None:
    """The mode entry for a spec: None for no capture, "local" for every app."""
    if spec is None:
        return None
    return LOCAL if spec == "" else f"{LOCAL}:{spec}"


def is_local(mode: str) -> bool:
    return mode == LOCAL or mode.startswith(f"{LOCAL}:")


def with_local(modes: list[str], spec: str | None) -> list[str]:
    """Modes with the local entry replaced by the one for spec."""
    kept = [m for m in modes if not is_local(m)]
    entry = local_mode(spec)
    return kept + [entry] if entry else kept


def read_request(path: str) -> tuple[str | None, int]:
    """The spec and attempt number of the capture file."""
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        spec, attempt = data.get("spec"), data.get("attempt", 0)
    except (OSError, ValueError, AttributeError):
        return None, 0
    return (spec if isinstance(spec, str) else None), (attempt if isinstance(attempt, int) else 0)


def read_spec(path: str) -> str | None:
    return read_request(path)[0]


def socket_path(pid: int | None = None) -> str:
    """
    Where the macOS redirector of this process listens. When it is closed, or starting it
    fails as while the network extension still waits for the user's approval, the socket
    file stays behind and the next start fails with "Address already in use".
    """
    return f"/tmp/mitmproxy-{pid if pid is not None else os.getpid()}"


def remove_stale_socket(path: str) -> bool:
    try:
        if stat.S_ISSOCK(os.lstat(path).st_mode):
            os.unlink(path)
            return True
    except OSError:
        pass
    return False


def unavailable_reason() -> str | None:
    try:
        import mitmproxy_rs

        return mitmproxy_rs.local.LocalRedirector.unavailable_reason()
    except Exception as e:  # pragma: no cover - depends on the platform build
        return str(e)


def app_name(process: str) -> str:
    """The app a process belongs to: the outermost .app bundle on macOS, else the executable's name."""
    parts = [p for p in re.split(r"[\\/]", process) if p]
    for part in parts:
        if part.lower().endswith(".app"):
            return part[:-4]
    name = parts[-1] if parts else process
    return name[:-4] if name.lower().endswith(".exe") else name


def describe_app(process: str | None, pid: int | None) -> str | None:
    if not process:
        return None
    return f'App "{app_name(process)}"' + (f" (pid {pid})" if pid else "")


def process_of(client: Any) -> tuple[str | None, int | None]:
    """The process behind a connection of the local mode, as the redirector reports it."""
    server = ctx.master.addons.get("proxyserver")
    handler = getattr(server, "connections", {}).get(client.id)
    transport = getattr(handler, "transports", {}).get(client) if handler is not None else None
    writer = getattr(transport, "writer", None)
    if writer is None:
        return None, None
    try:
        return writer.get_extra_info("process_name", None), writer.get_extra_info("pid", None)
    except Exception:  # pragma: no cover - a stream that is gone already
        return None, None


def redirector_class() -> Any:
    try:
        from mitmproxy.proxy.mode_servers import LocalRedirectorInstance

        return LocalRedirectorInstance
    except Exception:  # pragma: no cover - depends on the mitmproxy version
        return None


class FlowtapCapture:
    def __init__(self) -> None:
        self.task: asyncio.Task | None = None
        self.applied: tuple[str | None, int] | None = None
        self.last_status: dict[str, Any] | None = None

    def load(self, loader) -> None:
        loader.add_option("flowtap_capture", str, "", "File with the apps Flowtap captures.")
        loader.add_option("flowtap_capture_status", str, "", "File that receives the capture status.")

    def running(self) -> None:
        if ctx.options.flowtap_capture and self.task is None:
            self.task = asyncio.create_task(self.watch())

    def done(self) -> None:
        if self.task:
            self.task.cancel()

    def requestheaders(self, flow: Any) -> None:
        if flow.comment or getattr(flow.client_conn.proxy_mode, "type_name", None) != LOCAL:
            return
        comment = describe_app(*process_of(flow.client_conn))
        if comment:
            flow.comment = comment

    @property
    def servers(self) -> Any:
        return getattr(ctx.master.addons.get("proxyserver"), "servers", None)

    def updating(self) -> bool:
        servers = self.servers
        return bool(servers is not None and servers.is_updating)

    async def settle(self) -> None:
        """Waits until mitmproxy has started and stopped the servers the mode option asks for."""
        await asyncio.sleep(0.05)
        while self.updating():
            await asyncio.sleep(0.1)

    async def watch(self) -> None:
        while True:
            try:
                # A redirector that waits for the user's approval keeps the servers busy;
                # changes wait until it is done, so that they happen one after the other.
                if not self.updating():
                    await self.apply(*read_request(ctx.options.flowtap_capture))
                self.report()
            except asyncio.CancelledError:
                raise
            except Exception as e:  # keep watching whatever one round does
                logger.warning(f"Capture: {e}")
            await asyncio.sleep(POLL_SECONDS)

    async def apply(self, spec: str | None, attempt: int) -> None:
        if (spec, attempt) == self.applied:
            return
        retry = self.applied is not None and self.applied[0] == spec
        self.applied = (spec, attempt)
        modes = list(ctx.options.mode)
        wanted = with_local(modes, spec)
        if wanted == modes and not retry:
            return
        # Take the old capture down first, so a failed one is started anew.
        if any(is_local(m) for m in modes):
            ctx.options.update(mode=with_local(modes, None))
            await self.settle()
        await self.close_redirector()
        if spec is None:
            logger.info("Capture: off")
            return
        cls = redirector_class()
        if sys.platform == "darwin" and cls is not None and cls._server is None:
            # A closed or failed redirector leaves its socket file behind.
            if remove_stale_socket(socket_path()):
                logger.debug("Capture: removed the redirector's old socket")
        logger.info(f"Capture: {local_mode(spec)}")
        ctx.options.update(mode=wanted)

    async def close_redirector(self) -> None:
        """
        Shuts the redirector down once no capture uses it. mitmproxy keeps it to reuse, and only
        sends a reused one the new apps; on macOS a redirector told to capture nothing does not
        take new apps any more, so a capture after it would quietly let everything pass.
        """
        cls = redirector_class()
        if cls is None or cls._server is None or cls._instance is not None:
            return
        server, cls._server = cls._server, None
        try:
            server.close()
            await asyncio.wait_for(server.wait_closed(), timeout=5)
        except Exception as e:  # a redirector that is gone already is fine
            logger.debug(f"Capture: closing the redirector: {e}")

    def report(self) -> None:
        spec, attempt = self.applied if self.applied else (None, 0)
        status: dict[str, Any] = {
            "spec": spec,
            "attempt": attempt,
            "running": False,
            "starting": False,
            "error": None,
            "unavailable": unavailable_reason(),
        }
        if spec is not None:
            starting = self.updating()
            for server in self.servers or []:
                info = server.to_json()
                if info.get("type") != LOCAL:
                    continue
                error = info.get("last_exception")
                status["error"] = error
                status["starting"] = starting and not error
                status["running"] = bool(info.get("is_running")) and not starting and not error
        if status == self.last_status or not ctx.options.flowtap_capture_status:
            return
        self.last_status = status
        path = ctx.options.flowtap_capture_status
        temp = f"{path}.tmp"
        with open(temp, "w", encoding="utf-8") as f:
            json.dump(status, f)
        os.replace(temp, path)


addons = [FlowtapCapture()]
