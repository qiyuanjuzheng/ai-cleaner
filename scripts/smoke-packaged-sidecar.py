#!/usr/bin/env python3
"""Check JSON-RPC startup and full scan lifecycle using only the runtime shipped with an installer."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading


def _send(proc: subprocess.Popen[str], request_id: int, method: str, params: dict) -> None:
    assert proc.stdin is not None
    proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}) + "\n")
    proc.stdin.flush()


def _read_message(proc: subprocess.Popen[str]) -> dict:
    assert proc.stdout is not None
    line = proc.stdout.readline()
    if not line:
        stderr = proc.stderr.read() if proc.stderr else ""
        code = proc.poll()
        raise SystemExit(f"Sidecar exited prematurely (code={code}): {stderr}")
    return json.loads(line)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sidecar", type=Path)
    parser.add_argument("--expected-version", help="core build version returned by the bundled executable")
    parser.add_argument(
        "--core-stdio",
        action="store_true",
        help="pass --core-stdio to run the packaged desktop binary in headless JSON-RPC mode",
    )
    args = parser.parse_args()
    sidecar = args.sidecar.resolve(strict=True)
    command = [str(sidecar)]
    if args.core_stdio:
        command.append("--core-stdio")
    env = os.environ.copy()
    for key in ("LD_LIBRARY_PATH", "LD_PRELOAD", "DYLD_LIBRARY_PATH", "DYLD_FALLBACK_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES"):
        env.pop(key, None)
    if os.name == "nt":
        # Strip toolchain directories from PATH so the packaged binary must run with only OS
        # system libraries and any app-local DLLs shipped alongside it.
        env["PATH"] = str(Path(os.environ["SystemRoot"]) / "System32")

    with tempfile.TemporaryDirectory(prefix="aicleaner-package-") as sandbox:
        env["AI_CLEANER_HOME"] = sandbox
        env.pop("AI_CLEANER_SYSTEM_TMP", None)
        proc = subprocess.Popen(
            command,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            cwd=sandbox,
            env=env,
        )
        watchdog = threading.Timer(30.0, proc.kill)
        watchdog.daemon = True
        watchdog.start()
        try:
            _send(proc, 1, "core.handshake", {"protocolVersion": "1.0"})
            hello = _read_message(proc)
            result = hello.get("result", {})
            if hello.get("id") != 1 or result.get("protocolVersion") != "1.0":
                raise SystemExit(f"Protocol mismatch from {sidecar}: {hello}")
            if args.expected_version is not None and result.get("coreVersion") != args.expected_version:
                raise SystemExit(f"Expected core version {args.expected_version} from {sidecar}: {hello}")

            _send(proc, 2, "core.ping", {})
            ping = _read_message(proc)
            if ping.get("id") != 2 or "result" not in ping:
                raise SystemExit(f"Unexpected ping reply from {sidecar}: {ping}")

            _send(proc, 3, "scan.start", {})
            scan_id: str | None = None
            completed: dict | None = None
            while completed is None:
                msg = _read_message(proc)
                if msg.get("id") == 3:
                    scan_id = msg.get("result", {}).get("scanId")
                    if not scan_id:
                        raise SystemExit(f"Unexpected scan.start reply from {sidecar}: {msg}")
                elif msg.get("method") == "scan.completed":
                    completed = msg.get("params", {})

            if completed.get("scanId") != scan_id or completed.get("status") != "completed":
                raise SystemExit(f"Unexpected scan.completed notification from {sidecar}: {completed}")

            _send(proc, 4, "core.shutdown", {})
            while True:
                msg = _read_message(proc)
                if msg.get("id") == 4:
                    if "result" not in msg:
                        raise SystemExit(f"Unexpected shutdown reply from {sidecar}: {msg}")
                    break

            proc.wait(timeout=15)
        except Exception:
            proc.kill()
            proc.wait(timeout=5)
            raise
        finally:
            watchdog.cancel()

    if proc.returncode:
        stderr = proc.stderr.read() if proc.stderr else ""
        raise SystemExit(f"{sidecar} exited with {proc.returncode}: {stderr}")
    print(f"{sidecar}: handshake, ping, scan and shutdown passed")


if __name__ == "__main__":
    main()
