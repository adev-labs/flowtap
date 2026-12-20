"""Entry point of the bundled mitmweb executable."""

import sys

from mitmproxy.tools.main import mitmweb

if __name__ == "__main__":
    sys.exit(mitmweb())
