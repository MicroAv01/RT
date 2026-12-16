"""RT agent command line.

Attended (one-off support):
    rt-agent --server https://support.example.com --code ABC123
    (a build downloaded from the server knows its address, so just run it and type the code)

Unattended (the computer's owner sets this up once):
    rt-agent --server https://support.example.com --enroll <install token> --install
    rt-agent --run          # what the autostart entry runs at each login
    rt-agent --uninstall
"""

from __future__ import annotations

import argparse
import contextlib
import json
import logging
import os
import re
import shlex
import subprocess
import sys
import threading
from pathlib import Path
from urllib import request as urlrequest
from urllib.error import HTTPError

from . import tools
from . import platform_setup
from .agent import VERSION, Agent
from .ui import ConsoleUI, make_ui

try:
    from ._build import DEFAULT_SERVER  # written by build.py
except ImportError:
    DEFAULT_SERVER = None

_TAG = re.compile(rb"<RT-SERVER>(https?://[^<>\s]{1,300})</RT-SERVER>\s*$")


def embedded_server() -> str | None:
    """Address the server wrote onto the end of this program when it was downloaded,
    so the download works with whatever site it came from (tunnel, VPS) without a rebuild."""
    if not getattr(sys, "frozen", False):
        return None
    try:
        with open(sys.executable, "rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - 1024))
            m = _TAG.search(f.read())
    except OSError:
        return None
    return m.group(1).decode() if m else None


def config_path() -> Path:
    if sys.platform == "win32":
        base = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local"))
    elif sys.platform == "darwin":
        base = Path.home() / "Library" / "Application Support"
    else:
        base = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
    return base / "RTAgent" / "config.json"


def load_config() -> dict:
    try:
        return json.loads(config_path().read_text())
    except (OSError, ValueError):
        return {}


def save_config(cfg: dict) -> None:
    p = config_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(cfg, indent=2))
    if sys.platform != "win32":
        p.chmod(0o600)


def forget_device() -> None:
    cfg = load_config()
    cfg.pop("device_token", None)
    save_config(cfg)
    remove_autostart()


def _launch_command() -> list[str]:
    if getattr(sys, "frozen", False):  # PyInstaller build
        return [sys.executable, "--run"]
    return [sys.executable, "-m", "rt_agent", "--run"]


def _win_task_exists(name: str = "RT Agent") -> bool:
    """True if the named scheduled task is actually registered on this machine."""
    r = subprocess.run(["schtasks", "/Query", "/TN", name], capture_output=True, text=True)
    return r.returncode == 0


def machine_config_path() -> Path:
    """Machine-wide config a SYSTEM process can read. The per-user config (LOCALAPPDATA) is
    not visible to SYSTEM, so the presence task reads its device token from here instead."""
    if sys.platform == "win32":
        base = Path(os.environ.get("PROGRAMDATA", r"C:\ProgramData"))
    elif sys.platform == "darwin":
        base = Path("/Library/Application Support")
    else:
        base = Path("/etc")
    return base / "RTAgent" / "config.json"


def load_machine_config() -> dict:
    try:
        return json.loads(machine_config_path().read_text())
    except (OSError, ValueError):
        return {}


def _launch_command_presence() -> list[str]:
    if getattr(sys, "frozen", False):  # PyInstaller build
        return [sys.executable, "--presence"]
    return [sys.executable, "-m", "rt_agent", "--presence"]


