"""Pond's sandbox on Windows: runs a command inside an AppContainer + Job Object (stdlib only).

  - files: read/write only in the folders given with --rw (Pond's file root, the run folder) and a private
    home; read-only in --rx (the Python install, Pond's .venv). Everything else in the user profile, Pond's
    .env and data/, other users' Ponds: denied.
  - network: the internet and the local network work. This computer itself does not (Windows treats every one
    of the PC's own addresses as loopback, which AppContainers can't reach), except the ports given with
    --forward (Pond's local model servers), relayed through named pipes only this sandbox may open
    (sandbox_forward.py).
  - processes: everything the command starts stays in the job and ends with it.

CLI (lib/sandbox.js builds it):
  python appcontainer_sandbox.py run --name pond.sb.X --home DIR [--rw DIR]... [--rx DIR]... [--site DIR]
                                    [--forward PORT]... -- command args...
"""
from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import json
import msvcrt
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from dataclasses import dataclass

if os.name != "nt":
    raise OSError("appcontainer_sandbox is Windows only")

# ---------------------------------------------------------------- Win32 types

PSID = ctypes.c_void_p


class SID_AND_ATTRIBUTES(ctypes.Structure):
    _fields_ = [("Sid", PSID), ("Attributes", wt.DWORD)]


class SECURITY_CAPABILITIES(ctypes.Structure):
    _fields_ = [
        ("AppContainerSid", PSID),
        ("Capabilities", ctypes.POINTER(SID_AND_ATTRIBUTES)),
        ("CapabilityCount", wt.DWORD),
        ("Reserved", wt.DWORD),
    ]


class STARTUPINFOW(ctypes.Structure):
    _fields_ = [
        ("cb", wt.DWORD), ("lpReserved", wt.LPWSTR), ("lpDesktop", wt.LPWSTR),
        ("lpTitle", wt.LPWSTR), ("dwX", wt.DWORD), ("dwY", wt.DWORD),
        ("dwXSize", wt.DWORD), ("dwYSize", wt.DWORD), ("dwXCountChars", wt.DWORD),
        ("dwYCountChars", wt.DWORD), ("dwFillAttribute", wt.DWORD),
        ("dwFlags", wt.DWORD), ("wShowWindow", wt.WORD), ("cbReserved2", wt.WORD),
        ("lpReserved2", ctypes.c_void_p), ("hStdInput", wt.HANDLE),
        ("hStdOutput", wt.HANDLE), ("hStdError", wt.HANDLE),
    ]


class STARTUPINFOEXW(ctypes.Structure):
    _fields_ = [("StartupInfo", STARTUPINFOW), ("lpAttributeList", ctypes.c_void_p)]


class PROCESS_INFORMATION(ctypes.Structure):
    _fields_ = [("hProcess", wt.HANDLE), ("hThread", wt.HANDLE),
                ("dwProcessId", wt.DWORD), ("dwThreadId", wt.DWORD)]


class IO_COUNTERS(ctypes.Structure):
    _fields_ = [(n, ctypes.c_ulonglong) for n in (
        "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
        "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]


class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_longlong),
        ("PerJobUserTimeLimit", ctypes.c_longlong),
        ("LimitFlags", wt.DWORD),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", wt.DWORD),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", wt.DWORD),
        ("SchedulingClass", wt.DWORD),
    ]


class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", JOBOBJECT_BASIC_LIMIT_INFORMATION),
        ("IoInfo", IO_COUNTERS),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]


# ---------------------------------------------------------------- Win32 funcs

_k32 = ctypes.WinDLL("kernel32", use_last_error=True)
_adv = ctypes.WinDLL("advapi32", use_last_error=True)
_uenv = ctypes.WinDLL("userenv", use_last_error=True)


def _fn(dll, name, restype, *argtypes):
    f = getattr(dll, name)
    f.restype = restype
    f.argtypes = list(argtypes)
    return f


CreateAppContainerProfile = _fn(
    _uenv, "CreateAppContainerProfile", ctypes.c_long,
    wt.LPCWSTR, wt.LPCWSTR, wt.LPCWSTR, ctypes.c_void_p, wt.DWORD, ctypes.POINTER(PSID))
