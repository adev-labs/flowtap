"""Keeps mitmweb's memory bounded by dropping the oldest unmarked flows."""

from mitmproxy import ctx
from mitmproxy import http

MAX_FLOWS = 30_000


class FlowLimiter:
    def response(self, flow: http.HTTPFlow) -> None:
        self.trim()

    def error(self, flow: http.HTTPFlow) -> None:
        self.trim()

    @staticmethod
    def trim() -> None:
        view = getattr(ctx.master, "view", None)
        if view is None or len(view) <= MAX_FLOWS:
            return
        excess = len(view) - MAX_FLOWS
        oldest = [f for f in list(view)[:excess] if not f.marked]
        if oldest:
            view.remove(oldest)


addons = [FlowLimiter()]
