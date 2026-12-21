import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from jsonschema import Draft202012Validator

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPT = REPO_ROOT / "scripts" / "validate-client-pack.py"
REGISTRY_SCHEMA = REPO_ROOT / "protocol" / "registry-v1.schema.json"

PNG_1X1 = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc`\x00\x00"
    b"\x00\x02\x00\x01\xe2!\xbc3\x00\x00\x00\x00IEND\xaeB`\x82"
)


def make_valid_client_manifest(
    plugin_id: str = "acme-ai",
    *,
    with_uninstall: bool = False,
) -> dict:
    macos_entry: dict = {
        "rules": [
            {
                "id": f"{plugin_id}-cache",
                "displayName": "缓存",
                "path": "{caches}/AcmeAI",
                "category": "cache",
                "mode": "directory",
                "explanation": "可重建缓存。",
            }
        ]
    }
    if with_uninstall:
        macos_entry["uninstall"] = {
            "residues": [
                {
                    "id": f"{plugin_id}-residue",
                    "displayName": "Acme 残留目录",
                    "path": "{appSupport}/AcmeAI",
                }
            ]
        }
    return {
        "schemaVersion": "1.0",
        "id": plugin_id,
        "kind": "client",
        "version": "1.0.0",
        "minCoreVersion": "2.0.0",
        "name": "Acme AI",
        "author": "acme-dev",
        "homepage": "https://acme.example.com",
        "description": "Acme AI 缓存",
        "protectedSummary": "已保护登录凭据",
        "symbolName": "sparkles",
        "accentColor": "#5B6CFF",
        "platforms": {
            "macos": macos_entry,
        },
    }