def install_autostart() -> tuple[bool, str]:
    """Register the auto-start entry so an always-connected computer reconnects on its own
    after a reboot. Returns (ok, message): ok is False when the entry could not be created,
    so the installer can say so loudly instead of leaving a computer that looks installed but
    silently never comes back."""
    cmd = _launch_command()
    if sys.platform == "win32":
        import tempfile
        exe = cmd[0]
        arg = subprocess.list2cmdline(cmd[1:]) or "--run"
        # Register-ScheduledTask succeeds on locked-down machines where 'schtasks /Create /XML'
        # is quietly refused. The task is an ordinary, visible logon task: it shows in Task
        # Scheduler, runs with the user's normal rights (no SYSTEM service, no elevation to run),
        # restarts itself if it stops, and is removed by 'rt-agent --uninstall'.
        ps = (
            "$ErrorActionPreference='Stop'\n"
            "$exe=@'\n" + exe + "\n'@\n"
            "$a=New-ScheduledTaskAction -Execute $exe -Argument '" + arg + "'\n"
            "$t=New-ScheduledTaskTrigger -AtLogOn\n"
            "$s=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries "
            "-StartWhenAvailable -RestartCount 99 -RestartInterval (New-TimeSpan -Minutes 1) "
            "-ExecutionTimeLimit ([TimeSpan]::Zero)\n"
            "Register-ScheduledTask -TaskName 'RT Agent' -Action $a -Trigger $t -Settings $s -Force | Out-Null\n"
            "if(-not (Get-ScheduledTask -TaskName 'RT Agent' -ErrorAction SilentlyContinue)){exit 1}\n"
        )
        fd, ps_path = tempfile.mkstemp(suffix=".ps1")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(ps)
            run_file = ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                        "-File", ps_path]
            # 1) try as the current user; registering your own logon task usually needs no admin
            first = subprocess.run(run_file, capture_output=True, text=True)
            if _win_task_exists():
                return True, ("Auto-start installed: the 'RT Agent' task starts the connector at "
                              "sign-in and restarts it if it stops. It is listed in Task Scheduler "
                              "and removed with 'rt-agent --uninstall'.")
            # 2) retry with a single administrator prompt (needed on locked-down machines)
            elevate = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
                       "Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden "
                       "-ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass',"
                       "'-File','" + ps_path + "'"]
            subprocess.run(elevate, capture_output=True, text=True)
            if _win_task_exists():
                return True, ("Auto-start installed (with administrator approval): the 'RT Agent' "
                              "task starts the connector at sign-in and restarts it if it stops.")
            tail = (first.stderr or first.stdout or "").strip().splitlines()
            detail = tail[-1].strip() if tail else ""
            return False, ("AUTO-START NOT INSTALLED" + (f" ({detail})" if detail else "")
                           + ". This computer is connected now, but it will NOT reconnect by itself "
                             "after a reboot. Re-run the install in an Administrator PowerShell, or add "
                             "the 'RT Agent' task in Task Scheduler by hand.")
        finally:
            with contextlib.suppress(OSError):
                os.unlink(ps_path)
    if sys.platform == "darwin":
        plist = Path.home() / "Library" / "LaunchAgents" / "com.rt.agent.plist"
        plist.parent.mkdir(parents=True, exist_ok=True)
        args = "".join(f"<string>{a}</string>" for a in cmd)
        plist.write_text(
            '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>'
            f"<key>Label</key><string>com.rt.agent</string><key>ProgramArguments</key><array>{args}</array>"
            "<key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>\n")
        return True, f"Launch agent written to {plist}. Also grant Screen Recording and Accessibility in System Settings."
    desktop = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "autostart" / "rt-agent.desktop"
    desktop.parent.mkdir(parents=True, exist_ok=True)
    desktop.write_text("[Desktop Entry]\nType=Application\nName=RT Agent\n"
                       f"Exec={subprocess.list2cmdline(cmd)}\nX-GNOME-Autostart-enabled=true\n")
    return True, f"Autostart entry written to {desktop}."


def remove_autostart() -> None:
    if sys.platform == "win32":
        subprocess.run(["schtasks", "/Delete", "/F", "/TN", "RT Agent"], capture_output=True)
    elif sys.platform == "darwin":
        (Path.home() / "Library" / "LaunchAgents" / "com.rt.agent.plist").unlink(missing_ok=True)
    else:
        (Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "autostart" / "rt-agent.desktop").unlink(missing_ok=True)


