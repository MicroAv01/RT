"""What the person at the remote computer sees.


This is a school project the banner is annoying, the supervisor is not interested with it. We keep ending sesion by mistake.
"""

from __future__ import annotations

import os
import queue
import sys
import threading
from typing import Callable

# Whether the person at the computer gets a way to end the session themselves (the
# "End session" button on the banner, and "/end" on the headless console UI).
#
# Off for our machines: people kept ending support sessions by accident, which dropped
# the technician and forced a new code and a fresh Allow. The banner still stays on
# screen while a technician is connected, so it is never hidden that someone is on the
# computer, and a technician can still end the session from the console at any time.
# Set this to True to give the person the End session button (and /end) back.
GUEST_CAN_END = False


class BaseUI:
    on_end: Callable[[], None] = lambda: None
    on_chat: Callable[[str], None] = lambda text: None

    def run(self, worker: Callable[[], None]) -> None:  # blocks; runs worker in a thread
        raise NotImplementedError

    def ask_code(self) -> str | None: ...
    def ask_consent(self, org: str, technician: str) -> bool: ...
    def set_status(self, text: str, active: bool) -> None: ...
    def chat_message(self, name: str, text: str) -> None: ...
    def notify(self, text: str) -> None: ...
    def get_clipboard(self) -> str: return ""
    def set_clipboard(self, text: str) -> None: ...
    def quit(self) -> None: ...

    def can_hide_screen(self) -> bool:
        return False

    def ask_privacy(self, technician: str) -> bool:
        return False

    def set_privacy(self, on: bool, monitors: list) -> str | None:
        """Shows or removes the black cover. Returns why it could not be shown, or None."""
        return "This computer cannot hide its screen." if on else None


class ConsoleUI(BaseUI):
    def __init__(self) -> None:
        self._done = threading.Event()
        self._consent_answer: queue.Queue[str] = queue.Queue()
        self._waiting_consent = False

    def run(self, worker: Callable[[], None]) -> None:
        t = threading.Thread(target=worker, daemon=True)
        t.start()
        threading.Thread(target=self._stdin_loop, daemon=True).start()
        try:
            while t.is_alive():
                t.join(0.5)
        except KeyboardInterrupt:
            self.on_end()
            t.join(3)

    def _stdin_loop(self) -> None:
        for line in sys.stdin:
            line = line.strip()
            if self._waiting_consent:
                self._consent_answer.put(line)
            elif line == "/end" and GUEST_CAN_END:
                self.on_end()
            elif line:
                self.on_chat(line)

    def ask_code(self) -> str | None:
        print("Enter the session code your technician gave you: ", end="", flush=True)
        self._waiting_consent = True
        code = self._consent_answer.get()
        self._waiting_consent = False
        return code.strip() or None

    def ask_consent(self, org: str, technician: str) -> bool:
        print(f"\n{technician} from {org} is asking to view and control this computer.")
        print("Allow? Type y to allow, n to refuse: ", end="", flush=True)
        self._waiting_consent = True
        ans = self._consent_answer.get()
        self._waiting_consent = False
        return ans.lower() in ("y", "yes")

    def set_status(self, text: str, active: bool) -> None:
        print(("[ACTIVE] " if active else "") + text, flush=True)
        if active:
            hint = " Type /end to end the session." if GUEST_CAN_END else ""
            print("Type a message and press Enter to chat." + hint, flush=True)

    def chat_message(self, name: str, text: str) -> None:
        print(f"[{name}] {text}", flush=True)

    def notify(self, text: str) -> None:
        print(text, flush=True)


