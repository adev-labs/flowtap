# PyInstaller spec for the mitmweb executable shipped with Flowtap.
from PyInstaller.utils.hooks import collect_all

datas, binaries, hiddenimports = collect_all("mitmproxy")

a = Analysis(
    ["launcher.py"],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    noarchive=False,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="mitmweb",
    console=True,
    upx=False,
)
coll = COLLECT(exe, a.binaries, a.datas, upx=False, name="mitmweb")