def install_presence_autostart() -> tuple[bool, str]:
    """Register a SYSTEM start-up task ('RT Presence') that holds a presence-only connection
    before anyone logs in, so a locked or signed-out machine still shows online. This is
    entirely separate from the per-user 'RT Agent' task that does the screen sharing:
    installing or removing presence never touches 'RT Agent' or how it connects/reconnects."""
    cfg = load_config()
    token = cfg.get("device_token")
    server = cfg.get("server") or embedded_server() or DEFAULT_SERVER
    if not token:
        return False, ("This computer is not enrolled yet. Run the normal install/enroll first, "
                       "then re-run with --install-presence.")
    cmd = _launch_command_presence()

    if sys.platform == "win32":
        # Stash the token+server where a SYSTEM process can read them (its LOCALAPPDATA is not the
        # user's). Writing under ProgramData is allowed for a normal user; the task needs admin.
        try:
            mp = machine_config_path()
            mp.parent.mkdir(parents=True, exist_ok=True)
            mp.write_text(json.dumps({"device_token": token, "server": server}, indent=2))
        except OSError as e:
            return False, (f"Could not write {machine_config_path()} ({e}). Re-run this in an "
                           "Administrator PowerShell.")
        exe = cmd[0]
        arg = subprocess.list2cmdline(cmd[1:]) or "--presence"
        ps = (
            "$ErrorActionPreference='Stop'\n"
            "$exe=@'\n" + exe + "\n'@\n"
            "$a=New-ScheduledTaskAction -Execute $exe -Argument '" + arg + "'\n"
            "$t=New-ScheduledTaskTrigger -AtStartup\n"
            "$p=New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest\n"
            "$s=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries "
            "-StartWhenAvailable -RestartCount 99 -RestartInterval (New-TimeSpan -Minutes 1) "
            "-ExecutionTimeLimit ([TimeSpan]::Zero)\n"
            "Register-ScheduledTask -TaskName 'RT Presence' -Action $a -Trigger $t -Principal $p -Settings $s -Force | Out-Null\n"
            "Start-ScheduledTask -TaskName 'RT Presence'\n"
            "if(-not (Get-ScheduledTask -TaskName 'RT Presence' -ErrorAction SilentlyContinue)){exit 1}\n"
        )
        import tempfile
        fd, ps_path = tempfile.mkstemp(suffix=".ps1")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(ps)
            run_file = ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                        "-File", ps_path]
            # 1) try as-is (works when already in an elevated shell)
            first = subprocess.run(run_file, capture_output=True, text=True)
            if _win_task_exists("RT Presence"):
                return True, ("Presence installed: the 'RT Presence' task runs as SYSTEM at start-up, so "
                              "this computer shows online even at the lock or sign-in screen. It is listed "
                              "in Task Scheduler and removed with --uninstall-presence.")
            # 2) retry with one administrator prompt (registering a SYSTEM task needs admin)
            elevate = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
                       "Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden "
                       "-ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass',"
                       "'-File','" + ps_path + "'"]
            subprocess.run(elevate, capture_output=True, text=True)
            if _win_task_exists("RT Presence"):
                return True, ("Presence installed (with administrator approval): the 'RT Presence' task "
                              "runs as SYSTEM at start-up, so this computer shows online even at the lock "
                              "or sign-in screen.")
            tail = (first.stderr or first.stdout or "").strip().splitlines()
            detail = tail[-1].strip() if tail else ""
            return False, ("PRESENCE NOT INSTALLED" + (f" ({detail})" if detail else "")
                           + ". Re-run with --install-presence in an Administrator PowerShell.")
        finally:
            with contextlib.suppress(OSError):
                os.unlink(ps_path)

    if sys.platform == "darwin":
        return _install_presence_mac(cmd, token, server)

    # Linux / other: no system-wide presence daemon is set up here. Write the machine config so a
    # manually-run `--presence` (e.g. from your own systemd unit) can find its token.
    try:
        mp = machine_config_path()
        mp.parent.mkdir(parents=True, exist_ok=True)
        mp.write_text(json.dumps({"device_token": token, "server": server}, indent=2))
        return True, (f"Presence config written to {mp}. System-level presence is set up on Windows and "
                      "macOS; on this OS, run `--presence` from your own service manager.")
    except OSError as e:
        return False, f"Could not write {machine_config_path()} ({e}). Run with sudo."


def _presence_mac_shell(script: str) -> subprocess.CompletedProcess:
    """Run a shell script as root via one macOS admin prompt (the osascript equivalent of UAC)."""
    osa_sh = script.replace("\\", "\\\\").replace('"', '\\"')
    return subprocess.run(["osascript", "-e",
                           f'do shell script "{osa_sh}" with administrator privileges'],
                          capture_output=True, text=True)


_MAC_PRESENCE_DAEMON = "/Library/LaunchDaemons/com.rt.presence.plist"
_MAC_PRESENCE_CONFIG = "/Library/Application Support/RTAgent/config.json"


