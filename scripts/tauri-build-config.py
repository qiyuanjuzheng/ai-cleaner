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
    bundle_version = version.split("-dev.")[0]
    config = {"version": version, "bundle": {"macOS": {"bundleVersion": bundle_version}}}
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