DeriveAppContainerSidFromAppContainerName = _fn(
    _uenv, "DeriveAppContainerSidFromAppContainerName", ctypes.c_long,
    wt.LPCWSTR, ctypes.POINTER(PSID))
DeleteAppContainerProfile = _fn(_uenv, "DeleteAppContainerProfile", ctypes.c_long, wt.LPCWSTR)

ConvertSidToStringSidW = _fn(_adv, "ConvertSidToStringSidW", wt.BOOL, PSID, ctypes.POINTER(wt.LPWSTR))
ConvertStringSidToSidW = _fn(_adv, "ConvertStringSidToSidW", wt.BOOL, wt.LPCWSTR, ctypes.POINTER(PSID))
FreeSid = _fn(_adv, "FreeSid", ctypes.c_void_p, PSID)
LocalFree = _fn(_k32, "LocalFree", ctypes.c_void_p, ctypes.c_void_p)

InitializeProcThreadAttributeList = _fn(
    _k32, "InitializeProcThreadAttributeList", wt.BOOL,
    ctypes.c_void_p, wt.DWORD, wt.DWORD, ctypes.POINTER(ctypes.c_size_t))
UpdateProcThreadAttribute = _fn(
    _k32, "UpdateProcThreadAttribute", wt.BOOL,
    ctypes.c_void_p, wt.DWORD, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t,
    ctypes.c_void_p, ctypes.c_void_p)
DeleteProcThreadAttributeList = _fn(_k32, "DeleteProcThreadAttributeList", None, ctypes.c_void_p)

CreateProcessW = _fn(
    _k32, "CreateProcessW", wt.BOOL,
    wt.LPCWSTR, wt.LPWSTR, ctypes.c_void_p, ctypes.c_void_p, wt.BOOL, wt.DWORD,
    ctypes.c_void_p, wt.LPCWSTR, ctypes.c_void_p, ctypes.POINTER(PROCESS_INFORMATION))
CreateJobObjectW = _fn(_k32, "CreateJobObjectW", wt.HANDLE, ctypes.c_void_p, wt.LPCWSTR)
SetInformationJobObject = _fn(_k32, "SetInformationJobObject", wt.BOOL,
                              wt.HANDLE, ctypes.c_int, ctypes.c_void_p, wt.DWORD)
AssignProcessToJobObject = _fn(_k32, "AssignProcessToJobObject", wt.BOOL, wt.HANDLE, wt.HANDLE)
TerminateJobObject = _fn(_k32, "TerminateJobObject", wt.BOOL, wt.HANDLE, wt.UINT)
TerminateProcess = _fn(_k32, "TerminateProcess", wt.BOOL, wt.HANDLE, wt.UINT)
ResumeThread = _fn(_k32, "ResumeThread", wt.DWORD, wt.HANDLE)
WaitForSingleObject = _fn(_k32, "WaitForSingleObject", wt.DWORD, wt.HANDLE, wt.DWORD)
GetExitCodeProcess = _fn(_k32, "GetExitCodeProcess", wt.BOOL, wt.HANDLE, ctypes.POINTER(wt.DWORD))
CloseHandle = _fn(_k32, "CloseHandle", wt.BOOL, wt.HANDLE)

# ---------------------------------------------------------------- constants

PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x00020002
PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = 0x00020009
EXTENDED_STARTUPINFO_PRESENT = 0x00080000
CREATE_SUSPENDED = 0x00000004
CREATE_UNICODE_ENVIRONMENT = 0x00000400
CREATE_NO_WINDOW = 0x08000000
STARTF_USESTDHANDLES = 0x00000100
SE_GROUP_ENABLED = 0x00000004
JobObjectExtendedLimitInformation = 9
JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200
JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION = 0x00000400
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
WAIT_TIMEOUT = 0x00000102
HRESULT_ALREADY_EXISTS = 0x800700B7

CAP_INTERNET_CLIENT = "S-1-15-3-1"
CAP_PRIVATE_NETWORK = "S-1-15-3-3"  # privateNetworkClientServer (LAN, e.g. ESP32)

_NAME_RE = re.compile(r"^[A-Za-z0-9.\-]{1,64}$")


def _check(ok, what):
    if not ok:
        raise ctypes.WinError(ctypes.get_last_error(), what)