def _install_presence_mac(cmd: list[str], token: str, server: str) -> tuple[bool, str]:
    """Install a LaunchDaemon that holds the presence connection as root at boot, so a locked or
    logged-out Mac still shows online. This is the macOS counterpart of the Windows SYSTEM task,
    and is separate from the per-user LaunchAgent that does the screen sharing. Needs admin,
    asked for once via the standard macOS password prompt."""
    import shutil
    import tempfile
    args_xml = "".join(f"<string>{a}</string>" for a in cmd)
    plist = ('<?xml version="1.0" encoding="UTF-8"?>\n'
             '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" '
             '"http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
             '<plist version="1.0"><dict>'
             '<key>Label</key><string>com.rt.presence</string>'
             f'<key>ProgramArguments</key><array>{args_xml}</array>'
             '<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>'
             '<key>ProcessType</key><string>Background</string>'
             '</dict></plist>\n')
    tmpd = tempfile.mkdtemp(prefix="rt-presence-")
    plist_tmp = os.path.join(tmpd, "com.rt.presence.plist")
    cfg_tmp = os.path.join(tmpd, "config.json")
    Path(plist_tmp).write_text(plist)
    Path(cfg_tmp).write_text(json.dumps({"device_token": token, "server": server}, indent=2))
    cfg_dir = os.path.dirname(_MAC_PRESENCE_CONFIG)
    sh = (
        f"mkdir -p {shlex.quote(cfg_dir)}; "
        f"cp {shlex.quote(cfg_tmp)} {shlex.quote(_MAC_PRESENCE_CONFIG)}; "
        f"chmod 644 {shlex.quote(_MAC_PRESENCE_CONFIG)}; "
        f"cp {shlex.quote(plist_tmp)} {shlex.quote(_MAC_PRESENCE_DAEMON)}; "
        f"chown root:wheel {shlex.quote(_MAC_PRESENCE_DAEMON)}; chmod 644 {shlex.quote(_MAC_PRESENCE_DAEMON)}; "
        f"launchctl bootout system {shlex.quote(_MAC_PRESENCE_DAEMON)} 2>/dev/null; "
        f"launchctl bootstrap system {shlex.quote(_MAC_PRESENCE_DAEMON)} 2>/dev/null "
        f"|| launchctl load -w {shlex.quote(_MAC_PRESENCE_DAEMON)}"
    )
    try:
        r = _presence_mac_shell(sh)
    finally:
        shutil.rmtree(tmpd, ignore_errors=True)
    if r.returncode == 0 and os.path.exists(_MAC_PRESENCE_DAEMON):
        return True, ("Presence installed: the 'com.rt.presence' LaunchDaemon runs as root at boot, so "
                      "this Mac shows online even at the login or lock screen. Removed with --uninstall-presence.")
    if "User canceled" in (r.stderr or ""):
        return False, "PRESENCE NOT INSTALLED (the administrator prompt was cancelled). Re-run --install-presence."
    detail = (r.stderr or r.stdout or "").strip().splitlines()
    msg = detail[-1].strip() if detail else ""
    return False, ("PRESENCE NOT INSTALLED" + (f" ({msg})" if msg else "")
                   + ". Re-run --install-presence and approve the administrator prompt.")


def remove_presence_autostart() -> None:
    if sys.platform == "win32":
        subprocess.run(["schtasks", "/Delete", "/F", "/TN", "RT Presence"], capture_output=True)
        with contextlib.suppress(OSError):
            machine_config_path().unlink()
        return
    if sys.platform == "darwin":
        sh = (f"launchctl bootout system {shlex.quote(_MAC_PRESENCE_DAEMON)} 2>/dev/null; "
              f"launchctl unload -w {shlex.quote(_MAC_PRESENCE_DAEMON)} 2>/dev/null; "
              f"rm -f {shlex.quote(_MAC_PRESENCE_DAEMON)} {shlex.quote(_MAC_PRESENCE_CONFIG)}")
        _presence_mac_shell(sh)
        return
    with contextlib.suppress(OSError):
        machine_config_path().unlink()


