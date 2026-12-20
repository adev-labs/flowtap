"""Keeps mitmweb out of the macOS Dock.

The web interface draws application icons with AppKit, and the first AppKit call
registers the process as a regular app with its own Dock icon. Marking the
process as an agent (LSUIElement) before that happens keeps it a background helper.
"""

import logging
import sys

logger = logging.getLogger(__name__)

# Loaded by path: the bundled mitmweb has ctypes but not ctypes.util.
CORE_FOUNDATION = "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation"
UTF8 = 0x08000100


def hide_from_dock() -> bool:
    """Marks the process as an agent app; returns False where that does not apply."""
    if sys.platform != "darwin":
        return False
    import ctypes

    cf = ctypes.cdll.LoadLibrary(CORE_FOUNDATION)
    cf.CFBundleGetMainBundle.restype = ctypes.c_void_p
    cf.CFBundleGetInfoDictionary.restype = ctypes.c_void_p
    cf.CFBundleGetInfoDictionary.argtypes = [ctypes.c_void_p]
    cf.CFStringCreateWithCString.restype = ctypes.c_void_p
    cf.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]
    cf.CFDictionarySetValue.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]

    info = cf.CFBundleGetInfoDictionary(cf.CFBundleGetMainBundle())
    if not info:
        return False
    key = cf.CFStringCreateWithCString(None, b"LSUIElement", UTF8)
    value = cf.CFStringCreateWithCString(None, b"1", UTF8)
    cf.CFDictionarySetValue(info, key, value)
    return True


class BackgroundHelper:
    def load(self, loader) -> None:
        # A Dock icon is cosmetic; never let this stop the proxy from starting.
        try:
            hide_from_dock()
        except Exception as err:  # noqa: BLE001
            logger.warning("Could not keep mitmweb out of the Dock: %s", err)


addons = [BackgroundHelper()]
