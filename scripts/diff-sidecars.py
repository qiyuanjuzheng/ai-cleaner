#!/usr/bin/env python3
"""Shadow differential harness comparing Swift and Rust `aicleaner-core` sidecar binaries.

Runs identical JSON-RPC 2.0 request sequences against both binaries inside isolated
sandboxes, normalizes volatile fields (scanId, timestamps, sandbox path), and fails
with a structured diff on any behavioral divergence.
"""

from __future__ import annotations

import argparse
import difflib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
from typing import Any


class SidecarProcess:
    def __init__(self, binary: Path, sandbox: Path, timeout_sec: float = 30.0) -> None:
        self.binary = binary
        self.sandbox = sandbox
        env = os.environ.copy()
        env["AI_CLEANER_HOME"] = str(sandbox)
        env["AI_CLEANER_SYSTEM_TMP"] = str(sandbox / ".system-tmp")
        (sandbox / ".system-tmp").mkdir(parents=True, exist_ok=True)
        self.proc = subprocess.Popen(
            [str(binary)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            cwd=str(sandbox),
            env=env,
        )
        self._watchdog = threading.Timer(timeout_sec, self.proc.kill)
        self._watchdog.daemon = True
        self._watchdog.start()

    def send_raw(self, raw_line: str) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write(raw_line + "\n")
        self.proc.stdin.flush()

    def send_rpc(self, req_id: int, method: str, params: dict[str, Any] | None = None) -> None:
        payload: dict[str, Any] = {"jsonrpc": "2.0", "id": req_id, "method": method}
        if params is not None:
            payload["params"] = params
        self.send_raw(json.dumps(payload, separators=(",", ":")))

    def read_message(self) -> Any:
        assert self.proc.stdout is not None
        line = self.proc.stdout.readline()
        if not line:
            stderr = self.proc.stderr.read() if self.proc.stderr else ""
            code = self.proc.poll()
            raise RuntimeError(f"{self.binary} exited prematurely (code={code}): {stderr}")
        return json.loads(line)

    def read_until_id(self, req_id: int) -> tuple[Any, list[Any]]:
        notifications: list[Any] = []
        while True:
            msg = self.read_message()
            if isinstance(msg, dict) and msg.get("id") == req_id:
                return msg, notifications
            notifications.append(msg)

    def read_until_notification(self, method: str) -> tuple[Any, list[Any]]:
        others: list[Any] = []
        while True:
            msg = self.read_message()
            if isinstance(msg, dict) and msg.get("method") == method:
                return msg, others
            others.append(msg)

    def close(self) -> int:
        try:
            if self.proc.stdin:
                self.proc.stdin.close()
            return self.proc.wait(timeout=10)
        except Exception:
            self.proc.kill()
            return self.proc.wait(timeout=5)
        finally:
            self._watchdog.cancel()


def _map_path_hash(raw: str, hash_map: dict[str, str]) -> str:
    if len(raw) == 64 and all(c in "0123456789abcdef" for c in raw):
        if raw not in hash_map:
            hash_map[raw] = f"<PATH_HASH_{len(hash_map)}>"
        return hash_map[raw]
    return raw


def normalize_value(
    value: Any,
    *,
    sandbox_str: str,
    scan_id: str | None = None,
    hash_map: dict[str, str] | None = None,
) -> Any:
    if hash_map is None:
        hash_map = {}
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for k, v in sorted(value.items()):
            if k in ("scannedAt", "modifiedAt", "lastModifiedAt", "createdAt", "completedAt", "timestamp", "generatedAt") and isinstance(v, str):
                out[k] = "<TIMESTAMP>"
            elif k in ("volumeId", "fileId", "fileIdHigh") and isinstance(v, int):
                out[k] = "<INODE>"
            elif k in ("sourceId", "entryId", "groupId", "keptEntityId") and isinstance(v, str):
                out[k] = _map_path_hash(v, hash_map)
            elif k in ("entityIds", "removableEntityIds") and isinstance(v, list):
                out[k] = [
                    _map_path_hash(item, hash_map) if isinstance(item, str) else item
                    for item in v
                ]
            elif k == "scanId" and isinstance(v, str):
                out[k] = "<SCAN_ID>"
            elif k == "snapshotID" and isinstance(v, str):
                out[k] = "<SNAPSHOT_ID>"
            elif k == "confirmationToken" and isinstance(v, str):
                out[k] = "<TOKEN>"
            else:
                out[k] = normalize_value(v, sandbox_str=sandbox_str, scan_id=scan_id, hash_map=hash_map)
        return out
    if isinstance(value, list):
        return [normalize_value(item, sandbox_str=sandbox_str, scan_id=scan_id, hash_map=hash_map) for item in value]
    if isinstance(value, str):
        normalized = value.replace(sandbox_str, "<SANDBOX>")
        if sandbox_str.startswith("/private/"):
            normalized = normalized.replace(sandbox_str[len("/private"):], "<SANDBOX>")
        if scan_id:
            normalized = normalized.replace(scan_id, "<SCAN_ID>")
        return normalized
    return value


def format_diff(label: str, swift_obj: Any, rust_obj: Any) -> str:
    swift_txt = json.dumps(swift_obj, ensure_ascii=False, indent=2, sort_keys=True).splitlines()
    rust_txt = json.dumps(rust_obj, ensure_ascii=False, indent=2, sort_keys=True).splitlines()
    diff = difflib.unified_diff(
        swift_txt,
        rust_txt,
        fromfile=f"swift/{label}",
        tofile=f"rust/{label}",
        lineterm="",
    )
    return "\n".join(diff)


def compare_step(
    label: str,
    swift_raw: Any,
    rust_raw: Any,
    *,
    swift_sandbox: str,
    rust_sandbox: str,
    swift_scan_id: str | None = None,
    rust_scan_id: str | None = None,
) -> str | None:
    s_norm = normalize_value(swift_raw, sandbox_str=swift_sandbox, scan_id=swift_scan_id)
    r_norm = normalize_value(rust_raw, sandbox_str=rust_sandbox, scan_id=rust_scan_id)
    if s_norm != r_norm:
        return format_diff(label, s_norm, r_norm)
    return None


def run_profile(
    swift_bin: Path,
    rust_bin: Path,
    profile: str,
    fixture_dir: Path | None,
) -> list[tuple[str, str]]:
    failures: list[tuple[str, str]] = []
    with tempfile.TemporaryDirectory(prefix="aicleaner-diff-swift-") as s_dir, tempfile.TemporaryDirectory(
        prefix="aicleaner-diff-rust-"
    ) as r_dir:
        s_sandbox = Path(s_dir).resolve()
        r_sandbox = Path(r_dir).resolve()
        if fixture_dir is not None:
            for target in (s_sandbox, r_sandbox):
                shutil.copytree(fixture_dir, target, symlinks=True, dirs_exist_ok=True)

        swift_proc = SidecarProcess(swift_bin, s_sandbox)
        rust_proc = SidecarProcess(rust_bin, r_sandbox)
        try:
            raw_cases: list[tuple[str, str]] = [
                ("parse-error", "{not-valid-json"),
                ("empty-batch", "[]"),
                ("pre-handshake-ping", '{"jsonrpc":"2.0","id":1,"method":"core.ping"}'),
                (
                    "handshake-unknown-field",
                    '{"jsonrpc":"2.0","id":2,"method":"core.handshake","params":{"protocolVersion":"1.0","unknown":true}}',
                ),
                (
                    "handshake-bad-version",
                    '{"jsonrpc":"2.0","id":3,"method":"core.handshake","params":{"protocolVersion":"2.0"}}',
                ),
                (
                    "handshake-ok",
                    '{"jsonrpc":"2.0","id":4,"method":"core.handshake","params":{"protocolVersion":"1.0","clientVersion":"2.0.0","locale":"zh-Hans"}}',
                ),
                ("ping-ok", '{"jsonrpc":"2.0","id":5,"method":"core.ping"}'),
                ("method-not-found", '{"jsonrpc":"2.0","id":6,"method":"unknown.method"}'),
                (
                    "batch-ping",
                    '[{"jsonrpc":"2.0","id":7,"method":"core.ping"},{"jsonrpc":"2.0","id":8,"method":"core.ping"}]',
                ),
            ]

            for label, payload in raw_cases:
                swift_proc.send_raw(payload)
                rust_proc.send_raw(payload)
                s_reply = swift_proc.read_message()
                r_reply = rust_proc.read_message()
                diff = compare_step(
                    label,
                    s_reply,
                    r_reply,
                    swift_sandbox=str(s_sandbox),
                    rust_sandbox=str(r_sandbox),
                )
                if diff:
                    failures.append((label, diff))

            if profile == "scan":
                swift_proc.send_rpc(100, "scan.start", {})
                rust_proc.send_rpc(100, "scan.start", {})
                s_start, _ = swift_proc.read_until_id(100)
                r_start, _ = rust_proc.read_until_id(100)
                s_scan_id = (s_start.get("result") or {}).get("scanId")
                r_scan_id = (r_start.get("result") or {}).get("scanId")
                s_done, _ = swift_proc.read_until_notification("scan.completed")
                r_done, _ = rust_proc.read_until_notification("scan.completed")
                diff = compare_step(
                    "scan.completed",
                    s_done,
                    r_done,
                    swift_sandbox=str(s_sandbox),
                    rust_sandbox=str(r_sandbox),
                    swift_scan_id=s_scan_id,
                    rust_scan_id=r_scan_id,
                )
                if diff:
                    failures.append(("scan.completed", diff))

                for req_id, method, make_params in [
                    (101, "report.summary", lambda sid: {"scanId": sid}),
                    (102, "clients.list", lambda sid: {"scanId": sid}),
                    (
                        103,
                        "items.query",
                        lambda sid: {
                            "scanId": sid,
                            "sort": "sizeDesc",
                            "filter": {"age": "all"},
                            "offset": 0,
                            "limit": 200,
                        },
                    ),
                    (104, "settings.get", lambda _: {}),
                    (105, "plugins.list", lambda _: {}),
                    (106, "projects.list", lambda sid: {"scanId": sid}),
                    (107, "projectSpace.list", lambda sid: {"scanId": sid}),
                    (108, "excluded.list", lambda _: {}),
                    (109, "history.list", lambda _: {}),
                    (110, "repoRoots.list", lambda _: {}),
                    (111, "settings.set", lambda _: {"themeId": "kiroween", "language": "en"}),
                    (112, "settings.get", lambda _: {}),
                    (113, "plugins.reload", lambda _: {}),
                    (114, "uninstall.preview", lambda _: {"clientId": "cursor", "includeUserData": False}),
                    (115, "devCache.scan", lambda _: {"forceRefresh": True}),
                    (116, "inventory.list", lambda _: {}),
                ]:
                    swift_proc.send_rpc(req_id, method, make_params(s_scan_id))
                    rust_proc.send_rpc(req_id, method, make_params(r_scan_id))
                    s_rep, _ = swift_proc.read_until_id(req_id)
                    r_rep, _ = rust_proc.read_until_id(req_id)
                    diff = compare_step(
                        method,
                        s_rep,
                        r_rep,
                        swift_sandbox=str(s_sandbox),
                        rust_sandbox=str(r_sandbox),
                        swift_scan_id=s_scan_id,
                        rust_scan_id=r_scan_id,
                    )
                    if diff:
                        failures.append((method, diff))

            swift_proc.send_rpc(999, "core.shutdown", {})
            rust_proc.send_rpc(999, "core.shutdown", {})
            s_bye, _ = swift_proc.read_until_id(999)
            r_bye, _ = rust_proc.read_until_id(999)
            diff = compare_step(
                "shutdown",
                s_bye,
                r_bye,
                swift_sandbox=str(s_sandbox),
                rust_sandbox=str(r_sandbox),
            )
            if diff:
                failures.append(("shutdown", diff))
        finally:
            s_code = swift_proc.close()
            r_code = rust_proc.close()
            if s_code != 0 or r_code != 0:
                failures.append(("exit-code", f"swift exit={s_code}, rust exit={r_code}"))

    return failures


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--swift", type=Path, required=True, help="Path to Swift aicleaner-core binary")
    parser.add_argument("--rust", type=Path, required=True, help="Path to Rust aicleaner-core binary")
    parser.add_argument(
        "--profile",
        choices=("phase0", "scan"),
        default="phase0",
        help="Comparison profile to run (default: phase0)",
    )
    parser.add_argument(
        "--fixture-dir",
        type=Path,
        default=None,
        help="Optional directory tree copied into both sandboxes before launching",
    )
    args = parser.parse_args()

    swift_bin = args.swift.resolve(strict=True)
    rust_bin = args.rust.resolve(strict=True)
    fixture_dir = args.fixture_dir.resolve(strict=True) if args.fixture_dir else None

    failures = run_profile(swift_bin, rust_bin, args.profile, fixture_dir)
    if failures:
        print(f"FAIL: {len(failures)} divergence(s) detected in profile '{args.profile}':", file=sys.stderr)
        for label, diff in failures:
            print(f"\n--- {label} ---\n{diff}", file=sys.stderr)
        return 1

    print(f"OK: Swift and Rust sidecars matched across all '{args.profile}' cases.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
