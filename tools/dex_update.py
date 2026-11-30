#!/data/data/com.termux/files/usr/bin/python3
"""Delta update for NB-Loader: swap only the dex entries of the local APK.

CI publishes dex.zip (2-3 MB) next to the full APK, so a Java-only change no
longer costs a 27 MB download.

usage: dex_update.py <base.apk> <out.apk>
"""
import shutil
import subprocess
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

DEX_URL = "https://github.com/Patrick-9936/nb-loader/releases/download/latest/dex.zip"


def fetch(url: str, dst: Path) -> None:
    with urllib.request.urlopen(url, timeout=120) as r, open(dst, "wb") as f:
        shutil.copyfileobj(r, f)


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__)
        return 1
    base, out = Path(sys.argv[1]), Path(sys.argv[2])
    if not base.is_file():
        print(f"base apk not found: {base}")
        return 1

    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        bundle = tmp / "dex.zip"
        print("downloading dex bundle...")
        fetch(DEX_URL, bundle)

        with zipfile.ZipFile(bundle) as z:
            names = [n for n in z.namelist() if n.endswith(".dex")]
            if not names:
                print("bundle has no dex entries")
                return 1
            z.extractall(tmp)
        print("dex entries:", ", ".join(names))

        shutil.copyfile(base, out)
        # zip -X keeps the archive free of extra attributes; other entries stay as-is.
        cmd = ["zip", "-q", "-X", str(out.resolve())] + names
        res = subprocess.run(cmd, cwd=tmp)
        if res.returncode != 0:
            print("zip failed")
            return res.returncode

    with zipfile.ZipFile(out) as z:
        bad = z.testzip()
        if bad:
            print("archive corrupted at", bad)
            return 1
    print("patched:", out, out.stat().st_size, "bytes")
    return 0


if __name__ == "__main__":
    sys.exit(main())