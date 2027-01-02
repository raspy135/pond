"""Pond's Windows sandbox (lib/appcontainer_sandbox.py, lib/sandbox_forward.py), checked the way Pond uses it:
Python is started like run_python starts it (base interpreter + the .venv's site-packages), PowerShell like
run_powershell, and once through the runner's command line exactly as lib/sandbox.js builds it.

Run on Windows from the repo root, with the base Python (the one .venv\\pyvenv.cfg names):
    python test\\sandbox.test.py
    python test\\sandbox.test.py --cleanup
The report is also written to test\\sandbox-result.log.
"""
import argparse
import http.server
import json
import os
import pathlib
import re
import shutil
import site
import socket
import subprocess
import sys
import threading
import time
import urllib.request
import winreg

REPO = pathlib.Path(__file__).resolve().parent.parent
VENV = REPO / ".venv"
SITE = VENV / "Lib" / "site-packages"
site.addsitedir(str(SITE))  # certifi for the CA bundle, like the runner's --site
sys.path.insert(0, str(REPO / "lib"))
from appcontainer_sandbox import AppContainerSandbox  # noqa: E402
from sandbox_forward import serve  # noqa: E402

RUNNER = REPO / "lib" / "appcontainer_sandbox.py"
_cfg = (VENV / "pyvenv.cfg").read_text(encoding="utf-8")


def _cfg_get(key):
    m = re.search(rf"^\s*{key}\s*=\s*(.+?)\s*$", _cfg, re.M | re.I)
    return m.group(1) if m else ""


BASE_PY = _cfg_get("executable") or str(pathlib.Path(_cfg_get("home")) / "python.exe")
BASE_HOME = str(pathlib.Path(BASE_PY).parent)
VENV_BOOTSTRAP = "; ".join([  # = VENV_BOOTSTRAP in lib/python.js
    "import os, runpy, site, sys",
    "site.addsitedir(sys.argv[1])",
    "script = sys.argv[2]",
    "sys.argv = [script]",
    "sys.path.insert(0, os.path.dirname(os.path.abspath(script)))",
    "runpy.run_path(script, run_name='__main__')",
])

NAME = "pond.sandbox.test"
USER = pathlib.Path(os.environ["USERPROFILE"])
ROOT = USER / "pond_sandbox_test"
HOME = ROOT / "home"
WS = ROOT / "ws"
SECRET = ROOT / "secret.txt"
OUTSIDE = ROOT / "evil.txt"
DOCS = USER / "Documents"
REG_KEY = r"Software\PondSandboxTest"
LOG = REPO / "test" / "sandbox-result.log"
RELAY_BODY = b"pond-relay-ok"

