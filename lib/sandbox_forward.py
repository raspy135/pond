"""Relays this computer's local model servers into Pond's Windows sandbox (stdlib only).

A sandboxed process can't open a connection to anything on this computer: Windows treats all of the PC's own
addresses as loopback, which AppContainers are cut off from. Opening loopback for the sandbox would open every
local service (MCP servers driving the user's browser, dev servers, ...), so instead only the ports Pond names
are relayed:

  outside (serve, in appcontainer_sandbox.py's runner): a named pipe per port that only this sandbox may open,
      each connection relayed to 127.0.0.1:<port>
  inside (start_client, from sitecustomize.py): a listener on a free loopback port per pipe (loopback within the
      sandbox itself works), and socket connects to 127.0.0.1:<port> / localhost:<port> are sent there, so
      http://127.0.0.1:<port> keeps working unchanged. os.environ["POND_LOCAL_<port>"] holds the inside address
      for clients that don't go through socket.connect (asyncio).
"""
import ctypes
import ctypes.wintypes as wt
import os
import socket
import sys
import threading
import time

_k32 = ctypes.WinDLL("kernel32", use_last_error=True)
_adv = ctypes.WinDLL("advapi32", use_last_error=True)


class OVERLAPPED(ctypes.Structure):
    _fields_ = [("Internal", ctypes.c_size_t), ("InternalHigh", ctypes.c_size_t),
                ("Offset", wt.DWORD), ("OffsetHigh", wt.DWORD), ("hEvent", wt.HANDLE)]


class SECURITY_ATTRIBUTES(ctypes.Structure):
    _fields_ = [("nLength", wt.DWORD), ("lpSecurityDescriptor", ctypes.c_void_p), ("bInheritHandle", wt.BOOL)]


def _fn(dll, name, restype, *argtypes):
    f = getattr(dll, name)
    f.restype = restype
    f.argtypes = list(argtypes)
    return f


CreateNamedPipeW = _fn(_k32, "CreateNamedPipeW", wt.HANDLE, wt.LPCWSTR, wt.DWORD, wt.DWORD, wt.DWORD, wt.DWORD,
                       wt.DWORD, wt.DWORD, ctypes.c_void_p)
ConnectNamedPipe = _fn(_k32, "ConnectNamedPipe", wt.BOOL, wt.HANDLE, ctypes.c_void_p)
CreateFileW = _fn(_k32, "CreateFileW", wt.HANDLE, wt.LPCWSTR, wt.DWORD, wt.DWORD, ctypes.c_void_p, wt.DWORD,
                  wt.DWORD, wt.HANDLE)
WaitNamedPipeW = _fn(_k32, "WaitNamedPipeW", wt.BOOL, wt.LPCWSTR, wt.DWORD)
ReadFile = _fn(_k32, "ReadFile", wt.BOOL, wt.HANDLE, ctypes.c_void_p, wt.DWORD, ctypes.POINTER(wt.DWORD),
               ctypes.c_void_p)
WriteFile = _fn(_k32, "WriteFile", wt.BOOL, wt.HANDLE, ctypes.c_void_p, wt.DWORD, ctypes.POINTER(wt.DWORD),
                ctypes.c_void_p)
GetOverlappedResult = _fn(_k32, "GetOverlappedResult", wt.BOOL, wt.HANDLE, ctypes.c_void_p,
                          ctypes.POINTER(wt.DWORD), wt.BOOL)
CreateEventW = _fn(_k32, "CreateEventW", wt.HANDLE, ctypes.c_void_p, wt.BOOL, wt.BOOL, wt.LPCWSTR)
CancelIoEx = _fn(_k32, "CancelIoEx", wt.BOOL, wt.HANDLE, ctypes.c_void_p)
CloseHandle = _fn(_k32, "CloseHandle", wt.BOOL, wt.HANDLE)
ConvertStringSecurityDescriptorToSecurityDescriptorW = _fn(
    _adv, "ConvertStringSecurityDescriptorToSecurityDescriptorW", wt.BOOL,
    wt.LPCWSTR, wt.DWORD, ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p)