class ValidateClientPackTests(unittest.TestCase):
    def run_validator(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(SCRIPT), *args],
            capture_output=True,
            text=True,
            check=False,
        )

    def test_valid_single_pack_and_registry_generation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            plugins_root = Path(tmp) / "plugins"
            pack = plugins_root / "acme-ai"
            (pack / "i18n").mkdir(parents=True)
            logo_bytes = PNG_1X1
            en_text = json.dumps(
                {
                    "name": "Acme AI",
                    "description": "Acme AI sessions and cache",
                    "protectedSummary": "Protects credentials",
                    "rules": {
                        "acme-ai-cache": {
                            "displayName": "Cache",
                            "explanation": "Rebuildable cache.",
                        }
                    },
                    "installEntries": {
                        "acme-ai-residue": "Acme Residue Directory",
                    },
                }
            )
            manifest_text = json.dumps(make_valid_client_manifest("acme-ai", with_uninstall=True))
            (pack / "logo.png").write_bytes(logo_bytes)
            (pack / "i18n" / "en.json").write_text(en_text, encoding="utf-8")
            (pack / "manifest.json").write_text(manifest_text, encoding="utf-8")

            # Single pack validation
            single_proc = self.run_validator(str(pack))
            self.assertEqual(single_proc.returncode, 0, single_proc.stderr + single_proc.stdout)

            # Plugins root + --build-registry
            registry_out = Path(tmp) / "registry.json"
            base_url = "https://raw.githubusercontent.com/qiyuanjuzheng/ai-cleaner-plugins/main/plugins/"
            proc = self.run_validator(
                str(plugins_root),
                "--build-registry",
                str(registry_out),
                "--base-url",
                base_url,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)

            registry = json.loads(registry_out.read_text(encoding="utf-8"))
            schema = json.loads(REGISTRY_SCHEMA.read_text(encoding="utf-8"))
            Draft202012Validator(schema).validate(registry)

            self.assertEqual(registry["registryVersion"], "1.0")
            self.assertEqual(registry["baseUrl"], base_url)
            self.assertEqual(len(registry["plugins"]), 1)
            entry = registry["plugins"][0]
            self.assertEqual(entry["id"], "acme-ai")
            self.assertEqual(entry["platforms"], ["macos"])
            self.assertTrue(entry["hasUninstall"])
            self.assertEqual(entry["descriptionEn"], "Acme AI sessions and cache")
            self.assertIn("manifest.json", entry["files"])
            self.assertIn("logo.png", entry["files"])
            self.assertIn("i18n/en.json", entry["files"])
            self.assertEqual(len(entry["files"]["manifest.json"]["sha256"]), 64)
            self.assertEqual(entry["files"]["manifest.json"]["bytes"], len(manifest_text.encode("utf-8")))
            self.assertEqual(entry["files"]["logo.png"]["bytes"], len(logo_bytes))

    def test_rejects_disallowed_files_and_svg_logo(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pack = Path(tmp) / "acme-ai"
            pack.mkdir()
            (pack / "logo.svg").write_text("<svg></svg>", encoding="utf-8")
            (pack / "manifest.json").write_text(
                json.dumps(make_valid_client_manifest("acme-ai")),
                encoding="utf-8",
            )
            proc = self.run_validator(str(pack))
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("disallowed file", (proc.stderr + proc.stdout).lower())

            # Extra nested file in allowed dir or extra dir
            (pack / "logo.svg").unlink()
            (pack / "notes.txt").write_text("extra", encoding="utf-8")
            proc_extra = self.run_validator(str(pack))
            self.assertNotEqual(proc_extra.returncode, 0)
            self.assertIn("disallowed file", (proc_extra.stderr + proc_extra.stdout).lower())

    def test_rejects_symlinks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            outside = Path(tmp) / "outside.png"
            outside.write_bytes(PNG_1X1)
            pack = Path(tmp) / "acme-ai"
            pack.mkdir()
            (pack / "manifest.json").write_text(
                json.dumps(make_valid_client_manifest("acme-ai")),
                encoding="utf-8",
            )
            (pack / "logo.png").symlink_to(outside)
            proc = self.run_validator(str(pack))
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("symlink", (proc.stderr + proc.stdout).lower())

    def test_rejects_oversized_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pack = Path(tmp) / "acme-ai"
            pack.mkdir()
            (pack / "manifest.json").write_text(
                json.dumps(make_valid_client_manifest("acme-ai")),
                encoding="utf-8",
            )
            # PNG > 128 KB
            (pack / "logo.png").write_bytes(PNG_1X1 + b"\x00" * (128 * 1024 + 1))
            proc_png = self.run_validator(str(pack))
            self.assertNotEqual(proc_png.returncode, 0)
            self.assertIn("size", (proc_png.stderr + proc_png.stdout).lower())

            # manifest.json > 256 KB
            (pack / "logo.png").unlink()
            big_manifest = make_valid_client_manifest("acme-ai")
            big_manifest["platforms"]["macos"]["rules"][0]["explanation"] = "a" * (256 * 1024)
            (pack / "manifest.json").write_text(json.dumps(big_manifest), encoding="utf-8")
            proc_manifest = self.run_validator(str(pack))
            self.assertNotEqual(proc_manifest.returncode, 0)
            self.assertIn("size", (proc_manifest.stderr + proc_manifest.stdout).lower())

    def test_rejects_builtin_id_collision(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pack = Path(tmp) / "codex"
            pack.mkdir()
            (pack / "manifest.json").write_text(
                json.dumps(make_valid_client_manifest("codex")),
                encoding="utf-8",
            )
            proc = self.run_validator(str(pack))
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("built-in", (proc.stderr + proc.stdout).lower())

    def test_rejects_invalid_png_magic_and_extension_with_uninstall(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pack = Path(tmp) / "codex-extra"
            pack.mkdir()
            (pack / "logo.png").write_bytes(b"NOT_A_PNG")
            (pack / "manifest.json").write_text(
                json.dumps(
                    {
                        "schemaVersion": "1.0",
                        "id": "codex-extra",
                        "kind": "extension",
                        "extendsClientId": "codex",
                        "version": "1.0.0",
                        "minCoreVersion": "2.0.0",
                        "name": "Codex Extra",
                        "description": "Extra",
                        "platforms": {
                            "macos": {
                                "rules": [
                                    {
                                        "id": "codex-extra-cache",
                                        "displayName": "Extra Cache",
                                        "path": "{caches}/CodexExtra",
                                        "category": "cache",
                                        "mode": "directory",
                                        "explanation": "Extra cache",
                                    }
                                ],
                                "uninstall": {
                                    "residues": [
                                        {
                                            "id": "bad",
                                            "displayName": "Bad",
                                            "path": "{caches}/Bad",
                                        }
                                    ]
                                },
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            proc = self.run_validator(str(pack))
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("png", (proc.stderr + proc.stdout).lower())

            # Fix PNG, still fail because extension has uninstall
            (pack / "logo.png").write_bytes(PNG_1X1)
            proc_ext = self.run_validator(str(pack))
            self.assertNotEqual(proc_ext.returncode, 0)
            self.assertIn("uninstall", (proc_ext.stderr + proc_ext.stdout).lower())

    def test_rejects_windows_reserved_device_names(self) -> None:
        for reserved in ("con", "nul", "com1", "lpt9"):
            with self.subTest(reserved=reserved):
                with tempfile.TemporaryDirectory() as tmp:
                    pack = Path(tmp) / reserved
                    pack.mkdir()
                    (pack / "manifest.json").write_text(
                        json.dumps(make_valid_client_manifest(reserved)),
                        encoding="utf-8",
                    )
                    proc = self.run_validator(str(pack))
                    self.assertNotEqual(proc.returncode, 0)
                    self.assertIn("reserved", (proc.stderr + proc.stdout).lower())

    def test_rejects_duplicate_rule_ids_per_platform_and_invalid_i18n(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pack = Path(tmp) / "acme-ai"
            (pack / "i18n").mkdir(parents=True)
            manifest = make_valid_client_manifest("acme-ai")
            manifest["platforms"]["macos"]["rules"].append(
                {
                    "id": "acme-ai-cache",
                    "displayName": "Duplicate",
                    "path": "{caches}/AcmeAIDup",
                    "category": "cache",
                    "mode": "directory",
                    "explanation": "Duplicate rule id",
                }
            )
            (pack / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            proc_dup = self.run_validator(str(pack))
            self.assertNotEqual(proc_dup.returncode, 0)
            self.assertIn("duplicate", (proc_dup.stderr + proc_dup.stdout).lower())

            # Fix duplicate rule id, break i18n/en.json
            manifest["platforms"]["macos"]["rules"].pop()
            (pack / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            (pack / "i18n" / "en.json").write_text(json.dumps({"rules": "not-a-dict"}), encoding="utf-8")
            proc_i18n = self.run_validator(str(pack))
            self.assertNotEqual(proc_i18n.returncode, 0)
            self.assertIn("i18n", (proc_i18n.stderr + proc_i18n.stdout).lower())

    def test_valid_extension_and_electron_template_and_edge_rejections(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            # Valid extension with electronCache template
            ext_pack = Path(tmp) / "codex-extra"
            ext_pack.mkdir()
            (ext_pack / "manifest.json").write_text(
                json.dumps(
                    {
                        "schemaVersion": "1.0",
                        "id": "codex-extra",
                        "kind": "extension",
                        "extendsClientId": "codex",
                        "version": "1.0.0",
                        "minCoreVersion": "2.0.0",
                        "name": "Codex Extra",
                        "description": "Extra caches",
                        "platforms": {
                            "macos": {
                                "rules": [
                                    {
                                        "use": "electronCache",
                                        "with": {
                                            "prefix": "codex-extra",
                                            "root": "{appSupport}/CodexExtra",
                                        },
                                    }
                                ]
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            proc_ok = self.run_validator(str(ext_pack))
            self.assertEqual(proc_ok.returncode, 0, proc_ok.stderr + proc_ok.stdout)

            # Directory name mismatch
            bad_dir = Path(tmp) / "wrong-dir-name"
            bad_dir.mkdir()
            (bad_dir / "manifest.json").write_text(
                json.dumps(make_valid_client_manifest("acme-ai")),
                encoding="utf-8",
            )
            proc_dir = self.run_validator(str(bad_dir))
            self.assertNotEqual(proc_dir.returncode, 0)
            self.assertIn("directory name", (proc_dir.stderr + proc_dir.stdout).lower())

            # Client missing protectedSummary
            no_prot_dir = Path(tmp) / "acme-ai"
            no_prot_dir.mkdir()
            no_prot = make_valid_client_manifest("acme-ai")
            del no_prot["protectedSummary"]
            (no_prot_dir / "manifest.json").write_text(json.dumps(no_prot), encoding="utf-8")
            proc_prot = self.run_validator(str(no_prot_dir))
            self.assertNotEqual(proc_prot.returncode, 0)

            # Path traversal rejected
            trav = make_valid_client_manifest("acme-ai")
            trav["platforms"]["macos"]["rules"][0]["path"] = "{caches}/../etc"
            (no_prot_dir / "manifest.json").write_text(json.dumps(trav), encoding="utf-8")
            proc_trav = self.run_validator(str(no_prot_dir))
            self.assertNotEqual(proc_trav.returncode, 0)

    def test_temp_signatures_validation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pack = Path(tmp) / "acme-ai"
            pack.mkdir()

            # Valid exact, prefix, and prefix+suffix tempSignatures
            valid = make_valid_client_manifest("acme-ai")
            valid["tempSignatures"] = [
                {"exact": "acme-ai"},
                {"prefix": "acme-ai-"},
                {"prefix": "acme-task-", "suffix": ".log"},
            ]
            (pack / "manifest.json").write_text(json.dumps(valid), encoding="utf-8")
            proc_ok = self.run_validator(str(pack))
            self.assertEqual(proc_ok.returncode, 0, proc_ok.stderr + proc_ok.stdout)

            # Invalid: prefix too short (< 3 chars)
            short_prefix = make_valid_client_manifest("acme-ai")
            short_prefix["tempSignatures"] = [{"prefix": "ac"}]
            (pack / "manifest.json").write_text(json.dumps(short_prefix), encoding="utf-8")
            proc_short = self.run_validator(str(pack))
            self.assertNotEqual(proc_short.returncode, 0)

            # Invalid: exact + prefix together
            both = make_valid_client_manifest("acme-ai")
            both["tempSignatures"] = [{"exact": "acme", "prefix": "acme-"}]
            (pack / "manifest.json").write_text(json.dumps(both), encoding="utf-8")
            proc_both = self.run_validator(str(pack))
            self.assertNotEqual(proc_both.returncode, 0)

            # Invalid: path separator in prefix
            slash = make_valid_client_manifest("acme-ai")
            slash["tempSignatures"] = [{"prefix": "acme/sub"}]
            (pack / "manifest.json").write_text(json.dumps(slash), encoding="utf-8")
            proc_slash = self.run_validator(str(pack))
            self.assertNotEqual(proc_slash.returncode, 0)

    def test_inventory_validation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pack = Path(tmp) / "acme-ai"
            pack.mkdir()

            # Valid client pack with skillsRoot + mcpConfig (non-mcp filenames allowed!)
            valid = make_valid_client_manifest("acme-ai")
            valid["inventory"] = {
                "macos": [
                    {"kind": "skillsRoot", "path": "{home}/.acme/skills"},
                    {
                        "kind": "mcpConfig",
                        "path": "{home}/.claude.json",
                        "format": "json",
                        "servers": ["mcpServers", "projects.*.mcpServers"],
                    },
                    {
                        "kind": "mcpConfig",
                        "path": "{home}/.acme/config.toml",
                        "format": "toml",
                        "servers": ["mcp_servers"],
                    },
                    {
                        "kind": "mcpConfig",
                        "path": "{home}/.config/acme/opencode.json",
                        "format": "jsonc",
                        "servers": ["mcp"],
                    },
                    {
                        "kind": "mcpConfig",
                        "path": "{appSupport}/Acme/claude_desktop_config.json",
                        "format": "json",
                        "servers": ["mcpServers"],
                    },
                ],
                "windows": [
                    {"kind": "skillsRoot", "path": "{home}/.acme/Skills"},
                    {
                        "kind": "mcpConfig",
                        "path": "{appData}/Acme/acme.jsonc",
                        "format": "jsonc",
                        "servers": ["mcp"],
                    },
                ],
            }
            (pack / "manifest.json").write_text(json.dumps(valid), encoding="utf-8")
            proc_ok = self.run_validator(str(pack))
            self.assertEqual(proc_ok.returncode, 0, proc_ok.stderr + proc_ok.stdout)

            # Valid extension pack with inventory
            ext_pack = Path(tmp) / "codex-extra"
            ext_pack.mkdir()
            ext_manifest = {
                "schemaVersion": "1.0",
                "id": "codex-extra",
                "kind": "extension",
                "extendsClientId": "codex",
                "version": "1.0.0",
                "minCoreVersion": "2.0.0",
                "name": "Codex Extra",
                "description": "Extra inventory",
                "inventory": {
                    "macos": [
                        {"kind": "skillsRoot", "path": "{home}/.codex-extra/skills"},
                    ]
                },
                "platforms": {
                    "macos": {
                        "rules": [
                            {
                                "id": "codex-extra-cache",
                                "displayName": "Extra Cache",
                                "path": "{caches}/CodexExtra",
                                "category": "cache",
                                "mode": "directory",
                                "explanation": "Extra cache",
                            }
                        ]
                    }
                },
            }
            (ext_pack / "manifest.json").write_text(json.dumps(ext_manifest), encoding="utf-8")
            proc_ext = self.run_validator(str(ext_pack))
            self.assertEqual(proc_ext.returncode, 0, proc_ext.stderr + proc_ext.stdout)

            invalid_cases = [
                (
                    "skillsRoot not ending with skills",
                    {"macos": [{"kind": "skillsRoot", "path": "{home}/.ssh"}]},
                ),
                (
                    "skillsRoot with wildcard",
                    {"macos": [{"kind": "skillsRoot", "path": "{home}/acme*/skills"}]},
                ),
                (
                    "mcpConfig with wildcard",
                    {
                        "macos": [
                            {
                                "kind": "mcpConfig",
                                "path": "{home}/.acme/mcp-*.json",
                                "format": "json",
                                "servers": ["mcpServers"],
                            }
                        ]
                    },
                ),
                (
                    "mcpConfig format/extension mismatch json vs toml",
                    {
                        "macos": [
                            {
                                "kind": "mcpConfig",
                                "path": "{home}/.acme/config.toml",
                                "format": "json",
                                "servers": ["mcpServers"],
                            }
                        ]
                    },
                ),
                (
                    "mcpConfig format/extension mismatch json vs jsonc",
                    {
                        "macos": [
                            {
                                "kind": "mcpConfig",
                                "path": "{home}/.acme/config.jsonc",
                                "format": "json",
                                "servers": ["mcpServers"],
                            }
                        ]
                    },
                ),
                (
                    "mcpConfig credential blocklist auth.json",
                    {
                        "macos": [
                            {
                                "kind": "mcpConfig",
                                "path": "{home}/.acme/auth.json",
                                "format": "json",
                                "servers": ["mcpServers"],
                            }
                        ]
                    },
                ),
                (
                    "mcpConfig credential blocklist credentials.json",
                    {
                        "macos": [
                            {
                                "kind": "mcpConfig",
                                "path": "{home}/.acme/credentials.json",
                                "format": "json",
                                "servers": ["mcpServers"],
                            }
                        ]
                    },
                ),
                (
                    "mcpConfig database blocklist .sqlite",
                    {
                        "macos": [
                            {
                                "kind": "mcpConfig",
                                "path": "{home}/.acme/state.sqlite",
                                "format": "json",
                                "servers": ["mcpServers"],
                            }
                        ]
                    },
                ),
                (
                    "mcpConfig invalid platform root",
                    {
                        "linux": [
                            {
                                "kind": "mcpConfig",
                                "path": "{appSupport}/Acme/mcp.json",
                                "format": "json",
                                "servers": ["mcpServers"],
                            }
                        ]
                    },
                ),
                (
                    "mcpConfig multiple wildcards in servers expression",
                    {
                        "macos": [
                            {
                                "kind": "mcpConfig",
                                "path": "{home}/.acme/mcp.json",
                                "format": "json",
                                "servers": ["projects.*.nested.*.mcpServers"],
                            }
                        ]
                    },
                ),
            ]

            for label, inv in invalid_cases:
                with self.subTest(case=label):
                    bad = make_valid_client_manifest("acme-ai")
                    bad["inventory"] = inv
                    (pack / "manifest.json").write_text(json.dumps(bad), encoding="utf-8")
                    proc_bad = self.run_validator(str(pack))
                    self.assertNotEqual(proc_bad.returncode, 0, f"expected failure for {label}")


if __name__ == "__main__":
    unittest.main()