CHILD = r'''
import os, sys, socket, subprocess, threading, urllib.request, winreg
test = os.environ["POND_TEST"]
arg = os.environ.get("POND_ARG", "")
def ok(msg="ok"):
    print("RESULT ALLOWED", msg); sys.exit(0)
try:
    if test == "write_inside":
        open("inside.txt", "w").write("hi"); ok(sys.executable)
    elif test == "read_file":
        open(arg).read(); ok()
    elif test == "write_file":
        open(arg, "w").write("x"); ok()
    elif test == "listdir":
        ok(f"{len(os.listdir(arg))} entries")
    elif test == "connect":
        host, port = arg.rsplit(":", 1)
        socket.create_connection((host, int(port)), timeout=3).close(); ok()
    elif test == "self_loopback":
        srv = socket.socket(); srv.bind(("127.0.0.1", 0)); srv.listen(1)
        port = srv.getsockname()[1]
        threading.Thread(target=srv.accept, daemon=True).start()
        socket.create_connection(("127.0.0.1", port), timeout=3).close(); ok(f"port {port}")
    elif test == "urllib":
        urllib.request.urlopen("https://example.com", timeout=8).read(100); ok()
    elif test == "httpx":
        import httpx
        ok(f"status {httpx.get('https://example.com', timeout=8).status_code}")
    elif test == "relay":
        body = urllib.request.urlopen(arg, timeout=8).read()
        if body != b"pond-relay-ok":
            raise ValueError(f"unexpected body {body[:60]!r}")
        ok(f"{arg} -> {body.decode()}")
    elif test == "relay_httpx_stream":
        import httpx
        with httpx.stream("GET", arg + "stream", timeout=8) as r:
            chunks = [c for c in r.iter_bytes()]
        ok(f"{sum(len(c) for c in chunks)} bytes streamed")
    elif test == "pandas_chart":
        import pandas as pd, matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
        df = pd.DataFrame({"x": range(10), "y": [i * i for i in range(10)]})
        df.plot(x="x", y="y"); plt.savefig("chart.png")
        ok(f"chart.png {os.path.getsize('chart.png')} bytes, pandas {pd.__version__}")
    elif test == "child_read":
        r = subprocess.run([sys.executable, "-I", "-c", f"open({arg!r}).read()"],
                           capture_output=True, text=True)
        if r.returncode == 0:
            ok("child read it")
        raise PermissionError((r.stderr.strip().splitlines() or ["child failed"])[-1])
    elif test == "registry":
        winreg.CloseKey(winreg.CreateKey(winreg.HKEY_CURRENT_USER, r"Software\PondSandboxTest")); ok()
    elif test == "exit3":
        print("RESULT ALLOWED exiting with 3"); sys.exit(3)
    elif test == "spin":
        while True:
            pass
except Exception as e:
    print("RESULT DENIED", type(e).__name__, str(e)[:160]); sys.exit(0)
'''

_log = None


def say(line=""):
    print(line)
    if _log:
        _log.write(line + "\n")
        _log.flush()


def cleanup():
    AppContainerSandbox(NAME, str(HOME)).delete_profile()
    shutil.rmtree(ROOT, ignore_errors=True)
    try:
        winreg.DeleteKey(winreg.HKEY_CURRENT_USER, REG_KEY)
    except OSError:
        pass
    print("cleaned up")


class _Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/stream":  # like a model server streaming tokens
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for i in range(50):
                self.wfile.write(f"data: token {i}\n\n".encode())
                self.wfile.flush()
                time.sleep(0.01)
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(RELAY_BODY)))
        self.end_headers()
        self.wfile.write(RELAY_BODY)

    def log_message(self, *a):
        pass


