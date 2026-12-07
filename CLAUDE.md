# RT — guidance for Claude and contributors

## PROTECTED: always-connected auto-restart — do NOT change without permission AND a real test

The most important behaviour in RT is that an **always-connected (unattended) computer
reconnects on its own** after it is switched off, rebooted, or drops its connection — with no
code and no manual step. This is the core promise of the product, and regressions are expensive:
a machine silently fails to come back and the team loses access to it.

**Rule — before changing anything in the auto-restart / unattended-connect path you MUST:**

1. **Ask the team for permission first.** Do not edit these areas on your own initiative, even for
   a change that looks small or "obviously safe". If you are Claude: stop and request permission in
   your reply instead of editing.
2. **Test the change on a real Windows machine, end to end, before it is merged:**
   install → full **shutdown** → power on → **sign in** → confirm the machine reconnects by itself
   in the console, and that `schtasks /Query /TN "RT Agent"` still lists the task. Code that merely
   compiles or type-checks is **not** enough — this path is only "done" when tested on hardware.

This applies to Claude and to every contributor.

### Files and functions covered by this rule

Connector — `agent/rt_agent/`:
- `__main__.py`: `install_autostart()`, `_win_task_exists()`, the background-install thread
  (`_bg_install`), `remove_autostart()`, `forget_device()`, `_launch_command()`, and the
  `--enroll` / `--install` / `--run` handling in `main()`. The Windows scheduled task is named
  **"RT Agent"** (a logon-triggered task).
- `agent.py`: the connect/reconnect loop, the heartbeat/ping settings, and `on_revoked` handling.

Server — `server/app/`:
- `hub.py`: the reconnect **grace window** (`_schedule_offline`, `RECONNECT_GRACE_SECONDS`),
  clearing `expires_at` once a computer connects, and the `agent_connected` / `agent_offline` events.
- `config.py`: `RECONNECT_GRACE_SECONDS`, `SESSION_CODE_TTL_HOURS`.

Console — `web/src/`:
- `components/Dialogs.tsx`: the install command the connector is launched from — the `curl`
  download and the single-process `--enroll … --install --run` line. Changing how this is
  assembled can break first-connect or reconnect.

### Why this is strict

We have already shipped two regressions on this path, both of which reached real machines:
a connector that installed but never created its auto-start task (so it never came back after a
reboot), and a one-process change that let the install step block the connection. Treat this path
as load-bearing: **ask first, test on hardware, then change.**

## General notes

- Connector changes require a rebuild (GitHub Actions "Build connector") and a **reinstall** on each
  machine before they take effect. Console/server changes go live on `deploy/update.sh`.
- Always pull the latest `main` before patching — several people push in parallel.
