#!/usr/bin/env python3
"""Write the version and optional updater settings for a Tauri bundle build."""

import argparse
import json
import os
from pathlib import Path
import re


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("tag")
    parser.add_argument("repository")
    parser.add_argument("output", type=Path)
    parser.add_argument("--release", action="store_true")
    parser.add_argument(
        "--dev-channel",
        action="store_true",
        help="point the updater at the dev pre-release channel instead of the stable latest.json",
    )
    args = parser.parse_args()
    if not is_supported_tag(args.tag):
        parser.error("expected a release tag in vX.Y.Z or vX.Y.Z-dev.N format")
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", args.repository):
        parser.error("expected a GitHub repository in owner/name format")
    version = args.tag[1:]
    # macOS CFBundleVersion must be numeric (up to three integers): 2.4.1-dev.3 -> 2.4.1
    core_version, dev_number = split_dev_version(version)
    config = {"version": version, "bundle": {"macOS": {"bundleVersion": core_version}}}
    if dev_number is not None:
        # MSI (WiX) only accepts a numeric pre-release identifier, so it cannot use 2.4.1-dev.125.
        # Keep the SemVer version everywhere else (NSIS, updater, macOS, Linux) and give the
        # MSI a numeric 4th segment instead: 2.4.1-dev.125 -> 2.4.1.125.
        config["bundle"]["windows"] = {"wix": {"version": f"{core_version}.{dev_number}"}}
    pubkey = os.environ.get("TAURI_UPDATER_PUBLIC_KEY", "").strip()
    if args.release and not pubkey:
        parser.error("configure TAURI_UPDATER_PUBLIC_KEY in repository variables")
    if pubkey:
        config["bundle"]["createUpdaterArtifacts"] = True
        updater = {"pubkey": pubkey, "requireSignedVersion": True}
        if args.release:
            updater["endpoints"] = [f"https://github.com/{args.repository}/releases/latest/download/latest.json"]
        if args.dev_channel:
            # Pre-releases are not served by releases/latest/download; use the moving dev-latest tag.
            updater["endpoints"] = [f"https://github.com/{args.repository}/releases/download/dev-latest/latest-dev.json"]
        config["plugins"] = {"updater": updater}
    args.output.write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")


def split_dev_version(version: str) -> tuple[str, int | None]:
    """Split '2.4.1-dev.125' into ('2.4.1', 125); a stable version yields (version, None)."""
    match = re.fullmatch(r"((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:-dev\.(\d+))?", version)
    if match is None:
        raise ValueError(f"unsupported version: {version}")
    core, dev_number = match.groups()
    return core, (int(dev_number) if dev_number is not None else None)


def is_supported_tag(tag: str) -> bool:
    """Accept stable release tags (vX.Y.Z) and dev pre-release tags (vX.Y.Z-dev.N)."""
    return (
        re.fullmatch(
            r"v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-dev\.\d+)?",
            tag,
        )
        is not None
    )


if __name__ == "__main__":
    main()
