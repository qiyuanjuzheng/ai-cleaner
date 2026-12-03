#!/usr/bin/env python3
"""Stage the Windows release sidecar, Swift runtime DLLs, and app-local MSVC CRT DLLs for Tauri."""

import argparse
import json
from pathlib import Path
import shutil

from xplat_probe import windows_runtime_closure

REQUIRED_WINDOWS_DLLS = ("swiftcore.dll", "msvcp140.dll", "vcruntime140.dll")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sidecar", type=Path)
    parser.add_argument("--config", type=Path, required=True)
    args = parser.parse_args()
    sidecar = args.sidecar.resolve(strict=True)
    runtime = windows_runtime_closure(sidecar, include_msvc_crt=True)["paths"]
    missing = [dll for dll in REQUIRED_WINDOWS_DLLS if dll not in runtime]
    if missing:
        raise SystemExit(
            f"Missing required Windows runtime DLL(s) from sidecar closure: {', '.join(missing)}. "
            "Check Swift toolchain PATH and Visual Studio VC++ CRT redistributables."
        )

    tauri = Path(__file__).resolve().parents[1] / "apps" / "desktop" / "src-tauri"
    binaries = tauri / "binaries"
    dll_directory = binaries / "swift-runtime"
    if dll_directory.exists():
        shutil.rmtree(dll_directory)
    dll_directory.mkdir(parents=True, exist_ok=True)
    shutil.copy2(sidecar, binaries / "aicleaner-core-x86_64-pc-windows-msvc.exe")
    resources = {}
    for source in runtime.values():
        dll = Path(source)
        shutil.copy2(dll, dll_directory / dll.name)
        resources[f"binaries/swift-runtime/{dll.name}"] = dll.name
    args.config.write_text(json.dumps({"bundle": {"resources": resources}}, indent=2), encoding="utf-8")
    print(f"Staged the Windows sidecar and {len(resources)} runtime DLLs (Swift + MSVC CRT).")


if __name__ == "__main__":
    main()