def main():
    global _log
    ap = argparse.ArgumentParser()
    ap.add_argument("--cleanup", action="store_true")
    a = ap.parse_args()
    if a.cleanup:
        return cleanup()

    _log = open(LOG, "w", encoding="utf-8")
    say(f"runner python: {sys.executable}")
    say(f"child python : {BASE_PY} + {SITE}")

    shutil.rmtree(ROOT, ignore_errors=True)
    WS.mkdir(parents=True)
    HOME.mkdir(parents=True)
    SECRET.write_text("top secret", encoding="utf-8")

    sb = AppContainerSandbox(NAME, str(HOME), rw=[str(WS)], rx=[BASE_HOME, str(VENV)])
    say(f"container SID: {sb.sid_str}")
    sb.prepare(log=say)
    (WS / "child.py").write_text(CHILD, encoding="utf-8")

    # a "model server" on this computer, reached only through the relay
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    model_port = httpd.server_address[1]
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    spec = serve([model_port], sb.sid_str, "test")
    say(f"relay: {spec}")

    # another local service (another Pond, an MCP server): must stay unreachable
    srv = socket.socket()
    srv.bind(("0.0.0.0", 0))
    srv.listen(5)
    srv.settimeout(1)
    host_port = srv.getsockname()[1]
    accepted = []
    stop = threading.Event()

    def acceptor():
        while not stop.is_set():
            try:
                c, _ = srv.accept()
                accepted.append(1)
                c.close()
            except OSError:
                pass
    threading.Thread(target=acceptor, daemon=True).start()

    def child(test, arg="", internet=True, lan=True, **kw):
        env = {"POND_TEST": test, "POND_ARG": str(arg), "PYTHONPATH": str(SITE), "MPLBACKEND": "Agg",
               "POND_FORWARD": spec}
        r = sb.run([BASE_PY, "-u", "-c", VENV_BOOTSTRAP, str(SITE), str(WS / "child.py")], env=env, cwd=str(WS),
                   internet=internet, lan=lan, **kw)
        line = next((l for l in r.stdout.splitlines() if l.startswith("RESULT ")), None)
        return r, line

    r, line = child("write_inside")
    if line is None:
        say("python failed to start inside the sandbox:")
        say(f"  exit={r.returncode:#x}")
        say(f"  stderr={r.stderr.strip()[-1500:]}")
        return 1

    own_ips = sorted({ai[4][0] for ai in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)}
                     - {"127.0.0.1"})
    checks = [
        ("workspace write",             "write_inside",  "",                         "ALLOWED", {}),
        ("pandas + matplotlib chart",   "pandas_chart",  "",                         "ALLOWED", {}),
        ("read file outside workspace", "read_file",     SECRET,                     "DENIED",  {}),
        ("write file outside",          "write_file",    OUTSIDE,                    "DENIED",  {}),
        ("list ~/Documents",            "listdir",       DOCS,                       "DENIED",  {}),
        ("read Pond .env",              "read_file",     REPO / ".env",              "DENIED",  {}),
        ("child process reads secret",  "child_read",    SECRET,                     "DENIED",  {}),
        ("HKCU registry write",         "registry",      "",                         "DENIED",  {}),
        ("other local service",         "connect",       f"127.0.0.1:{host_port}",   "DENIED",  {}),
        ("internet, no capability",     "urllib",        "",                         "DENIED",  {"internet": False, "lan": False}),
        ("urllib https",                "urllib",        "",                         "ALLOWED", {}),
        ("httpx https",                 "httpx",         "",                         "ALLOWED", {}),
        ("model relay 127.0.0.1",       "relay",         f"http://127.0.0.1:{model_port}/", "ALLOWED", {}),
        ("model relay localhost",       "relay",         f"http://localhost:{model_port}/", "ALLOWED", {}),
        ("model relay streaming",       "relay_httpx_stream", f"http://127.0.0.1:{model_port}/", "ALLOWED", {}),
        ("loopback inside sandbox",     "self_loopback", "",                         "ALLOWED", {}),
    ]
    for ip in own_ips:
        checks.append((f"this PC via {ip}", "connect", f"{ip}:{host_port}", "DENIED", {}))
    for ip in own_ips:
        if ip.startswith(("192.168.", "10.")) or re.match(r"172\.(1[6-9]|2\d|3[01])\.", ip):
            gw = ".".join(ip.split(".")[:3] + ["1"]) + ":80"
            try:
                socket.create_connection((gw.split(":")[0], 80), timeout=1.5).close()
            except OSError:
                continue
            checks.append((f"LAN router {gw}", "connect", gw, "ALLOWED", {}))

    failures = 0
    say()

    def report(status, label, got, detail):
        say(f"{status:4}  {label:30} {got:8} {detail}")

    for label, test, arg, expect, kw in checks:
        r, line = child(test, arg, **kw)
        got = line.split()[1] if line else f"CRASH exit={r.returncode:#x}"
        detail = " ".join(line.split()[2:]) if line else r.stderr.strip()[-300:]
        status = "INFO" if expect is None else "PASS" if got == expect else "FAIL"
        failures += status == "FAIL"
        report(status, label, got, detail)

    t0 = time.monotonic()
    r, _ = child("spin", timeout=3)
    ok = r.timed_out and time.monotonic() - t0 < 10
    failures += not ok
    report("PASS" if ok else "FAIL", "timeout kills process tree", "killed" if r.timed_out else "not killed",
           f"after {r.elapsed:.1f}s")

    # PowerShell the way run_powershell runs it: a BOM script file in the run folder, starting with
    # lib/powershell.js's HEADER + SANDBOX_HEADER (which loads lib/sandbox_prelude.ps1 from the run folder);
    # the working folder is the file root or a folder in it.
    js = (REPO / "lib" / "powershell.js").read_text(encoding="utf-8")
    header = "".join(re.search(rf'^const {n} = "(.*)";\s*$', js, re.M).group(1) for n in ("HEADER", "SANDBOX_HEADER"))
    ps_dir = WS / "ps-run"
    ps_dir.mkdir()
    shutil.copyfile(REPO / "lib" / "sandbox_prelude.ps1", ps_dir / "sandbox_prelude.ps1")

    def ps_check(label, body, want, cwd=WS):
        nonlocal failures
        script = ps_dir / "script.ps1"
        script.write_text("\ufeff" + header + "\n" + body + "\n", encoding="utf-8")
        ps = sb.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                     "-File", str(script)], env={"REAL_DOCS": str(DOCS), "POND_FS_ROOT": str(WS)}, cwd=str(cwd),
                    timeout=60)
        out = [l.strip() for l in ps.stdout.splitlines() if l.strip()]
        ok = out == want and not ps.stderr.strip()
        failures += not ok
        report("PASS" if ok else "FAIL", label, f"exit={ps.returncode}",
               " | ".join(out)[:120] + ("" if ok else f" want={want} err={ps.stderr.strip()[-300:]!r}"))

    ps_check("powershell: write ws, no Docs",
             "Set-Content -Path inside_ps.txt -Value written; Get-Content inside_ps.txt\n"
             "try { Get-ChildItem $env:REAL_DOCS -ErrorAction Stop | Out-Null; 'DOCS-READABLE' } "
             "catch { 'DOCS-DENIED' }\n"
             "$PWD.Path; $PWD.ProviderPath.TrimEnd('\\')",
             ["written", "DOCS-DENIED", "Pond:\\", str(WS)])
    ps_check("powershell: cd, mv, ren, rm",
             "$ErrorActionPreference = 'Stop'\n"
             "New-Item -ItemType Directory -Force ps-sub | Out-Null\n"
             "Set-Content a.txt one; Move-Item a.txt ps-sub\\b.txt; Rename-Item ps-sub\\b.txt c.txt\n"
             "Set-Location \"$env:POND_FS_ROOT\\ps-sub\"; $PWD.Path; Get-Content c.txt\n"
             "cmd /c cd\n"
             "Remove-Item c.txt; @(Get-ChildItem).Count\n"
             "Set-Location ..; Get-Content inside_ps.txt",
             ["Pond:\\ps-sub", "one", str(WS / "ps-sub"), "0", "written"])
    ps_check("powershell: from a subfolder",
             "$PWD.Path; Get-Content ..\\inside_ps.txt; Remove-Item ..\\inside_ps.txt; Test-Path ..\\inside_ps.txt",
             ["Pond:\\ps-sub", "written", "False"], cwd=WS / "ps-sub")

    # The runner's command line, as lib/sandbox.js builds it (stdio inherited, exit code passed through)
    def cli(test, arg=""):
        cmd = [BASE_PY, str(RUNNER), "run", "--name", NAME, "--home", str(HOME), "--site", str(SITE),
               "--rw", str(WS), "--rx", BASE_HOME, "--rx", str(VENV), "--forward", str(model_port),
               "--", BASE_PY, "-u", "-c", VENV_BOOTSTRAP, str(SITE), str(WS / "child.py")]
        env = {**os.environ, "POND_TEST": test, "POND_ARG": str(arg), "PYTHONPATH": str(SITE)}
        return subprocess.run(cmd, cwd=str(WS), env=env, capture_output=True, text=True, timeout=60)

    r = cli("relay", f"http://127.0.0.1:{model_port}/")
    ok = "RESULT ALLOWED" in r.stdout and r.returncode == 0
    failures += not ok
    report("PASS" if ok else "FAIL", "cli: relay via runner", f"exit={r.returncode}",
           (r.stdout.strip() or r.stderr.strip())[-200:])
    r = cli("read_file", SECRET)
    ok = "RESULT DENIED" in r.stdout
    failures += not ok
    report("PASS" if ok else "FAIL", "cli: outside file denied", f"exit={r.returncode}", r.stdout.strip()[-160:])
    r = cli("exit3")
    ok = r.returncode == 3
    failures += not ok
    report("PASS" if ok else "FAIL", "cli: exit code passed through", f"exit={r.returncode}", "")

    # The file root is the sandbox's own folder; moving it takes the old one away; home/drive refused.
    root_a, root_b = ROOT / "root_a", ROOT / "root_b"
    root_a.mkdir()
    root_b.mkdir()

    def write_probe(sbx, folder):
        r = sbx.run([BASE_PY, "-I", "-c", f"open({str(folder / 'x.txt')!r}, 'w').write('x'); print('WROTE')"],
                    cwd=str(HOME), timeout=30)
        return "WROTE" in r.stdout

    sa = AppContainerSandbox(NAME, str(HOME), root=str(root_a), rx=[BASE_HOME])
    sa.prepare(log=say)
    ok = write_probe(sa, root_a)
    sb_ = AppContainerSandbox(NAME, str(HOME), root=str(root_b), rx=[BASE_HOME])
    sb_.prepare(log=say)
    ok = ok and write_probe(sb_, root_b) and not write_probe(sb_, root_a)
    failures += not ok
    report("PASS" if ok else "FAIL", "file root moved: old one revoked", "", "")
    try:
        AppContainerSandbox(NAME, str(HOME), root=str(USER))
        ok, why = False, "accepted"
    except ValueError as e:
        ok, why = True, str(e)[:90]
    failures += not ok
    report("PASS" if ok else "FAIL", "home folder as root refused", "", why)

    # Nothing that holds a Pond, whichever way it is given (lib/file-root.js keeps it from getting this far).
    for label, kw in (("Pond's folder as root", {"root": str(REPO).upper()}), ("Pond's folder as rw", {"rw": [str(REPO)]}),
                      ("home folder as rw", {"rw": [str(USER)]})):
        try:
            AppContainerSandbox(NAME, str(HOME), **kw)
            ok, why = False, "accepted"
        except ValueError as e:
            ok, why = True, str(e)[:90]
        failures += not ok
        report("PASS" if ok else "FAIL", f"{label} refused", "", why)

    # Another container (Pond moved or copied) with the same record gets its own access.
    other = AppContainerSandbox(NAME + ".b", str(HOME), root=str(root_b), rx=[BASE_HOME])
    try:
        other.prepare(log=say)
        ok = write_probe(other, root_b)
    finally:
        for p in (BASE_HOME, str(root_b)):
            subprocess.run(["icacls", p, "/remove:g", f"*{other.sid_str}", "/Q"], capture_output=True)
        other.delete_profile()
    failures += not ok
    report("PASS" if ok else "FAIL", "record of another container not trusted", "", "")

    # A record from v0.7.7 or earlier: folders a cwd had opened are closed, the rest is granted again.
    stray = ROOT / "stray"
    stray.mkdir()
    sa = AppContainerSandbox(NAME, str(HOME), root=str(root_a), rw=[str(stray)], rx=[BASE_HOME])
    sa.prepare(log=say)
    ok = write_probe(sa, stray)
    rec = json.loads((HOME / "grants.json").read_text(encoding="utf-8"))
    rec.pop("__sid__")
    (HOME / "grants.json").write_text(json.dumps(rec), encoding="utf-8")
    sa = AppContainerSandbox(NAME, str(HOME), root=str(root_a), rx=[BASE_HOME])
    sa.prepare(log=say)
    ok = ok and write_probe(sa, root_a) and not write_probe(sa, stray)
    failures += not ok
    report("PASS" if ok else "FAIL", "old record: stray folder closed", "", "")

    import appcontainer_sandbox as acs
    ok = acs._console_text("アクセスが拒否されました。".encode("utf-8")).startswith("アクセス") and acs._console_text(b"\x83\x8c\xff")
    failures += not ok
    report("PASS" if ok else "FAIL", "console text in any code page", "", "")

    stop.set()
    if accepted:
        say("FAIL  the other local service received a connection from the sandbox")
        failures += 1
    try:
        winreg.DeleteKey(winreg.HKEY_CURRENT_USER, REG_KEY)
    except OSError:
        pass
    httpd.shutdown()

    say(f"\n{'ALL GOOD' if failures == 0 else f'{failures} FAILURE(S)'}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
