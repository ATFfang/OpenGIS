"""Process observation helpers for T1 (spawn timings + peak RSS)."""

from __future__ import annotations

import os
import shutil
import subprocess
import threading
import time
from typing import Any

_ORIGINAL_POPEN = subprocess.Popen
_ACTIVE: "ProcessRecorder | None" = None
_PATCHED = False


def _classify(args: Any) -> str:
    text = " ".join(str(a) for a in args) if isinstance(args, (list, tuple)) else str(args)
    if "mapHost.ts" in text:
        return "map-host"
    if "electron/agent/pi.ts" in text or "agent/pi.ts" in text:
        return "pi-runtime"
    if "subprocess_runner" in text:
        return "python-child"
    if "vite-node" in text:
        return "vite-node"
    return "other"


class _RecordingPopen(_ORIGINAL_POPEN):
    def __init__(self, args, *a: Any, **kw: Any):
        recorder = _ACTIVE
        started = time.monotonic()
        super().__init__(args, *a, **kw)
        if recorder is not None:
            try:
                recorder.record(args, self, started)
            except Exception:
                pass


def install_popen_recorder() -> None:
    global _PATCHED
    if _PATCHED:
        return
    subprocess.Popen = _RecordingPopen  # type: ignore[assignment]
    _PATCHED = True


class ProcessRecorder:
    """Records every subprocess spawned while active (main thread only starts)."""

    def __init__(self) -> None:
        self.spawns: list[dict[str, Any]] = []
        self.peak_rss_mb = 0.0
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._t0 = time.monotonic()

    def __enter__(self) -> "ProcessRecorder":
        global _ACTIVE
        _ACTIVE = self
        self._t0 = time.monotonic()
        self._thread = threading.Thread(target=self._sample, name="bench-rss", daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *exc: Any) -> None:
        global _ACTIVE
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=2)
        _ACTIVE = None

    def record(self, args: Any, proc: Any, started: float | None = None) -> None:
        entry = {
            "t": (started if started is not None else time.monotonic()) - self._t0,
            "kind": _classify(args),
            "pid": getattr(proc, "pid", None),
            "argv0": str(args[0]) if isinstance(args, (list, tuple)) and args else "",
        }
        with self._lock:
            self.spawns.append(entry)

    def _sample(self) -> None:
        ps = shutil.which("ps")
        while not self._stop.wait(0.15):
            if not ps:
                continue
            with self._lock:
                pids = {s["pid"] for s in self.spawns if s.get("pid")}
            if not pids:
                continue
            try:
                out = _ORIGINAL_POPEN(
                    [ps, "-o", "rss=", "-p", ",".join(str(p) for p in pids)],
                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
                ).communicate(timeout=1)[0]
            except Exception:
                continue
            total_kb = 0
            for line in (out or "").splitlines():
                line = line.strip()
                if line.isdigit():
                    total_kb += int(line)
            self.peak_rss_mb = max(self.peak_rss_mb, total_kb / 1024.0)

    def summary(self) -> dict[str, Any]:
        with self._lock:
            spawns = list(self.spawns)
        pi = [s for s in spawns if s["kind"] == "pi-runtime"]
        py = [s for s in spawns if s["kind"] == "python-child"]
        return {
            "spawns": len(spawns),
            "piSpawns": len(pi),
            "pythonChildSpawns": len(py),
            "firstPiSpawnMs": round(pi[0]["t"] * 1000, 3) if pi else None,
            "firstPythonSpawnMs": round(py[0]["t"] * 1000, 3) if py else None,
            "peakRssMb": round(self.peak_rss_mb, 2) if self.peak_rss_mb else None,
            "kinds": {
                kind: sum(1 for s in spawns if s["kind"] == kind)
                for kind in sorted({s["kind"] for s in spawns})
            },
        }


__all__ = ["ProcessRecorder", "install_popen_recorder", "os"]
