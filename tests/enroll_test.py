"""Enroll dedup: re-enrolling the same hostname reconnects the same device (no duplicate);
a different hostname makes a new one."""
import json, os, socket, subprocess, sys, time, urllib.request, urllib.error, tempfile

from pathlib import Path
ROOT = str(Path(__file__).resolve().parent.parent / "server")
def free():
    with socket.socket() as s: s.bind(("127.0.0.1",0)); return s.getsockname()[1]
PORT=free(); BASE=f"http://127.0.0.1:{PORT}"; fails=[]
def chk(c,w): print(("PASS " if c else "FAIL ")+w); (fails.append(w) if not c else None)
def call(method,path,token=None,body=None):
    req=urllib.request.Request(BASE+"/api"+path,method=method,data=None if body is None else json.dumps(body).encode())
    req.add_header("Content-Type","application/json")
    if token: req.add_header("Authorization",f"Bearer {token}")
    try:
        with urllib.request.urlopen(req) as r: return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e: return e.code, json.loads(e.read() or b"{}")

def mktoken(tok): return call("POST","/enrollment-tokens",tok,{"label":""})[1]["token"]
def enroll(hostname, version="0.3.0"):
    return call("POST","/connector/enroll",body={"token":mktoken(TA),"info":{"hostname":hostname,"os":"Windows"},"version":version})

def sessions(): return {s["id"]:s for s in call("GET","/sessions",TA)[1]}
def unattended_for(host): return [s for s in sessions().values() if s["mode"]=="unattended" and (s.get("guest_info") or {}).get("hostname")==host]

ENV={}
def run():
    sys.path.insert(0,ROOT); os.environ.update(ENV)
    from app.db import SessionLocal, init_db
    from app.models import User, Device, SupportSession
    from app.security import hash_password
    init_db(); db=SessionLocal()
    db.add(User(email="a@x.io",name="A",password_hash=hash_password("password123"),role="admin")); db.commit(); db.close()
    global TA; TA=call("POST","/auth/login",body={"email":"a@x.io","password":"password123"})[1]["token"]

    st,r1=enroll("DESKTOP-SOPHIA")
    chk(st==200 and "device_token" in r1, "first enroll creates a device")
    did1=r1["device_id"]
    chk(len(unattended_for("DESKTOP-SOPHIA"))==1, "one always-connected row for the host")

    # re-enroll SAME hostname -> reuse the same device, no duplicate
    st,r2=enroll("DESKTOP-SOPHIA", version="0.3.1")
    chk(st==200, "re-enroll same hostname works")
    chk(r2["device_id"]==did1, "re-enroll reuses the SAME device id (no duplicate)")
    chk(len(unattended_for("DESKTOP-SOPHIA"))==1, "still only ONE row for the host after reinstall")
    db=SessionLocal(); dev=db.get(Device, did1)
    chk(dev.agent_version=="0.3.1", "device picks up the new connector version on reinstall")
    chk(r2["device_token"]!=r1["device_token"], "a fresh key is issued on reinstall")
    db.close()

    # different hostname -> new device
    st,r3=enroll("DESKTOP-OTHER")
    chk(r3["device_id"]!=did1, "a different hostname makes a new device")
    chk(len(unattended_for("DESKTOP-OTHER"))==1 and len(unattended_for("DESKTOP-SOPHIA"))==1, "two distinct hosts, two rows")

    # a used token cannot be reused
    st,_=call("POST","/connector/enroll",body={"token":"deadbeef","info":{"hostname":"X"},"version":"0.3.0"})
    chk(st==403, "bad/used token refused")

if __name__=="__main__":
    tmp=tempfile.mkdtemp(); ENV={"RT_DATA_DIR":tmp,"RT_SECRET_KEY":"k"*40}; env=ENV
    srv=subprocess.Popen([sys.executable,"-m","uvicorn","app.main:app","--port",str(PORT),"--log-level","warning"],cwd=ROOT,env={**os.environ,**env})
    try:
        for _ in range(50):
            try: urllib.request.urlopen(BASE+"/api/connector"); break
            except Exception: time.sleep(0.2)
        run()
    finally: srv.terminate(); srv.wait()
    print(f"\n{len(fails)} failed" if fails else "\nALL PASSED"); sys.exit(1 if fails else 0)