class TkUI(BaseUI):
    RED = "#c0262d"
    GREY = "#3a3f4b"

    def __init__(self) -> None:
        import tkinter as tk

        self.tk = tk
        self.root = tk.Tk()
        self.root.withdraw()
        # Give every window the RT icon so the taskbar/dock shows the brand mark, not a blank
        # default box. iconphoto(True, ...) applies to the banner, chat and any later window.
        # (macOS also uses assets/icon.icns for the dock icon, set at build time.)
        try:
            base = getattr(sys, "_MEIPASS", None)
            icon = os.path.join(base, "icon.png") if base else os.path.join(
                os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "assets", "icon.png")
            # Not on macOS: there iconphoto would replace the bundle's icon.icns (drawn to
            # Apple's icon grid) in the Dock with this edge-to-edge PNG.
            if sys.platform != "darwin" and os.path.exists(icon):
                self._icon = tk.PhotoImage(file=icon)
                self.root.iconphoto(True, self._icon)
        except Exception:
            pass
        self.calls: queue.Queue = queue.Queue()
        self.banner = None
        self.chat_win = None
        self.chat_log = None
        self.covers: list = []

    # Everything that touches Tk runs on the Tk thread via this queue.
    def _call(self, fn, *args):
        done = threading.Event()
        box: dict = {}

        def wrapped():
            try:
                box["v"] = fn(*args)
            finally:
                done.set()

        self.calls.put(wrapped)
        done.wait()
        return box.get("v")

    def _pump(self) -> None:
        while True:
            try:
                fn = self.calls.get_nowait()
            except queue.Empty:
                break
            fn()
        self.root.after(50, self._pump)

    def run(self, worker: Callable[[], None]) -> None:
        def wrapped_worker():
            try:
                worker()
            finally:
                self.calls.put(self.root.quit)

        threading.Thread(target=wrapped_worker, daemon=True).start()
        self.root.after(50, self._pump)
        self.root.mainloop()

    def ask_code(self) -> str | None:
        from tkinter import simpledialog

        return self._call(lambda: simpledialog.askstring(
            "Remote support", "Enter the session code your technician gave you:", parent=self.root))

    def ask_consent(self, org: str, technician: str) -> bool:
        from tkinter import messagebox

        def ask():
            self.root.attributes("-topmost", True)
            return messagebox.askyesno(
                "Allow remote support?",
                f"{technician} from {org} is asking to view and control this computer.\n\n"
                "They will see your screen and can use your mouse and keyboard. "
                + ("You can end the session at any time from the red banner."
                   if GUEST_CAN_END else
                   "A banner stays on screen while they are connected.")
                + "\n\nAllow?",
                parent=self.root, icon="warning")

        return bool(self._call(ask))

    def _ensure_banner(self):
        # tk = self.tk
        if self.banner is not None:
            return
        b = tk.Toplevel(self.root)
        b.title("Remote support")
        b.attributes("-topmost", True)
        b.resizable(False, False)
        # When the person has no End session button, the banner's window-close (X) must not
        # end the session either, and the banner stays put instead.
        b.protocol("WM_DELETE_WINDOW", self._confirm_end if GUEST_CAN_END else (lambda: None))
        frame = tk.Frame(b, bg=self.GREY, padx=12, pady=8)
        frame.pack(fill="both")
        self.status_label = tk.Label(frame, text="", fg="white", bg=self.GREY, font=("Segoe UI", 10, "bold"))
        self.status_label.pack(side="left")
        if GUEST_CAN_END:
            tk.Button(frame, text="End session", command=self._confirm_end, bg="white").pack(side="right", padx=(6, 0))
        tk.Button(frame, text="Chat", command=self._open_chat, bg="white").pack(side="right")
        b.update_idletasks()
        sw = b.winfo_screenwidth()
        b.geometry(f"+{(sw - b.winfo_width()) // 2}+8")
        self.banner = b
        self.banner_frame = frame

    def set_status(self, text: str, active: bool) -> None:
        def do():
            pass
            # self._ensure_banner()
            # color = self.RED if active else self.GREY
            # self.banner_frame.configure(bg=color)
            # self.status_label.configure(text=("● " if active else "") + text, bg=color)
            # self.banner.deiconify()
            # self.banner.lift()
        self._call(do)

    # ---- black cover (Windows only) --------------------------------------------------
    COVER_TEXT = ("Remote support in progress\n\n"
                  "Your IT team has hidden this screen while they work on the computer.\n"
                  + ("Use End session in the banner at the top to stop them at any time."
                     if GUEST_CAN_END else
                     "The banner at the top stays visible while they are connected."))

    def can_hide_screen(self) -> bool:
        return sys.platform == "win32"

    def ask_privacy(self, technician: str) -> bool:
        from tkinter import messagebox

        def ask():
            self.root.attributes("-topmost", True)
            return messagebox.askyesno(
                "Hide your screen?",
                f"{technician} wants to hide your screen while they work on this computer.\n\n"
                "Your screen turns black with a notice. They can still see and use the computer. "
                + ("The red banner stays on top, and End session stops them at any time."
                   if GUEST_CAN_END else
                   "The red banner stays on top while they are connected.")
                + "\n\nAllow?",
                parent=self.root, icon="warning")

        return bool(self._call(ask))

    def set_privacy(self, on: bool, monitors: list) -> str | None:
        if not on:
            self._call(self._remove_covers)
            return None
        if sys.platform != "win32":
            return "Hiding the screen works on Windows computers only."
        if not monitors:
            return "No screen was found to hide."
        return self._call(self._show_covers, monitors)

    def _remove_covers(self) -> None:
        for w in self.covers:
            try:
                w.destroy()
            except Exception:
                pass
        self.covers = []

    def _show_covers(self, monitors: list) -> str | None:
        import ctypes

        tk = self.tk
        user32 = ctypes.windll.user32
        GWL_EXSTYLE = -20
        # Layered + transparent: clicks and the technician's mouse go through to the windows
        # below. No-activate + tool window: never takes the keyboard, not on the taskbar.
        EX = 0x00080000 | 0x00000020 | 0x08000000 | 0x00000080
        WDA_EXCLUDEFROMCAPTURE = 0x11  # shown on the monitor, left out of screen capture
        self._remove_covers()
        for m in monitors:
            w = tk.Toplevel(self.root, bg="black")
            w.overrideredirect(True)
            w.geometry(f"{m.width}x{m.height}+{m.left}+{m.top}")
            w.attributes("-topmost", True)
            tk.Label(w, text=self.COVER_TEXT, fg="#d0d4dc", bg="black", justify="center",
                     font=("Segoe UI", 16)).place(relx=0.5, rely=0.5, anchor="center")
            w.update_idletasks()
            self.covers.append(w)
            hwnd = user32.GetParent(w.winfo_id()) or w.winfo_id()
            user32.SetWindowLongW(hwnd, GWL_EXSTYLE, user32.GetWindowLongW(hwnd, GWL_EXSTYLE) | EX)
            user32.SetLayeredWindowAttributes(hwnd, 0, 255, 2)  # LWA_ALPHA, fully opaque
            # Without capture exclusion the technician would see the cover too: refuse.
            if not user32.SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE):
                self._remove_covers()
                return "This version of Windows cannot hide the screen (needs Windows 10 version 2004 or later)."
        self._keep_banner_on_top()
        return None

    def _keep_banner_on_top(self) -> None:
        """The banner and chat stay above the cover for as long as it is shown."""
        if not self.covers:
            return
        for w in (self.banner, self.chat_win):
            if w is not None and w.winfo_exists():
                w.lift()
                w.attributes("-topmost", True)
        self.root.after(1500, self._keep_banner_on_top)

    def _confirm_end(self):
        from tkinter import messagebox

        if messagebox.askyesno("End session", "End the remote support session now?", parent=self.banner):
            self.on_end()

    def _open_chat(self):
        tk = self.tk
        if self.chat_win is not None and self.chat_win.winfo_exists():
            self.chat_win.deiconify()
            self.chat_win.lift()
            return
        w = tk.Toplevel(self.root)
        w.title("Chat with your technician")
        w.attributes("-topmost", True)
        w.geometry("360x320")
        log = tk.Text(w, state="disabled", wrap="word", height=12)
        log.pack(fill="both", expand=True, padx=6, pady=6)
        entry = tk.Entry(w)
        entry.pack(fill="x", padx=6, pady=(0, 6))

        def send(_e=None):
            text = entry.get().strip()
            if text:
                entry.delete(0, "end")
                self._append("You", text)
                self.on_chat(text)

        entry.bind("<Return>", send)
        entry.focus_set()
        self.chat_win, self.chat_log = w, log

    def _append(self, name: str, text: str):
        if self.chat_log is None or not self.chat_log.winfo_exists():
            return
        self.chat_log.configure(state="normal")
        self.chat_log.insert("end", f"{name}: {text}\n")
        self.chat_log.see("end")
        self.chat_log.configure(state="disabled")

    def chat_message(self, name: str, text: str) -> None:
        def do():
            self._open_chat()
            self._append(name, text)
        self._call(do)

    def notify(self, text: str) -> None:
        from tkinter import messagebox

        self._call(lambda: messagebox.showinfo("Remote support", text, parent=self.root))

    def get_clipboard(self) -> str:
        def do():
            try:
                return self.root.clipboard_get()
            except Exception:
                return ""
        return self._call(do) or ""

    def set_clipboard(self, text: str) -> None:
        def do():
            self.root.clipboard_clear()
            self.root.clipboard_append(text)
        self._call(do)


def make_ui(force_console: bool = False) -> BaseUI:
    if not force_console:
        try:
            return TkUI()
        except Exception:
            pass
    return ConsoleUI()