INVALID_HANDLE = ctypes.c_void_p(-1).value
PIPE_ACCESS_DUPLEX = 0x3
FILE_FLAG_OVERLAPPED = 0x40000000
PIPE_REJECT_REMOTE_CLIENTS = 0x8
PIPE_UNLIMITED_INSTANCES = 255
OPEN_EXISTING = 3
ERROR_BROKEN_PIPE = 109
ERROR_PIPE_BUSY = 231
ERROR_PIPE_CONNECTED = 535
ERROR_IO_PENDING = 997
# read/write data + attributes + synchronize: no FILE_CREATE_PIPE_INSTANCE, so the sandbox can't serve the pipe
PIPE_CLIENT_ACCESS = 0x00100183
CLIENT_OPEN_ACCESS = 0x00100083
BUF = 65536


class _Ov:
    def __init__(self):
        self.ov = OVERLAPPED()
        self.ov.hEvent = CreateEventW(None, True, False, None)

    def close(self):
        CloseHandle(self.ov.hEvent)


def _io(fn, h, buf, n, ov) -> int:
    done = wt.DWORD(0)
    if fn(h, buf, n, ctypes.byref(done), ctypes.byref(ov.ov)):
        return done.value
    err = ctypes.get_last_error()
    if err != ERROR_IO_PENDING:
        raise OSError(err, f"pipe I/O failed ({err})")
    if not GetOverlappedResult(h, ctypes.byref(ov.ov), ctypes.byref(done), True):
        err = ctypes.get_last_error()
        raise OSError(err, f"pipe I/O failed ({err})")
    return done.value


def _bridge(h, sock) -> None:
    """Copy bytes both ways between pipe handle h and a socket until both directions end, then close both."""
    closing = threading.Event()

    def pipe_to_sock():
        ov, buf = _Ov(), ctypes.create_string_buffer(BUF)
        try:
            while not closing.is_set():
                n = _io(ReadFile, h, buf, BUF, ov)
                if n:
                    sock.sendall(buf.raw[:n])
        except OSError:
            pass
        finally:
            ov.close()
            try:
                sock.shutdown(socket.SHUT_WR)
            except OSError:
                pass

    def sock_to_pipe():
        ov = _Ov()
        try:
            while True:
                data = sock.recv(BUF)
                if not data:
                    break
                off = 0
                while off < len(data):
                    chunk = ctypes.create_string_buffer(data[off:], len(data) - off)
                    off += _io(WriteFile, h, chunk, len(data) - off, ov)
        except OSError:
            pass
        finally:
            ov.close()

    t1 = threading.Thread(target=pipe_to_sock, daemon=True)
    t2 = threading.Thread(target=sock_to_pipe, daemon=True)
    t1.start()
    t2.start()
    t2.join()
    # The socket side is done (its peer closed): end the pipe side too. A pipe can't be half-closed.
    closing.set()
    deadline = time.monotonic() + 5
    while t1.is_alive() and time.monotonic() < deadline:
        CancelIoEx(h, None)
        t1.join(0.2)
    CloseHandle(h)
    try:
        sock.close()
    except OSError:
        pass


# ---------------------------------------------------------------- outside: the runner

_keep = []  # security descriptors / attributes must outlive the pipes


def serve(ports, sandbox_sid: str, tag: str) -> str:
    """Open one pipe per port, relaying to 127.0.0.1:<port>. Returns POND_FORWARD for the sandbox."""
    sddl = (f"D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;OW)(A;;0x{PIPE_CLIENT_ACCESS:x};;;{sandbox_sid})"
            "S:(ML;;NW;;;LW)")  # Low label: the sandbox runs at Low integrity
    sd = ctypes.c_void_p()
    if not ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, ctypes.byref(sd), None):
        raise ctypes.WinError(ctypes.get_last_error(), "ConvertStringSecurityDescriptorToSecurityDescriptorW")
    sa = SECURITY_ATTRIBUTES(ctypes.sizeof(SECURITY_ATTRIBUTES), sd, False)
    _keep.append((sd, sa))
    spec = []
    for port in dict.fromkeys(int(p) for p in ports):
        name = rf"\\.\pipe\pond-sandbox-{tag}-{port}"
        first = threading.Event()
        threading.Thread(target=_accept_loop, args=(name, port, sa, first), daemon=True).start()
        first.wait(2)  # the first instance exists before the sandboxed process starts
        spec.append(f"{port}={name}")
    return ";".join(spec)


