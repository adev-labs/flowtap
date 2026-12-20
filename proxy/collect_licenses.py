"""Writes the license texts of every Python distribution in the bundle to one file."""

import sys
from importlib import metadata
from pathlib import Path

LICENSE_NAMES = ("LICENSE", "LICENCE", "COPYING", "NOTICE", "AUTHORS")
BUILD_ONLY = {"pyinstaller", "pyinstaller-hooks-contrib", "pytest", "pytest-asyncio", "pluggy", "iniconfig", "pygments", "macholib", "altgraph", "packaging"}


def license_texts(dist: metadata.Distribution) -> list[str]:
    texts = []
    for file in dist.files or []:
        name = Path(str(file)).name.upper()
        if name.startswith(LICENSE_NAMES):
            path = Path(str(dist.locate_file(file)))
            if path.is_file():
                texts.append(path.read_text(encoding="utf-8", errors="replace").strip())
    return texts


def main(output: Path) -> None:
    sections = [
        "Third-party software in the bundled traffic inspector\n"
        f"Python {sys.version.split()[0]}: Python Software Foundation License, https://docs.python.org/3/license.html"
    ]
    for dist in sorted(metadata.distributions(), key=lambda d: d.metadata["Name"].lower()):
        name = dist.metadata["Name"]
        if name.lower() in BUILD_ONLY:
            continue
        declared = dist.metadata.get("License-Expression") or dist.metadata.get("License") or ""
        header = f"{name} {dist.version}" + (f" ({declared.splitlines()[0]})" if declared else "")
        sections.append("\n\n".join([header, *license_texts(dist)]))
    output.write_text(("\n\n" + "=" * 78 + "\n\n").join(sections) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