def _sid_to_str(sid) -> str:
    p = wt.LPWSTR()
    _check(ConvertSidToStringSidW(sid, ctypes.byref(p)), "ConvertSidToStringSidW")
    try:
        return p.value
    finally:
        LocalFree(ctypes.cast(p, ctypes.c_void_p))


def _console_text(b: bytes) -> str:
    """What a Windows console tool printed: in the OEM code page (cp932 on Japanese Windows) unless the console is
    set to UTF-8. Never Python's own default, which is UTF-8 here (Pond sets PYTHONUTF8)."""
    try:
        return b.decode("utf-8")
    except UnicodeDecodeError:
        return b.decode("oem", "replace")


def _icacls(path: str, *args: str) -> None:
    r = subprocess.run(["icacls", path, *args, "/Q"], capture_output=True)
    if r.returncode != 0:
        raise OSError(f"icacls {path} {' '.join(args)} failed: {_console_text(r.stderr or r.stdout).strip()}")


GetStdHandle = _fn(_k32, "GetStdHandle", wt.HANDLE, wt.DWORD)
INVALID_HANDLE = ctypes.c_void_p(-1).value

HERE = os.path.dirname(os.path.abspath(__file__))


@dataclass
class SandboxResult:
    returncode: int
    stdout: str
    stderr: str
    timed_out: bool
    elapsed: float


def _norm(p: str) -> str:
    return os.path.normcase(os.path.abspath(p))


def _inside(p: str, root: str) -> bool:
    p, root = _norm(p), _norm(root)
    return p == root or p.startswith(root.rstrip("\\") + "\\")