def _accept_loop(name, port, sa, first):
    while True:
        h = CreateNamedPipeW(name, PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED, PIPE_REJECT_REMOTE_CLIENTS,
                             PIPE_UNLIMITED_INSTANCES, BUF, BUF, 0, ctypes.byref(sa))
        first.set()
        if not h or h == INVALID_HANDLE:
            print(f"[pond sandbox] relay for port {port} failed ({ctypes.get_last_error()})", file=sys.stderr)
            return
        ov = _Ov()
        ok = ConnectNamedPipe(h, ctypes.byref(ov.ov))
        err = 0 if ok else ctypes.get_last_error()
        if err == ERROR_IO_PENDING:
            done = wt.DWORD(0)
            err = 0 if GetOverlappedResult(h, ctypes.byref(ov.ov), ctypes.byref(done), True) else ctypes.get_last_error()
        elif err == ERROR_PIPE_CONNECTED:
            err = 0
        ov.close()
        if err:
            CloseHandle(h)
            time.sleep(0.1)
            continue
        threading.Thread(target=_serve_conn, args=(h, port), daemon=True).start()


def _serve_conn(h, port):
    try:
        sock = socket.create_connection(("127.0.0.1", port), timeout=10)
        sock.settimeout(None)
    except OSError:
        CloseHandle(h)
        return
    _bridge(h, sock)


# ---------------------------------------------------------------- inside: sitecustomize

_redirect = {}  # local port -> port of the listener inside the sandbox


def start_client(spec: str) -> None:
    for item in filter(None, spec.split(";")):
        port, name = item.split("=", 1)
        port = int(port)
        srv = socket.socket()
        srv.bind(("127.0.0.1", 0))
        srv.listen(32)
        inner = srv.getsockname()[1]
        _redirect[port] = inner
        os.environ[f"POND_LOCAL_{port}"] = f"127.0.0.1:{inner}"
        threading.Thread(target=_client_accept, args=(srv, name), daemon=True).start()
    if _redirect:
        _patch_socket()


def _client_accept(srv, name):
    while True:
        try:
            c, _ = srv.accept()
        except OSError:
            return
        threading.Thread(target=_client_conn, args=(c, name), daemon=True).start()


def _open_pipe(name):
    for _ in range(100):
        h = CreateFileW(name, CLIENT_OPEN_ACCESS, 0, None, OPEN_EXISTING, FILE_FLAG_OVERLAPPED, None)
        if h and h != INVALID_HANDLE:
            return h
        err = ctypes.get_last_error()
        if err != ERROR_PIPE_BUSY:
            raise OSError(err, f"can't open {name} ({err})")
        WaitNamedPipeW(name, 100)
    raise OSError(ERROR_PIPE_BUSY, f"{name} stayed busy")


def _client_conn(c, name):
    try:
        h = _open_pipe(name)
    except OSError as e:
        print(f"[pond sandbox] local model relay: {e}", file=sys.stderr)
        c.close()
        return
    _bridge(h, c)


def _patch_socket():
    orig_connect = socket.socket.connect
    orig_connect_ex = socket.socket.connect_ex

    def mapped(self, address):
        if isinstance(address, tuple) and len(address) >= 2 and address[1] in _redirect:
            host = str(address[0]).lower()
            if host in ("127.0.0.1", "localhost"):
                return ("127.0.0.1", _redirect[address[1]])
            if host in ("::1", "localhost6"):
                return None  # refuse IPv6 loopback so create_connection moves on to 127.0.0.1
        return address

    def connect(self, address):
        m = mapped(self, address)
        if m is None:
            raise ConnectionRefusedError(10061, "use 127.0.0.1 for Pond's relayed ports")
        return orig_connect(self, m)

    def connect_ex(self, address):
        m = mapped(self, address)
        if m is None:
            return 10061
        return orig_connect_ex(self, m)

    socket.socket.connect = connect
    socket.socket.connect_ex = connect_ex
