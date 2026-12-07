"""Build the downloadable connector with PyInstaller.

PyInstaller only builds for the OS it runs on, so run this on Windows for the
.exe and on a Mac for the .app (or let .github/workflows/build-agent.yml build
all three on GitHub's machines).

    python -m venv .venv
    .venv/bin/pip install -r requirements.txt -r requirements-build.txt     (Windows: .venv\\Scripts\\...)
    .venv/bin/python build.py --server https://support.example.com

Output in dist/, ready to copy into the server's downloads folder (RT_DOWNLOADS_DIR):
    Windows: rt-agent-windows.exe   single file, no console window
    macOS:   rt-agent-mac.zip       zipped "Remote Support.app" (a .app is a folder, so it is zipped)
    Linux:   rt-agent-linux         single file

The server URL is built in, so customers only type their code.
Unsigned builds work but warn: sign the .exe (SmartScreen) and sign + notarize
the .app (Gatekeeper) before giving them to customers.
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
APP_NAME = "Remote Support"


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--server", required=True, help="Public server URL built into the connector")
    p.add_argument("--name", default=APP_NAME, help="App name shown on macOS")
    p.add_argument("--test-build", action="store_true",
                   help="Single-file console build (dist/rt-agent-test) for automated tests; not for customers")
    args = p.parse_args()

    build_file = HERE / "rt_agent" / "_build.py"
    build_file.write_text(f"DEFAULT_SERVER = {args.server.rstrip('/')!r}\n")

    common = [sys.executable, "-m", "PyInstaller", "--clean", "--noconfirm",
              # pynput picks its backend at runtime; make sure every module is bundled.
              "--collect-submodules", "pynput",
              "--hidden-import", "rt_agent._build"]
    # Bundle the RT icon so the banner/chat windows show the brand mark in the taskbar/dock
    # instead of a blank default box.
    if (HERE / "assets" / "icon.png").exists():
        common += ["--add-data", f"{HERE / 'assets' / 'icon.png'}{os.pathsep}."]
    try:
        if args.test_build:
            subprocess.run(common + ["--onefile", "--name", "rt-agent-test", str(HERE / "run_agent.py")], check=True, cwd=HERE)
            out = HERE / "dist" / ("rt-agent-test.exe" if sys.platform == "win32" else "rt-agent-test")
        elif sys.platform == "win32":
            cmd = common + ["--onefile", "--windowed", "--name", "rt-agent-windows"]
            if (HERE / "assets" / "icon.ico").exists():
                cmd += ["--icon", str(HERE / "assets" / "icon.ico")]
            subprocess.run(cmd + [str(HERE / "run_agent.py")], check=True, cwd=HERE)
            out = HERE / "dist" / "rt-agent-windows.exe"
        elif sys.platform == "darwin":
            cmd = common + ["--windowed", "--name", args.name, "--osx-bundle-identifier", "com.rt.remotesupport"]
            if (HERE / "assets" / "icon.icns").exists():
                cmd += ["--icon", str(HERE / "assets" / "icon.icns")]
            subprocess.run(cmd + [str(HERE / "run_agent.py")], check=True, cwd=HERE)
            app = HERE / "dist" / f"{args.name}.app"
            out = HERE / "dist" / "rt-agent-mac.zip"
            out.unlink(missing_ok=True)
            # ditto keeps the bundle's permissions and symlinks intact (zip -r does not).
            subprocess.run(["ditto", "-c", "-k", "--sequesterRsrc", "--keepParent", str(app), str(out)], check=True)
        else:
            subprocess.run(common + ["--onefile", "--name", "rt-agent-linux", str(HERE / "run_agent.py")], check=True, cwd=HERE)
            out = HERE / "dist" / "rt-agent-linux"
    finally:
        build_file.unlink(missing_ok=True)
        shutil.rmtree(HERE / "build", ignore_errors=True)

    print(f"\nBuilt {out}  ({out.stat().st_size / 1e6:.1f} MB)")
    print("Copy it into the server's downloads folder to offer it on the /join page.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
