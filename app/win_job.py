from __future__ import annotations

import ctypes
import os
import subprocess
import time
from typing import Any

JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
JobObjectExtendedLimitInformation = 9
PROCESS_SET_QUOTA = 0x0100
PROCESS_TERMINATE = 0x0001


if os.name == "nt":
    from ctypes import wintypes

    class _IO_COUNTERS(ctypes.Structure):
        _fields_ = [
            ("ReadOperationCount", ctypes.c_uint64),
            ("WriteOperationCount", ctypes.c_uint64),
            ("OtherOperationCount", ctypes.c_uint64),
            ("ReadTransferCount", ctypes.c_uint64),
            ("WriteTransferCount", ctypes.c_uint64),
            ("OtherTransferCount", ctypes.c_uint64),
        ]

    class _JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
        _fields_ = [
            ("PerProcessUserTimeLimit", ctypes.c_int64),
            ("PerJobUserTimeLimit", ctypes.c_int64),
            ("LimitFlags", wintypes.DWORD),
            ("MinimumWorkingSetSize", ctypes.c_size_t),
            ("MaximumWorkingSetSize", ctypes.c_size_t),
            ("ActiveProcessLimit", wintypes.DWORD),
            ("Affinity", ctypes.c_size_t),
            ("PriorityClass", wintypes.DWORD),
            ("SchedulingClass", wintypes.DWORD),
        ]

    class _JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
        _fields_ = [
            ("BasicLimitInformation", _JOBOBJECT_BASIC_LIMIT_INFORMATION),
            ("IoInfo", _IO_COUNTERS),
            ("ProcessMemoryLimit", ctypes.c_size_t),
            ("JobMemoryLimit", ctypes.c_size_t),
            ("PeakProcessMemoryUsed", ctypes.c_size_t),
            ("PeakJobMemoryUsed", ctypes.c_size_t),
        ]

    class _Accounting(ctypes.Structure):
        _fields_ = [
            ("times", ctypes.c_int64 * 4),
            ("page_faults", wintypes.DWORD),
            ("total", wintypes.DWORD),
            ("active", wintypes.DWORD),
            ("terminated", wintypes.DWORD),
        ]

    _resume = ctypes.WinDLL("ntdll").NtResumeProcess
    _resume.argtypes = [wintypes.HANDLE]
    _resume.restype = wintypes.LONG

    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _kernel32.QueryInformationJobObject.argtypes = [
        wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.c_void_p
    ]
    _kernel32.QueryInformationJobObject.restype = wintypes.BOOL
    _kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    _kernel32.CreateJobObjectW.restype = wintypes.HANDLE
    _kernel32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    _kernel32.SetInformationJobObject.restype = wintypes.BOOL
    _kernel32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    _kernel32.AssignProcessToJobObject.restype = wintypes.BOOL
    _kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    _kernel32.OpenProcess.restype = wintypes.HANDLE
    _kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    _kernel32.CloseHandle.restype = wintypes.BOOL


class WindowsJobObject:
    """
    Windows Job Object configured with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.
    Every child process (and its grandchildren, e.g. cmd -> node -> codex) assigned to this job
    is killed automatically by Windows if the SplitDeck server exits, crashes, or is hard-killed.
    """

    def __init__(self) -> None:
        self._handle: Any = None
        if os.name != "nt":
            return
        h = _kernel32.CreateJobObjectW(None, None)
        if not h:
            return
        info = _JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        ok = _kernel32.SetInformationJobObject(
            h,
            JobObjectExtendedLimitInformation,
            ctypes.byref(info),
            ctypes.sizeof(info),
        )
        if not ok:
            _kernel32.CloseHandle(h)
            return
        self._handle = h

    @property
    def active(self) -> bool:
        return bool(self._handle)

    def assign_pid(self, pid: int) -> bool:
        if os.name != "nt" or not self._handle or not pid:
            return False
        ph = _kernel32.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, False, int(pid))
        if not ph:
            return False
        try:
            return bool(_kernel32.AssignProcessToJobObject(self._handle, ph))
        finally:
            _kernel32.CloseHandle(ph)

    def assign_process(self, proc: subprocess.Popen[Any]) -> bool:
        if os.name != "nt" or not self._handle:
            return False
        pid = getattr(proc, "pid", None)
        if not pid:
            return False
        return self.assign_pid(int(pid))

    def wait_empty(self) -> None:
        # A failed query is never proof that the tree is empty.
        info = _Accounting()
        while True:
            ok = _kernel32.QueryInformationJobObject(
                self._handle, 1, ctypes.byref(info), ctypes.sizeof(info), None
            )
            if ok and info.active == 0:
                return
            time.sleep(.025)

    def close(self) -> None:
        if os.name == "nt" and self._handle:
            handle = self._handle
            self._handle = None
            _kernel32.CloseHandle(handle)


class TurnTree:
    """Two nested jobs: close the inner job to kill, observe the outer until empty."""

    def __init__(self):
        self.monitor = WindowsJobObject()
        self.job = WindowsJobObject()

    def join_and_resume(self, proc):
        try:
            if not self.monitor.assign_process(proc) or not self.job.assign_process(proc):
                raise RuntimeError("Could not join the Windows job. Turn blocked before startup.")
            # Popen closes the primary thread handle, but retains the process handle.
            if _resume(int(proc._handle)) != 0:
                raise RuntimeError("Could not resume the Windows job. Turn blocked.")
        except BaseException:
            proc.kill()  # Still suspended, so no descendants or prompt delivery.
            proc.wait()
            raise

    def stop(self):
        self.job.close()

    def finish(self):
        self.stop()
        if self.monitor.active:
            self.monitor.wait_empty()
            self.monitor.close()


def reap_process_tree(proc: subprocess.Popen[Any] | None) -> None:
    """Cleanly stops a subprocess and its Windows child tree (e.g. .cmd wrapper -> node -> binary)."""
    if proc is None:
        return
    if os.name == "nt" and getattr(proc, "pid", None) and proc.poll() is None:
        try:
            subprocess.run(
                ["taskkill.exe", "/PID", str(proc.pid), "/T", "/F"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
        except (OSError, subprocess.TimeoutExpired):
            pass
    try:
        if proc.stdin:
            proc.stdin.close()
    except Exception:
        pass
    try:
        if proc.poll() is None:
            proc.terminate()
            proc.wait(timeout=2)
    except Exception:
        try:
            proc.kill()
            proc.wait(timeout=2)
        except Exception:
            pass
