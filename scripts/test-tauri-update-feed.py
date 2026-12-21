import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("generate-tauri-update-feed.py")
ASSETS = (
    "AI Cleaner_2.0.1_universal.app.tar.gz",
    "AI Cleaner_2.0.1_x64-setup.exe",
    "AI Cleaner_2.0.1_x64_en-US.msi",
    "AI Cleaner_2.0.1_amd64.AppImage",
)


class UpdateFeedTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.notes = self.root / "notes.md"
        self.notes.write_text("Release notes\n", encoding="utf-8")
        for index, name in enumerate(ASSETS):
            (self.root / name).write_bytes(b"installer")
            (self.root / f"{name}.sig").write_text(f"signed-{index}\n", encoding="utf-8")

    def generate(self):
        return subprocess.run(
            [sys.executable, str(SCRIPT), "v2.0.1", "example/ai-cleaner", str(self.root), str(self.notes)],
            capture_output=True,
            text=True,
        )

    def test_maps_each_platform_and_keeps_windows_installer_types_separate(self):
        result = self.generate()
        self.assertEqual(result.returncode, 0, result.stderr)
        feed = json.loads((self.root / "latest.json").read_text(encoding="utf-8"))
        self.assertEqual(feed["version"], "2.0.1")
        self.assertEqual(feed["notes"], "Release notes")
        platforms = feed["platforms"]
        self.assertEqual(platforms["darwin-aarch64"], platforms["darwin-x86_64"])
        self.assertEqual(platforms["windows-x86_64"], platforms["windows-x86_64-nsis"])
        self.assertEqual(platforms["windows-x86_64-msi"]["signature"], "signed-2")
        self.assertEqual(platforms["linux-x86_64"]["signature"], "signed-3")
        self.assertEqual(
            platforms["darwin-aarch64"]["url"],
            "https://github.com/example/ai-cleaner/releases/download/v2.0.1/"
            "AI%20Cleaner_2.0.1_universal.app.tar.gz",
        )

    def test_refuses_to_generate_feed_if_a_signed_installer_is_missing(self):
        (self.root / f"{ASSETS[2]}.sig").unlink()
        result = self.generate()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(".msi.sig", result.stderr)
        self.assertFalse((self.root / "latest.json").exists())

    def test_dev_tag_writes_latest_dev_json_and_keeps_the_prerelease_version(self):
        dev_assets = [name.replace("2.0.1", "2.0.2-dev.7") for name in ASSETS]
        for old, new in zip(ASSETS, dev_assets):
            (self.root / old).rename(self.root / new)
            (self.root / f"{old}.sig").rename(self.root / f"{new}.sig")
        result = subprocess.run(
            [
                sys.executable,
                str(SCRIPT),
                "v2.0.2-dev.7",
                "example/ai-cleaner",
                str(self.root),
                str(self.notes),
                "--dev-channel",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.root / "latest.json").exists())
        feed = json.loads((self.root / "latest-dev.json").read_text(encoding="utf-8"))
        self.assertEqual(feed["version"], "2.0.2-dev.7")
        self.assertTrue(
            feed["platforms"]["linux-x86_64"]["url"].startswith(
                "https://github.com/example/ai-cleaner/releases/download/v2.0.2-dev.7/"
            )
        )

    def test_rejects_tags_that_are_neither_stable_nor_dev(self):
        for bad in ("v2.0.2-beta.1", "2.0.2", "v2.0.2-dev", "v2.0.2-dev.x"):
            with self.subTest(tag=bad):
                result = subprocess.run(
                    [sys.executable, str(SCRIPT), bad, "example/ai-cleaner", str(self.root), str(self.notes)],
                    capture_output=True,
                    text=True,
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("vX.Y.Z-dev.N", result.stderr)


class BuildConfigTests(unittest.TestCase):
    CONFIG = Path(__file__).with_name("tauri-build-config.py")

    def build(self, tag, *flags, pubkey="dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IHRlc3Qta2V5Cg=="):
        with tempfile.TemporaryDirectory() as scratch:
            out = Path(scratch) / "bundle.json"
            env = {**os.environ, "TAURI_UPDATER_PUBLIC_KEY": pubkey}
            result = subprocess.run(
                [sys.executable, str(self.CONFIG), tag, "example/ai-cleaner", str(out), *flags],
                capture_output=True,
                text=True,
                env=env,
            )
            return result, (json.loads(out.read_text(encoding="utf-8")) if out.exists() else None)

    def test_dev_tag_keeps_prerelease_version_but_numeric_macos_bundle_version(self):
        result, config = self.build("v2.4.1-dev.3", "--release", "--dev-channel")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(config["version"], "2.4.1-dev.3")
        self.assertEqual(config["bundle"]["macOS"]["bundleVersion"], "2.4.1")
        # MSI only accepts a numeric pre-release identifier: the dev number becomes a 4th segment.
        self.assertEqual(config["bundle"]["windows"]["wix"]["version"], "2.4.1.3")
        self.assertEqual(
            config["plugins"]["updater"]["endpoints"],
            ["https://github.com/example/ai-cleaner/releases/download/dev-latest/latest-dev.json"],
        )
        self.assertTrue(config["bundle"]["createUpdaterArtifacts"])

    def test_stable_release_still_targets_latest_json(self):
        result, config = self.build("v2.4.1", "--release")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(config["bundle"]["macOS"]["bundleVersion"], "2.4.1")
        self.assertEqual(
            config["plugins"]["updater"]["endpoints"],
            ["https://github.com/example/ai-cleaner/releases/latest/download/latest.json"],
        )
        # Stable builds must not carry an MSI version override.
        self.assertNotIn("windows", config["bundle"])

    def test_rejects_unsupported_tag_shapes(self):
        for bad in ("v2.0.2-beta.1", "2.0.2", "v2.0.2-dev", "v2.02.0"):
            with self.subTest(tag=bad):
                result, _ = self.build(bad, "--release")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("vX.Y.Z-dev.N", result.stderr)


if __name__ == "__main__":
    unittest.main()