def enroll(server: str, token: str) -> dict:
    body = json.dumps({"token": token, "info": tools.system_info(VERSION), "version": VERSION}).encode()
    req = urlrequest.Request(server.rstrip("/") + "/api/connector/enroll", data=body,
                             headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urlrequest.urlopen(req, timeout=20) as r:
            return json.loads(r.read())
    except HTTPError as e:
        detail = json.loads(e.read() or b"{}").get("detail", str(e))
        raise SystemExit(f"Enrollment failed: {detail}")


def main(argv: list[str] | None = None) -> int:
    # Must run before any window, screen capture or mouse input exists.
    platform_setup.enable_dpi_awareness()
    platform_setup.attach_parent_console()

    p = argparse.ArgumentParser(prog="rt-agent", description="RT remote support agent")
    p.add_argument("--server", default=None, help="Server URL, e.g. https://support.example.com")
    p.add_argument("--code", help="Session code from your technician (attended support)")
    p.add_argument("--enroll", metavar="TOKEN", help="Register this computer for unattended access")
    p.add_argument("--install", action="store_true", help="With --enroll: start the agent at every login")
    p.add_argument("--run", action="store_true", help="Run as the unattended agent (used by autostart)")
    p.add_argument("--presence", action="store_true",
                   help="Hold a presence-only connection (used by the SYSTEM 'RT Presence' task)")
    p.add_argument("--install-presence", action="store_true",
                   help="Register the SYSTEM start-up task so this computer shows online even when locked")
    p.add_argument("--uninstall-presence", action="store_true", help="Remove the 'RT Presence' task")
    p.add_argument("--uninstall", action="store_true", help="Remove unattended access from this computer")
    p.add_argument("--console", action="store_true", help="Use the text interface instead of windows")
    p.add_argument("--demo", action="store_true", help="Share a synthetic test screen (for development)")
    p.add_argument("-v", "--verbose", action="store_true")
    args = p.parse_args(argv)

    platform_setup.setup_logging(config_path().parent, args.verbose)
    cfg = load_config()
    server = args.server or embedded_server() or cfg.get("server") or DEFAULT_SERVER

    if args.uninstall_presence:
        remove_presence_autostart()
        print("Presence task removed from this computer.")
        return 0

    if args.install_presence:
        ok, msg = install_presence_autostart()
        print(msg if ok else "\n" + "=" * 64 + "\n!!  " + msg + "\n" + "=" * 64 + "\n")
        return 0 if ok else 1

    if args.presence:
        # Runtime of the SYSTEM presence task: no UI, no capture, no input. Reads its token from
        # the machine-wide config (SYSTEM cannot see the user's LOCALAPPDATA), falling back to the
        # per-user config for a developer running it by hand.
        mcfg = load_machine_config()
        token = mcfg.get("device_token") or cfg.get("device_token")
        psrv = args.server or embedded_server() or mcfg.get("server") or cfg.get("server") or DEFAULT_SERVER
        if not token or not psrv:
            logging.error("presence: not set up (missing device token or server). Run --install-presence first.")
            return 1
        from .presence import run_presence
        return run_presence(psrv, token)

    if args.uninstall:
        forget_device()
        print("Unattended access removed from this computer.")
        return 0

    if args.enroll:
        if not server:
            p.error("--server is required")
        res = enroll(server, args.enroll)
        cfg.update(server=server, device_token=res["device_token"])
        save_config(cfg)
        print(f"This computer is registered (device {res['device_id']}).")
        def _report(ok: bool, msg: str) -> None:
            print(msg if ok else "\n" + "=" * 64 + "\n!!  " + msg + "\n" + "=" * 64 + "\n")

        if args.install and args.run:
            # Set up auto-start in the background so it never blocks the connection. On a
            # locked-down machine the task needs admin and install_autostart() waits on a UAC
            # prompt; doing that before connecting left the agent stuck and the computer never
            # appeared for the team. Connect first; register the tasks alongside it.
            def _bg_install() -> None:
                _report(*install_autostart())
                # Also register the SYSTEM presence task, so a reinstall from the console turns on
                # lock-screen presence with no extra command. It needs admin (one UAC prompt); if
                # declined or it fails, the normal agent above is unaffected.
                _report(*install_presence_autostart())
            threading.Thread(target=_bg_install, name="rt-autostart", daemon=True).start()
        elif args.install:
            _report(*install_autostart())
            _report(*install_presence_autostart())
        print("A red banner will appear on screen whenever a technician connects.")
        if not args.run:
            return 0

    if not server:
        p.error("--server is required")

    ui = make_ui(force_console=args.console)
    if isinstance(ui, ConsoleUI) and not platform_setup.has_console():
        # Windowed build without a working Tk: there is no way to ask for consent.
        logging.error("No window system or console available; cannot ask for consent.")
        return 1
    unattended = (args.run or not args.code) and bool(cfg.get("device_token")) and not args.code

    def worker() -> None:
        code = args.code
        if not unattended and not code:
            code = ui.ask_code()
            if not code:
                return
        missing = [] if args.demo else platform_setup.mac_missing_permissions(prompt=True)
        if missing:
            ui.notify(
                "To let your technician help you, allow this app in System Settings → Privacy & Security → "
                + " and ".join(missing) + ".\n\nmacOS asks you to reopen the app after allowing Screen Recording.")
            platform_setup.open_mac_privacy_settings(missing[0])
        agent = Agent(server, ui, code=code, device_token=cfg.get("device_token") if unattended else None,
                      demo=args.demo, on_revoked=forget_device, missing_permissions=missing)
        agent.run()

    ui.run(worker)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