def _system_dir(p: str) -> bool:
    """Windows and Program Files already let AppContainers read; icacls there would need admin."""
    roots = [os.environ.get("SystemRoot", r"C:\Windows"), os.environ.get("ProgramFiles", r"C:\Program Files"),
             os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")]
    return any(r and _inside(p, r) for r in roots)


def _too_broad(p: str) -> str:
    """Why p can't be the sandbox's root ("" when it can): the home folder or above it, a drive, the system."""
    home = os.environ.get("USERPROFILE") or os.path.expanduser("~")
    if _inside(home, p):
        return "it holds your whole home folder (AppData with browser logins, .ssh, …)"
    if os.path.splitdrive(_norm(p))[1] in ("", "\\"):
        return "it is a whole drive"
    if _system_dir(p):
        return "it is a Windows or Program Files folder"
    return ""


def _holds_pond(p: str, home: str) -> str:
    """Why p can't be writable in the sandbox ("" when it can): this Pond's program or data is in it, or it is
    another Pond's folder. Scripts could read the keys in .env and change Pond itself. (lib/file-root.js keeps
    such a folder from being the file root; this is the last check before access is given.)"""
    p = os.path.realpath(p)
    if _inside(os.path.realpath(os.path.dirname(HERE)), p) or _inside(os.path.realpath(home), p):
        return "Pond itself is in it"
    if os.path.isfile(os.path.join(p, "server.js")) and os.path.isfile(os.path.join(p, "lib", "appcontainer_sandbox.py")):
        return "it is a Pond's program folder"
    return ""


class AppContainerSandbox:
    """One AppContainer profile per Pond instance (name derived from its data folder).
    root: Pond's file root — the sandbox's own folder, like a container's. When it changes, the previous root
    loses the sandbox's access."""

    def __init__(self, name: str, home: str, root: str | None = None, rw=(), rx=()):
        if not _NAME_RE.match(name):
            raise ValueError("container name: 1-64 chars of [A-Za-z0-9.-]")
        self.name = name
        self.home = os.path.abspath(home)
        self.root = os.path.abspath(root) if root else None
        if self.root:
            why = _too_broad(self.root) or _holds_pond(self.root, self.home)
            if why:
                raise ValueError(
                    f"Pond's file root is {self.root}, which the sandbox can't be given: {why}. Set a folder of "
                    "Pond's own as the file root (Agent Hub › Sentinel, e.g. "
                    f"{os.path.join(os.environ.get('USERPROFILE', '~'), 'PondFiles')}); reach other folders through "
                    "this computer's probe (run_on_machine).")
        for p in rw:
            why = p and (_too_broad(os.path.abspath(p)) or _holds_pond(p, self.home))
            if why:
                raise ValueError(f"the sandbox can't be given {p}: {why}.")
        # drop folders inside another one (a run folder inside the file root, …)
        rw_all = [os.path.abspath(p) for p in [self.root, *rw] if p]
        self.rw = [p for i, p in enumerate(rw_all)
                   if not any(j != i and _inside(p, q) and _norm(p) != _norm(q) for j, q in enumerate(rw_all))]
        self.rw = list(dict.fromkeys(self.rw))
        self.rx = list(dict.fromkeys(os.path.abspath(p) for p in rx if p))
        self._sid = self._open_profile(name)
        self.sid_str = _sid_to_str(self._sid)
        self._state_path = os.path.join(self.home, "grants.json")

    # ------------------------------------------------------------ profile

    @staticmethod
    def _open_profile(name: str):
        sid = PSID()
        hr = CreateAppContainerProfile(name, name, "Pond sandbox", None, 0, ctypes.byref(sid))
        if (hr & 0xFFFFFFFF) == HRESULT_ALREADY_EXISTS:
            hr = DeriveAppContainerSidFromAppContainerName(name, ctypes.byref(sid))
        if hr != 0:
            raise OSError(f"AppContainer profile '{name}': HRESULT 0x{hr & 0xFFFFFFFF:08X}")
        return sid

    def delete_profile(self) -> None:
        DeleteAppContainerProfile(self.name)
        try:
            os.remove(self._state_path)
        except FileNotFoundError:
            pass

    # ------------------------------------------------------------ folders and ACLs

    @property
    def py_dir(self) -> str:
        """sitecustomize.py + sandbox_forward.py, first on the sandboxed Python's path."""
        return os.path.join(self.home, "py")

    def prepare(self, log=None) -> None:
        """Grant the ACLs the run needs. Each folder is granted once (remembered with its creation time, so a
        folder deleted and made again is granted again); the first grant of a big folder takes a while.
        The record is for one container SID: with another one (Pond's folder was moved or copied, so its container
        has another name) none of it counts."""
        log = log or (lambda m: print(m, file=sys.stderr))
        for d in ("tmp", r"AppData\Roaming", r"AppData\Local", "py"):
            os.makedirs(os.path.join(self.home, d), exist_ok=True)
        try:
            with open(self._state_path, encoding="utf-8") as f:
                granted = json.load(f)
            if not isinstance(granted, dict):
                granted = {}
        except (FileNotFoundError, ValueError):
            granted = {}
        changed = False

        sid = granted.pop("__sid__", None)
        if sid is None and granted:  # written by v0.7.7 or earlier: whose grants these are isn't known
            self._revoke_strays(granted, log)
            granted = {"__root__": granted["__root__"]} if granted.get("__root__") else {}
        elif sid != self.sid_str:
            granted = {}  # another container's, maybe still in use (a copied Pond): left as they are
        changed = changed or sid != self.sid_str
        granted["__sid__"] = self.sid_str

        old_root = granted.pop("__root__", None)
        if self.root and old_root and _norm(old_root) != _norm(self.root):
            self._revoke(old_root, log)
            granted = {k: v for k, v in granted.items() if not k.startswith("rw:") or not _inside(k[3:], old_root)}
            changed = True
        if self.root:
            changed = changed or old_root != self.root
            granted["__root__"] = self.root
        elif old_root:
            granted["__root__"] = old_root

        def need(mode, p):
            try:
                ctime = os.stat(p).st_ctime
            except OSError:
                return None
            key = f"{mode}:{_norm(p)}"
            return None if granted.get(key) == ctime else (key, ctime)

        for p in [self.home, *self.rw]:
            n = need("rw", p)
            if not n:
                continue
            if p != self.home:
                log(f"[pond sandbox] giving the sandbox access to {p} (once; a big folder takes a while)")
            _icacls(p, "/grant", f"*{self.sid_str}:(OI)(CI)M")
            # AppContainer processes run at Low integrity: unlabeled (= Medium) files aren't writable from Low.
            _icacls(p, "/setintegritylevel", "(OI)(CI)L")
            granted[n[0]] = n[1]
            changed = True

        for p in self.rx:
            if _system_dir(p) or any(_inside(p, q) for q in [self.home, *self.rw]):
                continue
            n = need("rx", p)
            if not n:
                continue
            log(f"[pond sandbox] giving the sandbox read access to {p} (once)")
            try:
                _icacls(p, "/grant", f"*{self.sid_str}:(OI)(CI)RX")
                granted[n[0]] = n[1]
                changed = True
            except OSError as e:
                log(f"[pond sandbox]   skipped: {e}")

        if changed:
            tmp = self._state_path + f".{os.getpid()}.tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(granted, f)
            try:
                os.replace(tmp, self._state_path)
            except OSError:
                pass

        self._install_py_helpers()
        self._export_ca_bundle()

    def _revoke_strays(self, granted: dict, log) -> None:
        """Up to v0.7.7 run_powershell's cwd could be any folder, and the sandbox kept write access to it."""
        data = os.path.dirname(self.home)
        for key in granted:
            p = key[3:]
            if not key.startswith("rw:") or _norm(p) == _norm(self.home) or any(_inside(p, q) for q in self.rw):
                continue
            if _norm(os.path.dirname(p)) == _norm(data) and p.endswith("-runs"):
                continue
            if granted.get("__root__") and _norm(p) == _norm(granted["__root__"]):
                continue  # the previous file root: prepare() takes it away
            self._revoke(p, log)

    def _revoke(self, p: str, log) -> None:
        if not os.path.isdir(p):
            return
        log(f"[pond sandbox] removing the sandbox's access to {p} (no longer its folder)")
        try:
            _icacls(p, "/remove:g", f"*{self.sid_str}")
        except OSError as e:
            if _holds_pond(p, self.home):
                raise  # never run a script that can still change Pond
            log(f"[pond sandbox]   could not remove it: {e}")
            return
        try:
            _icacls(p, "/setintegritylevel", "(OI)(CI)M")
        except OSError as e:
            log(f"[pond sandbox]   could not set its integrity level back: {e}")

    def _install_py_helpers(self) -> None:
        src = os.path.join(HERE, "sandbox_forward.py")
        dst = os.path.join(self.py_dir, "sandbox_forward.py")
        try:
            if not os.path.exists(dst) or os.path.getmtime(dst) < os.path.getmtime(src):
                shutil.copyfile(src, dst)
        except OSError:
            pass
        site_custom = os.path.join(self.py_dir, "sitecustomize.py")
        body = (
            "# Written by Pond's sandbox runner: relays this computer's model servers into the sandbox.\n"
            "import os, sys\n"
            "if os.environ.get('POND_FORWARD'):\n"
            "    try:\n"
            "        import sandbox_forward as _pond_forward\n"
            "        _pond_forward.start_client(os.environ['POND_FORWARD'])\n"
            "    except Exception as _e:\n"
            "        print(f'[pond sandbox] local model relay unavailable: {_e}', file=sys.stderr)\n"
        )
        try:
            with open(site_custom, encoding="utf-8") as f:
                if f.read() == body:
                    return
        except OSError:
            pass
        with open(site_custom, "w", encoding="utf-8") as f:
            f.write(body)

    def _ca_path(self) -> str:
        return os.path.join(self.home, "cacert.pem")

    def _export_ca_bundle(self) -> None:
        """Inside an AppContainer, Python can't read the user's Windows cert store, so TLS fails with
        CERTIFICATE_VERIFY_FAILED. Export the host's trusted roots (+ certifi's, since Windows fetches missing
        roots lazily) to a PEM that SSL_CERT_FILE points OpenSSL at. Refreshed once a day."""
        try:
            if time.time() - os.path.getmtime(self._ca_path()) < 86400:
                return
        except OSError:
            pass
        import ssl
        server_auth = "1.3.6.1.5.5.7.3.1"
        seen, pems = set(), []
        for store in ("ROOT", "CA"):
            try:
                certs = ssl.enum_certificates(store)
            except OSError:
                continue
            for der, enc, trust in certs:
                if enc != "x509_asn" or der in seen:
                    continue
                if trust is not True and server_auth not in trust:
                    continue
                seen.add(der)
                pems.append(ssl.DER_cert_to_PEM_cert(der))
        try:
            import certifi
            with open(certifi.where(), encoding="ascii") as f:
                pems.append(f.read())
        except Exception:
            pass
        tmp = self._ca_path() + f".{os.getpid()}.tmp"
        with open(tmp, "w", encoding="ascii") as f:
            f.write("".join(pems))
        try:
            os.replace(tmp, self._ca_path())
        except OSError:
            pass

    # ------------------------------------------------------------ env

    PASS_PREFIXES = ("POND_", "PYTHON", "MPL", "LANG", "LC_")
    PASS_NAMES = {"PATH", "PATHEXT", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "NUMBER_OF_PROCESSORS",
                  "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER", "OS", "COMPUTERNAME", "USERNAME"}
    # Not PSModulePath: one inherited from PowerShell 7 makes Windows PowerShell 5.1 load 7's modules and lose
    # its own cmdlets (Set-Content, Get-ChildItem, …); each PowerShell works out its own when it's unset.

    def child_env(self, extra: dict | None = None, base: dict | None = None) -> dict:
        windir = os.environ.get("SystemRoot", r"C:\Windows")
        tmp = os.path.join(self.home, "tmp")
        env = {}
        for k, v in (base if base is not None else os.environ).items():
            ku = k.upper()
            if ku.startswith(self.PASS_PREFIXES) or ku in self.PASS_NAMES:
                env[k] = v
        env.update({
            "SystemRoot": windir,
            "windir": windir,
            "SystemDrive": os.environ.get("SystemDrive", "C:"),
            "ComSpec": os.path.join(windir, "System32", "cmd.exe"),
            "TEMP": tmp,
            "TMP": tmp,
            "USERPROFILE": self.home,
            "HOME": self.home,
            "APPDATA": os.path.join(self.home, "AppData", "Roaming"),
            "LOCALAPPDATA": os.path.join(self.home, "AppData", "Local"),
            "SSL_CERT_FILE": self._ca_path(),  # read by OpenSSL itself, so it works even with python -I
        })
        if not any(k.upper() == "PATH" for k in env):
            env["PATH"] = os.pathsep.join([os.path.join(windir, "System32"), windir])
        if extra:
            env.update(extra)
        pp = [k for k in env if k.upper() == "PYTHONPATH"]
        old = env.pop(pp[0]) if pp else ""
        env["PYTHONPATH"] = os.pathsep.join([self.py_dir] + ([old] if old else []))
        return env

    @staticmethod
    def _env_block(env: dict):
        s = "".join(f"{k}={v}\0" for k, v in sorted(env.items(), key=lambda kv: kv[0].upper())) + "\0"
        return (ctypes.c_wchar * len(s))(*s)

    # ------------------------------------------------------------ process

    def _spawn(self, args, std_handles, env: dict, cwd: str, internet: bool, lan: bool,
               memory_limit_mb: int | None):
        """Start args suspended in the AppContainer with std_handles (3, inheritable), put it in a new
        kill-on-close job and resume it. Returns (process handle, job handle)."""
        exe = args[0]
        if not os.path.isabs(exe):
            found = shutil.which(exe, path=env.get("PATH"))
            if not found:
                raise FileNotFoundError(exe)
            exe = found
        cmdline = ctypes.create_unicode_buffer(subprocess.list2cmdline([exe, *args[1:]]))
        env_block = self._env_block(env)

        cap_strs = ([CAP_INTERNET_CLIENT] if internet else []) + ([CAP_PRIVATE_NETWORK] if lan else [])
        cap_sids = []
        caps = (SID_AND_ATTRIBUTES * max(1, len(cap_strs)))()
        for i, s in enumerate(cap_strs):
            sid = PSID()
            _check(ConvertStringSidToSidW(s, ctypes.byref(sid)), "ConvertStringSidToSidW")
            cap_sids.append(sid)
            caps[i].Sid = sid
            caps[i].Attributes = SE_GROUP_ENABLED
        sc = SECURITY_CAPABILITIES()
        sc.AppContainerSid = self._sid
        sc.Capabilities = ctypes.cast(caps, ctypes.POINTER(SID_AND_ATTRIBUTES)) if cap_strs else None
        sc.CapabilityCount = len(cap_strs)

        job = CreateJobObjectW(None, None)
        _check(job, "CreateJobObjectW")
        info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION
        if memory_limit_mb:
            flags |= JOB_OBJECT_LIMIT_JOB_MEMORY
            info.JobMemoryLimit = memory_limit_mb * 1024 * 1024
        info.BasicLimitInformation.LimitFlags = flags
        if not SetInformationJobObject(job, JobObjectExtendedLimitInformation, ctypes.byref(info), ctypes.sizeof(info)):
            err = ctypes.get_last_error()
            CloseHandle(job)
            raise ctypes.WinError(err, "SetInformationJobObject")

        unique = list(dict.fromkeys(std_handles))  # stdout and stderr may be the same handle (a job's log)
        handle_arr = (wt.HANDLE * len(unique))(*unique)
        size = ctypes.c_size_t(0)
        InitializeProcThreadAttributeList(None, 2, 0, ctypes.byref(size))
        attr_buf = ctypes.create_string_buffer(size.value)
        attr = ctypes.cast(attr_buf, ctypes.c_void_p)
        pi = PROCESS_INFORMATION()
        try:
            _check(InitializeProcThreadAttributeList(attr, 2, 0, ctypes.byref(size)), "InitializeProcThreadAttributeList")
            try:
                _check(UpdateProcThreadAttribute(attr, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
                                                 ctypes.byref(sc), ctypes.sizeof(sc), None, None),
                       "UpdateProcThreadAttribute(SECURITY_CAPABILITIES)")
                _check(UpdateProcThreadAttribute(attr, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                                 ctypes.byref(handle_arr), ctypes.sizeof(handle_arr), None, None),
                       "UpdateProcThreadAttribute(HANDLE_LIST)")
                si = STARTUPINFOEXW()
                si.StartupInfo.cb = ctypes.sizeof(STARTUPINFOEXW)
                si.StartupInfo.dwFlags = STARTF_USESTDHANDLES
                si.StartupInfo.hStdInput, si.StartupInfo.hStdOutput, si.StartupInfo.hStdError = std_handles
                si.lpAttributeList = attr
                cflags = EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW
                _check(CreateProcessW(exe, cmdline, None, None, True, cflags,
                                      ctypes.cast(env_block, ctypes.c_void_p), cwd,
                                      ctypes.byref(si), ctypes.byref(pi)),
                       f"CreateProcessW({exe})")
            finally:
                DeleteProcThreadAttributeList(attr)
        except BaseException:
            CloseHandle(job)
            raise
        finally:
            for sid in cap_sids:
                FreeSid(sid)

        if not AssignProcessToJobObject(job, pi.hProcess):
            err = ctypes.get_last_error()
            TerminateProcess(pi.hProcess, 1)
            for h in (pi.hThread, pi.hProcess, job):
                CloseHandle(h)
            raise ctypes.WinError(err, "AssignProcessToJobObject")
        ResumeThread(pi.hThread)
        CloseHandle(pi.hThread)
        return pi.hProcess, job

    @staticmethod
    def _finish(hproc, job, wait_ms: int):
        timed_out = WaitForSingleObject(hproc, wait_ms) == WAIT_TIMEOUT
        TerminateJobObject(job, 1)  # timeout, or children it left running
        WaitForSingleObject(hproc, 5000)
        code = wt.DWORD(0)
        GetExitCodeProcess(hproc, ctypes.byref(code))
        CloseHandle(hproc)
        CloseHandle(job)
        return code.value, timed_out

    def run_inherit(self, args, *, env: dict, cwd: str, internet=True, lan=True) -> int:
        """Run with this process's own stdin/stdout/stderr (the CLI: Pond reads them). Returns the exit code.
        If this runner is killed, its job handle closes and the sandboxed tree ends with it."""
        handles = []
        for n in (-10, -11, -12):
            h = GetStdHandle(n)
            if not h or h == INVALID_HANDLE:
                h = msvcrt.get_osfhandle(os.open(os.devnull, os.O_RDWR))
            os.set_handle_inheritable(h, True)
            handles.append(h)
        hproc, job = self._spawn(args, handles, env, cwd, internet, lan, None)
        return self._finish(hproc, job, 0xFFFFFFFF)[0]

    def run(self, args, *, timeout: float = 120.0, input: bytes | str | None = None, internet=True, lan=True,
            memory_limit_mb: int | None = None, env: dict | None = None, cwd: str | None = None,
            max_output: int = 1_000_000) -> SandboxResult:
        """Run and capture the output (tests)."""
        full_env = self.child_env(env)
        in_r, in_w = os.pipe()
        out_r, out_w = os.pipe()
        err_r, err_w = os.pipe()
        child_fds = (in_r, out_w, err_w)
        handles = [msvcrt.get_osfhandle(fd) for fd in child_fds]
        for h in handles:
            os.set_handle_inheritable(h, True)
        try:
            hproc, job = self._spawn(args, handles, full_env, os.path.abspath(cwd or self.home), internet, lan,
                                     memory_limit_mb)
        except BaseException:
            for fd in (in_r, in_w, out_r, out_w, err_r, err_w):
                try:
                    os.close(fd)
                except OSError:
                    pass
            raise
        for fd in child_fds:
            os.close(fd)
        start = time.monotonic()
        out_buf, err_buf = bytearray(), bytearray()

        def reader(fd, buf):
            with open(fd, "rb", buffering=0) as f:
                while True:
                    chunk = f.read(65536)
                    if not chunk:
                        break
                    room = max_output - len(buf)
                    if room > 0:
                        buf.extend(chunk[:room])

        def writer():
            try:
                with open(in_w, "wb") as f:
                    if input:
                        f.write(input.encode("utf-8") if isinstance(input, str) else input)
            except OSError:
                pass

        threads = [threading.Thread(target=reader, args=(out_r, out_buf), daemon=True),
                   threading.Thread(target=reader, args=(err_r, err_buf), daemon=True),
                   threading.Thread(target=writer, daemon=True)]
        for t in threads:
            t.start()
        code, timed_out = self._finish(hproc, job, 0xFFFFFFFF if timeout is None else int(timeout * 1000))
        for t in threads:
            t.join(5)
        return SandboxResult(code, out_buf.decode("utf-8", "replace"), err_buf.decode("utf-8", "replace"),
                             timed_out, time.monotonic() - start)


# ---------------------------------------------------------------- CLI

def main(argv=None) -> int:
    import argparse
    argv = list(sys.argv[1:] if argv is None else argv)
    if "--" in argv:
        i = argv.index("--")
        argv, command = argv[:i], argv[i + 1:]
    else:
        command = []
    ap = argparse.ArgumentParser(prog="appcontainer_sandbox")
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("--name", required=True)
    r.add_argument("--home", required=True)
    r.add_argument("--root", help="Pond's file root: the sandbox's own folder")
    r.add_argument("--rw", action="append", default=[])
    r.add_argument("--rx", action="append", default=[])
    r.add_argument("--site", help="the venv's site-packages (certifi for the CA bundle)")
    r.add_argument("--forward", action="append", type=int, default=[])
    d = sub.add_parser("delete")
    d.add_argument("--name", required=True)
    d.add_argument("--home", required=True)
    a = ap.parse_args(argv)

    if a.cmd == "delete":
        AppContainerSandbox(a.name, a.home).delete_profile()
        return 0
    if not command:
        ap.error("missing -- command")
    if a.site:
        import site
        site.addsitedir(a.site)

    rx = list(a.rx)
    exe = command[0] if os.path.isabs(command[0]) else shutil.which(command[0])
    if exe:
        rx.append(os.path.dirname(os.path.realpath(exe)))
    sb = AppContainerSandbox(a.name, a.home, root=a.root, rw=a.rw, rx=rx)
    sb.prepare()

    extra = {}
    if a.forward:
        sys.path.insert(0, HERE)
        from sandbox_forward import serve
        extra["POND_FORWARD"] = serve(a.forward, sb.sid_str, str(os.getpid()))
    return sb.run_inherit(command, env=sb.child_env(extra), cwd=os.getcwd())


if __name__ == "__main__":
    for _s in (sys.stdout, sys.stderr):  # Pond reads UTF-8, also when run_powershell starts this
        _s.reconfigure(encoding="utf-8", errors="replace")
    try:
        sys.exit(main())
    except Exception as e:  # one readable line for the tool result, not a traceback
        print(f"[pond sandbox] could not run the command in the sandbox: {e}", file=sys.stderr)
        sys.exit(1)
