#!/usr/bin/env python3
"""Validate the built-in client packs in clients/ and embed their platform catalogs in Swift.

Also derives the desktop client branding tables (accent token set, client token
map, logo specs) and built-in English i18n tables from clients/<id>/{manifest.json,i18n/en.json},
clients/_templates.json, clients/_order.json, the --client-accent-* tokens in
apps/desktop/src/styles/tokens.css, and the bundled client logos.
Requires jsonschema (pip install jsonschema==4.23.0).
Run this script after editing a client pack; CI runs it with --check.
"""

import argparse
import json
import re
import sys
from pathlib import Path

from jsonschema import Draft202012Validator, ValidationError
from referencing import Registry
from referencing.jsonschema import DRAFT202012


REPO = Path(__file__).resolve().parents[1]
PROTOCOL_DIR = REPO / "protocol"
PROTOCOL_BASE_URI = "https://qiyuanjuzheng.github.io/ai-cleaner/protocol/"
CLIENTS_DIR = REPO / "clients"
TEMPLATES_FILE = CLIENTS_DIR / "_templates.json"
ORDER_FILE = CLIENTS_DIR / "_order.json"
OUTPUT = REPO / "Sources/AICleanerCore/Rules/EmbeddedBuiltInRules.swift"
SESSION_ADAPTERS_OUTPUT = REPO / "Sources/AICleanerCore/Rules/EmbeddedSessionAdapters.swift"
TOKENS_CSS = REPO / "apps/desktop/src/styles/tokens.css"
LOGO_DIR = REPO / "apps/desktop/public/client-logos"
LOGO_SOURCES = LOGO_DIR / "SOURCES.md"
TS_OUTPUT = REPO / "apps/desktop/src/lib/client-branding.generated.ts"
TS_RULES_EN_OUTPUT = REPO / "apps/desktop/src/i18n/rules.en.generated.ts"
TS_RULES_JA_OUTPUT = REPO / "apps/desktop/src/i18n/rules.ja.generated.ts"
INSTALL_OUTPUT = REPO / "Sources/AICleanerCore/Uninstall/EmbeddedInstallRules.swift"
RUST_BUILT_IN_OUTPUT = REPO / "crates/aicleaner-core/generated/built-in-catalog.json"
RUST_INSTALL_OUTPUT = REPO / "crates/aicleaner-core/generated/install-catalog.json"
SYSTEM_TOKENS = {"custom", "tempAI", "tempUnattributed"}
ROOTS = {
    "macos": {"home", "appSupport", "caches", "logs", "tmp"},
    "windows": {"home", "appData", "localAppData", "tmp"},
    "linux": {"home", "xdgConfig", "xdgCache", "xdgData", "tmp"},
}
# Install packs may additionally reference the macOS system application directory.
INSTALL_ROOTS = {**ROOTS, "macos": ROOTS["macos"] | {"applications"}}
ROOT_PATTERN = re.compile(r"\{([A-Za-z]+)\}/(.+)")
PARAMETER_PATTERN = re.compile(r"\{\{([A-Za-z][A-Za-z0-9]*)\}\}")
CSS_ACCENT_PATTERN = re.compile(r"--client-accent-([A-Za-z0-9_-]+)\s*:")
INVENTORY_MCP_FORMAT_EXTENSIONS = {
    "json": (".json",),
    "jsonc": (".json", ".jsonc"),
    "toml": (".toml",),
}
INVENTORY_BLOCKED_FILENAMES = {
    "auth.json",
    "credentials.json",
    "oauth_creds.json",
    "google_accounts.json",
    "token.json",
    "tokens.json",
    "secrets.json",
    "secret.json",
    ".env",
    ".netrc",
    ".npmrc",
    ".pypirc",
    "cookies",
    "local state",
    "login data",
    "login data for account",
    "id_rsa",
    "id_ed25519",
}
INVENTORY_BLOCKED_PREFIXES = (".env.", "auth.json.")
INVENTORY_BLOCKED_EXTENSIONS = (".db", ".sqlite", ".sqlite3", ".db-wal", ".db-shm", ".db-journal", ".env")


def read_json(path):
    def unique_keys(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError(f"{path.name}: duplicate JSON key {key!r}")
            result[key] = value
        return result

    return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_keys)


def build_schema_validators():
    schema_files = (
        "rules-v1.schema.json",
        "install-rules-v1.schema.json",
        "client-pack-v1.schema.json",
    )
    loaded = {}
    resources = []
    for filename in schema_files:
        schema_obj = read_json(PROTOCOL_DIR / filename)
        Draft202012Validator.check_schema(schema_obj)
        loaded[filename] = schema_obj
        resource = DRAFT202012.create_resource(schema_obj)
        resources.append((PROTOCOL_BASE_URI + filename, resource))
        if "$id" in schema_obj:
            resources.append((schema_obj["$id"], resource))

    registry = Registry().with_resources(resources)
    client_pack_validator = Draft202012Validator(
        loaded["client-pack-v1.schema.json"],
        registry=registry,
    )
    template_validator = Draft202012Validator(
        {
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "$ref": PROTOCOL_BASE_URI + "rules-v1.schema.json#/$defs/template",
        },
        registry=registry,
    )
    return client_pack_validator, template_validator


def render_text(value, parameters):
    def substitute(match):
        argument = parameters.get(match[1])
        if not isinstance(argument, str):
            raise ValueError(f"template parameter {match[1]} must be a string here")
        return argument

    rendered = PARAMETER_PATTERN.sub(substitute, value)
    if "{{" in rendered or "}}" in rendered:
        raise ValueError(f"unexpanded template parameter in {rendered!r}")
    return rendered


def expand_rule(entry, templates):
    if "use" not in entry:
        yield entry
        return

    template = templates.get(entry["use"])
    if template is None:
        raise ValueError(f"unknown template {entry['use']}")
    arguments = entry["with"]
    if arguments.keys() != set(template["params"]):
        raise ValueError(f"{entry['use']} requires exactly {', '.join(template['params'])}")

    for rule in template["rules"]:
        if "when" in rule:
            parameter = PARAMETER_PATTERN.fullmatch(rule["when"])[1]
            if not isinstance(arguments.get(parameter), bool):
                raise ValueError(f"template condition {parameter} requires a boolean")
            if not arguments[parameter]:
                continue
        expanded = {key: value for key, value in rule.items() if key != "when"}
        for key in ("id", "displayName", "explanation", "path"):
            if key in expanded:
                expanded[key] = render_text(expanded[key], arguments)
        if "paths" in expanded:
            expanded["paths"] = {
                platform: [render_text(path, arguments) for path in value]
                if isinstance(value, list) else render_text(value, arguments)
                for platform, value in expanded["paths"].items()
            }
        if "platforms" in entry:
            expanded["platforms"] = entry["platforms"]
        if "verification" in entry and "verification" not in expanded:
            expanded["verification"] = entry["verification"]
        if "evidence" in entry and "evidence" not in expanded:
            expanded["evidence"] = entry["evidence"]
        yield expanded


def split_path(path, platform, roots=ROOTS):
    match = ROOT_PATTERN.fullmatch(path)
    if match is None or match[1] not in roots[platform]:
        raise ValueError(f"invalid {platform} path root in {path!r}")
    components = match[2].split("/")
    wildcard_count = 0
    for component in components:
        if component in {"", ".", ".."} or any(
            char in '~\\{}:\x00' or ord(char) < 32 for char in component
        ):
            raise ValueError(f"invalid path component in {path!r}")
        if "*" in component:
            if not component.endswith("*") or component.count("*") > 1:
                raise ValueError(f"wildcard must be a single trailing '*' in {path!r}")
            wildcard_count += 1
            if wildcard_count > 1:
                raise ValueError(f"at most one wildcard segment allowed in {path!r}")
            prefix = component[:-1]
            if len(prefix) < 3 or prefix.startswith("."):
                raise ValueError(f"wildcard prefix must be at least 3 non-hidden chars in {path!r}")
            check_part = prefix
        else:
            check_part = component
        if platform == "windows":
            if check_part.rstrip(" .") != check_part or any(char in '*?<>|"' for char in check_part):
                raise ValueError(f"invalid Windows path component in {path!r}")
    return match[1], match[2]


def validate_inventory_entry(entry, platform):
    path = entry["path"]
    root, relative_path = split_path(path, platform, ROOTS)
    if "*" in relative_path:
        raise ValueError(f"inventory path must not contain wildcards: {path!r}")
    last_component = relative_path.split("/")[-1].lower()
    kind = entry["kind"]
    if kind == "skillsRoot":
        if last_component != "skills":
            raise ValueError(f"inventory skillsRoot must end with 'skills': {path!r}")
    elif kind == "mcpConfig":
        if (
            last_component in INVENTORY_BLOCKED_FILENAMES
            or any(last_component.startswith(prefix) for prefix in INVENTORY_BLOCKED_PREFIXES)
            or any(last_component.endswith(ext) for ext in INVENTORY_BLOCKED_EXTENSIONS)
        ):
            raise ValueError(f"inventory mcpConfig targets blocked credential/database file: {path!r}")
        fmt = entry["format"]
        allowed_exts = INVENTORY_MCP_FORMAT_EXTENSIONS.get(fmt, ())
        if not any(last_component.endswith(ext) for ext in allowed_exts):
            raise ValueError(f"inventory mcpConfig path {path!r} extension does not match format {fmt!r}")
        for expr in entry["servers"]:
            if expr.count("*") > 1:
                raise ValueError(f"inventory mcpConfig servers expression allows at most one '*': {expr!r}")
    else:
        raise ValueError(f"unknown inventory kind: {kind!r}")
    return root, relative_path


def build_inventory_catalog(packs):
    compiled = []
    for cid, manifest, _, _ in packs:
        inventory = manifest.get("inventory")
        if not inventory:
            continue
        for platform in ROOTS:
            entries = inventory.get(platform)
            if not entries:
                continue
            for entry in entries:
                try:
                    root, relative_path = validate_inventory_entry(entry, platform)
                except ValueError as error:
                    raise ValueError(f"clients/{cid}/manifest.json: inventory.{platform}: {error}") from error
                item = {
                    "clientId": cid,
                    "platform": platform,
                    "kind": entry["kind"],
                    "root": root,
                    "relativePath": relative_path,
                }
                if entry["kind"] == "mcpConfig":
                    item["format"] = entry["format"]
                    item["servers"] = entry["servers"]
                compiled.append(item)
    for platform in ROOTS:
        compiled.append({
            "clientId": "agents",
            "platform": platform,
            "kind": "skillsRoot",
            "root": "home",
            "relativePath": ".agents/skills",
        })
    return compiled


# Explicit allowlist for clients with genuinely OS-exclusive inventory/package specs:
# maps (client_id, platform) -> set of skipped check kinds ("inventory.skillsRoot", "inventory.mcpConfig", "uninstall.packages").
CROSS_PLATFORM_PARITY_ALLOWLIST = {}


def validate_cross_platform_parity(packs):
    """Fail CI if a built-in client declares inventory or non-Homebrew CLI uninstall
    packages on one supported platform while omitting parity on another."""
    errors = []
    for cid, manifest, _, _ in packs:
        platforms = manifest.get("platforms", {})
        supported = [p for p in ("macos", "windows", "linux") if p in platforms]
        if len(supported) < 2:
            continue

        # 1. Bidirectional inventory parity across all supported platforms
        inventory = manifest.get("inventory") or {}
        union_kinds = set()
        for plat in supported:
            for entry in inventory.get(plat) or []:
                union_kinds.add(entry["kind"])
        for plat in supported:
            allowed = CROSS_PLATFORM_PARITY_ALLOWLIST.get((cid, plat), set())
            plat_kinds = {entry["kind"] for entry in (inventory.get(plat) or [])}
            for kind in sorted(union_kinds):
                if f"inventory.{kind}" in allowed:
                    continue
                if kind not in plat_kinds:
                    errors.append(
                        f"clients/{cid}/manifest.json: inventory.{plat} is missing {kind!r} (present on another supported platform)"
                    )

        # 2. Bidirectional non-Homebrew CLI uninstall.packages parity across all supported platforms
        union_portable_pkgs = set()
        for plat in supported:
            for pkg in (platforms[plat].get("uninstall") or {}).get("packages") or []:
                if pkg.get("manager") != "brew":
                    union_portable_pkgs.add((pkg["manager"], pkg["name"]))
        if union_portable_pkgs:
            for plat in supported:
                allowed = CROSS_PLATFORM_PARITY_ALLOWLIST.get((cid, plat), set())
                if "uninstall.packages" in allowed:
                    continue
                plat_pkgs = (platforms[plat].get("uninstall") or {}).get("packages") or []
                plat_pairs = {(pkg["manager"], pkg["name"]) for pkg in plat_pkgs}
                missing = sorted(union_portable_pkgs - plat_pairs)
                if missing:
                    formatted = ", ".join(f"{mgr}:{name}" for mgr, name in missing)
                    errors.append(
                        f"clients/{cid}/manifest.json: platforms.{plat}.uninstall.packages is missing {formatted}"
                    )

    if errors:
        raise ValueError("cross-platform parity check failed:\n  - " + "\n  - ".join(errors))


def compile_rule(rule, platform):
    if "path" in rule:
        paths = [rule["path"]]
    else:
        if platform not in rule["paths"]:
            raise ValueError(f"paths missing platform {platform!r}")
        path = rule["paths"][platform]
        paths = path if isinstance(path, list) else [path]

    compiled = {key: value for key, value in rule.items()
                if key not in {"path", "paths", "platforms", "protected", "verification", "evidence"}}
    if rule.get("protected"):
        compiled.update(category="protectedData", mode="directory", recommendation="notRecommended")
    if compiled["category"] == "protectedData" and compiled.get("recommendation", "notRecommended") != "notRecommended":
        raise ValueError("protected data must use the notRecommended recommendation")
    mode = compiled.get("mode")
    safety_profile = compiled.get("safetyProfile", "standard")
    completion = compiled.get("workspaceCompletion")
    if completion:
        marker = completion["markerFile"]
        if mode != "taskWorkspaces" or marker not in compiled.get("anyMarkers", []):
            raise ValueError("workspaceCompletion must use a declared taskWorkspaces marker")
        if "/" in marker or "*" in marker:
            raise ValueError("workspaceCompletion marker must be a single filename")
        split_path("{home}/" + marker, platform)
    if mode == "taskWorkspaces":
        if not compiled.get("anyMarkers"):
            raise ValueError("taskWorkspaces mode requires non-empty anyMarkers")
        if compiled.get("recommendation", "reviewSuggested") != "reviewSuggested":
            raise ValueError("taskWorkspaces mode must use recommendation=reviewSuggested")
    if safety_profile == "ephemeralWorkspace":
        if mode != "taskWorkspaces":
            raise ValueError("ephemeralWorkspace safetyProfile requires mode=taskWorkspaces")
        if not compiled.get("anyMarkers"):
            raise ValueError("ephemeralWorkspace safetyProfile requires non-empty anyMarkers")
        if compiled.get("recommendation", "reviewSuggested") != "reviewSuggested":
            raise ValueError("ephemeralWorkspace safetyProfile must use recommendation=reviewSuggested")
    if platform in {"windows", "linux"} and compiled["category"] != "protectedData":
        verification = rule.get("verification")
        if verification not in {"ci", "source", "docs", "community"}:
            raise ValueError(f"{platform} cleanable rule must declare verification (ci/source/docs/community)")
        if verification in {"docs", "community"}:
            if compiled.get("recommendation") == "recommended":
                raise ValueError(f"{verification}-verified rule cannot use recommended")
            compiled["recommendation"] = "reviewSuggested"
    if len(set(paths)) != len(paths):
        raise ValueError("duplicate paths after template expansion")
    return [
        dict(compiled, root=root, relativePath=relative_path)
        for root, relative_path in (split_path(path, platform) for path in paths)
    ]


def load_templates(template_validator):
    if not TEMPLATES_FILE.exists():
        raise ValueError(f"missing {TEMPLATES_FILE.relative_to(REPO)}")
    doc = read_json(TEMPLATES_FILE)
    if doc.get("schemaVersion") != 1:
        raise ValueError("clients/_templates.json must declare schemaVersion=1")
    templates = doc.get("templates")
    if not isinstance(templates, dict) or not templates:
        raise ValueError("clients/_templates.json must declare non-empty templates")
    for name, body in templates.items():
        try:
            template_validator.validate(body)
        except ValidationError as error:
            location = ".".join(map(str, error.absolute_path))
            raise ValueError(f"clients/_templates.json:templates.{name}.{location}: {error.message}") from error
    i18n_doc = doc.get("i18n", {})
    i18n_en = i18n_doc.get("en")
    if not isinstance(i18n_en, dict):
        raise ValueError("clients/_templates.json must declare i18n.en")
    i18n_ja = i18n_doc.get("ja")
    if not isinstance(i18n_ja, dict):
        raise ValueError("clients/_templates.json must declare i18n.ja")
    for name in i18n_ja:
        if name not in i18n_en:
            raise ValueError(f"clients/_templates.json has i18n.ja for unknown template {name!r}")
    for name, tmap in i18n_en.items():
        ja_map = i18n_ja.get(name)
        if not isinstance(ja_map, dict) or set(ja_map) != set(tmap):
            raise ValueError(
                f"clients/_templates.json i18n.ja.{name} must declare the same rule suffixes as i18n.en"
            )
    return templates, i18n_en, i18n_ja


def load_client_order():
    if not ORDER_FILE.exists():
        raise ValueError(f"missing {ORDER_FILE.relative_to(REPO)}")
    doc = read_json(ORDER_FILE)
    if doc.get("schemaVersion") != 1:
        raise ValueError("clients/_order.json must declare schemaVersion=1")
    order = doc.get("clients")
    if not isinstance(order, list) or not order or not all(isinstance(cid, str) and cid for cid in order):
        raise ValueError("clients/_order.json must declare a non-empty list of client IDs")
    if len(set(order)) != len(order):
        raise ValueError("clients/_order.json contains duplicate client IDs")
    return order


def load_built_in_packs(client_pack_validator):
    if not CLIENTS_DIR.is_dir():
        raise ValueError("missing clients/ directory")

    order = load_client_order()
    discovered_dirs = sorted(
        entry.name
        for entry in CLIENTS_DIR.iterdir()
        if entry.is_dir() and not entry.name.startswith("_")
    )
    if set(discovered_dirs) != set(order):
        missing_dirs = sorted(set(order) - set(discovered_dirs))
        extra_dirs = sorted(set(discovered_dirs) - set(order))
        details = []
        if missing_dirs:
            details.append("missing directories: " + ", ".join(missing_dirs))
        if extra_dirs:
            details.append("unlisted directories: " + ", ".join(extra_dirs))
        raise ValueError("clients/_order.json does not match clients/ subdirectories (" + "; ".join(details) + ")")

    packs = []
    for cid in order:
        pack_dir = CLIENTS_DIR / cid
        if pack_dir.is_symlink():
            raise ValueError(f"clients/{cid}: built-in client directory must not be a symlink")
        manifest_path = pack_dir / "manifest.json"
        if not manifest_path.is_file():
            raise ValueError(f"clients/{cid}: missing manifest.json")
        manifest = read_json(manifest_path)
        try:
            client_pack_validator.validate(manifest)
        except ValidationError as error:
            location = ".".join(map(str, error.absolute_path))
            raise ValueError(f"clients/{cid}/manifest.json:{location}: {error.message}") from error

        if manifest["id"] != cid:
            raise ValueError(f"clients/{cid}/manifest.json: id {manifest['id']!r} must match directory name {cid!r}")
        if manifest["kind"] != "client":
            raise ValueError(f"clients/{cid}/manifest.json: built-in pack must have kind='client'")
        if not manifest.get("accentToken"):
            raise ValueError(f"clients/{cid}/manifest.json: built-in pack must declare accentToken")
        if not manifest.get("symbolName"):
            raise ValueError(f"clients/{cid}/manifest.json: built-in pack must declare symbolName")

        en_path = pack_dir / "i18n" / "en.json"
        if not en_path.is_file():
            raise ValueError(f"clients/{cid}: missing i18n/en.json")
        en_i18n = read_json(en_path)
        ja_path = pack_dir / "i18n" / "ja.json"
        if not ja_path.is_file():
            raise ValueError(f"clients/{cid}: missing i18n/ja.json")
        ja_i18n = read_json(ja_path)
        packs.append((cid, manifest, en_i18n, ja_i18n))

    return packs


def build_catalog(packs, templates):
    catalogs = {platform: [] for platform in ROOTS}
    rule_owners = {}
    seen_rules = {platform: set() for platform in ROOTS}

    for cid, manifest, _, _ in packs:
        profile_fields = {
            "id": manifest["id"],
            "name": manifest["name"],
            "symbolName": manifest["symbolName"],
            "accentToken": manifest["accentToken"],
            "description": manifest["description"],
            "protectedSummary": manifest["protectedSummary"],
        }
        if manifest.get("tempSignatures"):
            profile_fields["tempSignatures"] = manifest["tempSignatures"]

        for field in ("projectSpaceHints", "tempLockMarkers", "sharedTempLockMarkers", "sessionIndexAdapter", "encodedProjectNameMarkers"):
            if manifest.get(field):
                profile_fields[field] = manifest[field]

        for platform in ROOTS:
            plat_entry = manifest["platforms"].get(platform)
            if plat_entry is None:
                continue

            compiled_rules = []
            for entry in plat_entry["rules"]:
                for rule in expand_rule(entry, templates):
                    rule_id = rule["id"]
                    if rule_owners.setdefault(rule_id, cid) != cid:
                        raise ValueError(f"rule ID {rule_id!r} is shared by more than one client")
                    if rule_id in seen_rules[platform]:
                        raise ValueError(f"duplicate {platform} rule ID {rule_id!r}")
                    seen_rules[platform].add(rule_id)
                    try:
                        compiled_rules.extend(compile_rule(rule, platform))
                    except ValueError as error:
                        raise ValueError(f"{rule_id}: {error}") from error

            if compiled_rules:
                profile = dict(profile_fields, rules=compiled_rules)
                # Manifest validation enforces the path constraints. Preserve the first spelling per platform.
                repo_worktree_paths = {}
                for path in manifest.get("repoWorktreePaths", []):
                    key = path if platform == "linux" else path.lower()
                    repo_worktree_paths.setdefault(key, path)
                if repo_worktree_paths:
                    profile["repoWorktreePaths"] = list(repo_worktree_paths.values())
                catalogs[platform].append(profile)

    return catalogs


def swift_source(catalogs, packs, inventory_entries):
    lines = [
        "// Generated by scripts/generate-built-in-rules.py. Edit the client packs in clients/.",
        "",
        "enum EmbeddedBuiltInRules {",
    ]
    for platform, profiles in catalogs.items():
        if not profiles:
            lines.append(f'    static let {platform} = "[]"')
            continue
        # Keep one rule per line so embedded catalog diffs point to the rule that changed.
        def encode(value):
            return json.dumps(value, ensure_ascii=False, separators=(",", ":"))

        entries = []
        for profile in profiles:
            metadata = encode({key: value for key, value in profile.items() if key != "rules"})
            rules = ",\n".join("  " + encode(rule) for rule in profile["rules"])
            entries.append(metadata[:-1] + ',"rules":[\n' + rules + "\n]}")
        payload = "[\n" + ",\n".join(entries) + "\n]"
        delimiter = "#"
        while '"' + delimiter in payload or "\\" + delimiter in payload:
            delimiter += "#"
        lines.append(f'    static let {platform} = {delimiter}"""')
        lines.extend(f"    {line}" for line in payload.split("\n"))
        lines.append(f'    """{delimiter}')
    protections = [
        entry
        for _, manifest, _, _ in packs
        for entry in manifest.get("clientDataProtection", [])
    ]
    lines.append('    static let clientDataProtection = #"""')
    lines.append("    [")
    lines.append(",\n".join("      " + json.dumps(entry, ensure_ascii=False, separators=(",", ":")) for entry in protections))
    lines.extend(["    ]", '    """#'])
    lines.append('    static let inventory = #"""')
    lines.append("    [")
    lines.append(",\n".join("      " + json.dumps(entry, ensure_ascii=False, separators=(",", ":")) for entry in inventory_entries))
    lines.extend(["    ]", '    """#'])
    return "\n".join([*lines, "}", ""])


def session_adapters_swift_source(packs, catalogs):
    sources = {}
    for client, _, _, _ in packs:
        source = CLIENTS_DIR / client / "SessionMetadataAdapter.swift"
        if source.is_file():
            sources[client] = (source, source.read_text(encoding="utf-8"))

    def register(adapters, client, name):
        if name is None:
            return
        if client not in sources or not re.search(rf"^ +func {re.escape(name)}\(", sources[client][1], re.M):
            raise ValueError(f"clients/{client}: session adapter {name!r} must be defined in SessionMetadataAdapter.swift")
        adapters.add(name)

    index_adapters = set()
    directory_adapters = set()
    artifact_adapters = set()
    for client, manifest, _, _ in packs:
        register(index_adapters, client, manifest.get("sessionIndexAdapter"))
    for profiles in catalogs.values():
        for profile in profiles:
            for rule in profile["rules"]:
                metadata = rule.get("sessionMetadata", {})
                register(directory_adapters, profile["id"], metadata.get("directoryAdapter"))
                register(artifact_adapters, profile["id"], metadata.get("artifactAdapter"))

    lines = [
        "// Generated by scripts/generate-built-in-rules.py from the built-in manifests and adapters.",
        "",
        "#if canImport(FoundationEssentials)",
        "import FoundationEssentials",
        "#else",
        "import Foundation",
        "#endif",
        "",
        "enum BuiltInSessionAdapters {",
        "    typealias Index = @Sendable (SessionMetadataReader, inout ClientSessionIndex, URL, SafetyGuard, FileManager) -> Void",
        "    typealias Directory = @Sendable (SessionMetadataReader, URL, ClientSessionIndex, FileManager) -> SessionItemMetadata?",
        "    typealias Artifact = @Sendable (SessionMetadataReader, URL, ClientSessionIndex, String, FileManager) -> SessionItemMetadata?",
        "",
    ]
    for entries, key, type_name, parameters in (
        (index_adapters, "indexes", "Index", "into: &$1, homeDirectory: $2, safetyGuard: $3, fileManager: $4"),
        (directory_adapters, "directories", "Directory", "$1, sessionIndex: $2, fileManager: $3"),
        (artifact_adapters, "artifacts", "Artifact", "in: $1, sessionIndex: $2, ruleExplanation: $3, fileManager: $4"),
    ):
        lines.append(f"    static let {key}: [String: {type_name}] = [")
        for method in sorted(entries):
            lines.append(f'        "{method}": {{ $0.{method}({parameters}) }},')
        lines.append("    ]")
    lines.extend(["}", ""])

    for source, code in sources.values():
        # All adapters use the shared Foundation import above.
        _, body = code.split("#endif", 1)
        lines.extend([f"// {source.relative_to(REPO).as_posix()}", body.strip(), ""])

    return "\n".join(lines)


def client_token_map(catalogs):
    tokens = {}
    for profiles in catalogs.values():
        for profile in profiles:
            tokens[profile["id"]] = profile["accentToken"]
    return tokens


def css_accent_tokens(tokens):
    """The --client-accent-* tokens in tokens.css must cover exactly the rules' accent tokens plus the system tokens."""
    defined = set(CSS_ACCENT_PATTERN.findall(TOKENS_CSS.read_text(encoding="utf-8")))
    expected = set(tokens.values()) | SYSTEM_TOKENS
    missing = expected - defined
    if missing:
        raise ValueError(
            "styles/tokens.css is missing --client-accent-* variables for accent tokens: "
            + ", ".join(sorted(missing))
        )
    extra = defined - expected
    if extra:
        raise ValueError(
            "styles/tokens.css defines unknown --client-accent-* variables: " + ", ".join(sorted(extra))
        )
    return sorted(expected)


def logo_specs(client_ids):
    pngs = sorted(path.name for path in LOGO_DIR.glob("*.png"))
    if not pngs:
        raise ValueError(f"no client logos found in {LOGO_DIR.relative_to(REPO)}")
    singles = {name[:-len(".png")] for name in pngs if not name.endswith(("-light.png", "-dark.png"))}
    themed = {name[:-len("-light.png")] for name in pngs if name.endswith("-light.png")}
    darks = {name[:-len("-dark.png")] for name in pngs if name.endswith("-dark.png")}
    if themed != darks:
        mismatched = ", ".join(sorted(themed ^ darks))
        raise ValueError(f"client logos with unpaired light/dark variants: {mismatched}")
    if singles & themed:
        overlap = ", ".join(sorted(singles & themed))
        raise ValueError(f"client logos defined both as single and themed files: {overlap}")
    bases = singles | themed
    unknown = bases - set(client_ids)
    if unknown:
        raise ValueError("client logos for unknown clients (no pack in clients/): " + ", ".join(sorted(unknown)))
    sources = LOGO_SOURCES.read_text(encoding="utf-8")
    undocumented = [name for name in pngs if f"`{name}`" not in sources]
    if undocumented:
        raise ValueError("client logos missing attribution rows in SOURCES.md: " + ", ".join(undocumented))
    return {base: {"kind": "themed" if base in themed else "single", "name": base} for base in sorted(bases)}


def ts_source(tokens, accent_tokens, logos):
    def key(name):
        if re.fullmatch(r"[A-Za-z_$][A-Za-z0-9_$]*", name):
            return name
        return f"'{name}'"

    lines = [
        "// Generated by scripts/generate-built-in-rules.py. Edit the client packs in clients/,",
        "// the --client-accent-* tokens in apps/desktop/src/styles/tokens.css, and the",
        "// logos in apps/desktop/public/client-logos/.",
        "",
        "export type ClientLogoSpec = { kind: 'single'; name: string } | { kind: 'themed'; name: string };",
        "",
        "export const ACCENT_TOKENS: ReadonlySet<string> = new Set([",
    ]
    lines.extend(f"  '{token}'," for token in accent_tokens)
    lines.extend(["])", "", "export const CLIENT_ACCENT_TOKEN_BY_ID: Record<string, string> = {"])
    for client in sorted(tokens):
        lines.append(f"  {key(client)}: '{tokens[client]}',")
    lines.extend(["};", "", "export const CLIENT_LOGOS: Record<string, ClientLogoSpec> = {"])
    for base, spec in logos.items():
        lines.append(f"  {key(base)}: {{ kind: '{spec['kind']}', name: '{spec['name']}' }},")
    lines.extend(["};", ""])
    return "\n".join(lines)


def compile_install_path(path, platform):
    root, relative_path = split_path(path, platform, INSTALL_ROOTS)
    return {"root": root, "relativePath": relative_path}


def build_install_catalogs(packs):
    """Compile each platform's install catalog from clients/<id>/manifest.json."""
    compiled_by_platform = {platform: [] for platform in ROOTS}
    install_owners = {}

    for platform in ROOTS:
        seen_ids = set()

        def claim(identifier, owner):
            if identifier in seen_ids:
                raise ValueError(f"{owner}: duplicate {platform} install id {identifier!r}")
            seen_ids.add(identifier)
            if install_owners.setdefault(identifier, owner) != owner:
                raise ValueError(f"install id {identifier!r} is shared by more than one client")

        for cid, manifest, _, _ in packs:
            plat_entry = manifest["platforms"].get(platform)
            if plat_entry is None or "uninstall" not in plat_entry:
                continue
            uninstall = plat_entry["uninstall"]
            compiled = {"profileId": cid}
            for kind in ("apps", "binaries"):
                entries = []
                for entry in uninstall.get(kind, []):
                    claim(entry["id"], cid)
                    paths = [compile_install_path(path, platform) for path in entry["paths"]]
                    if kind == "apps" and platform == "macos":
                        for path in entry["paths"]:
                            if not path.endswith(".app"):
                                raise ValueError(f"{entry['id']}: macOS app path must end with .app: {path!r}")
                    entries.append({**{k: v for k, v in entry.items() if k != "paths"}, "paths": paths})
                if entries:
                    compiled[kind] = entries
            packages = []
            for entry in uninstall.get("packages", []):
                claim(entry["id"], cid)
                packages.append(entry)
            if packages:
                compiled["packages"] = packages
            for kind in ("residues", "dataRoots"):
                entries = []
                for entry in uninstall.get(kind, []):
                    claim(entry["id"], cid)
                    entries.append({**{k: v for k, v in entry.items() if k != "path"},
                                    "path": compile_install_path(entry["path"], platform)})
                if entries:
                    compiled[kind] = entries
            if len(compiled) == 1:
                raise ValueError(f"clients/{cid}/manifest.json: {platform}.uninstall declares nothing")
            compiled_by_platform[platform].append(compiled)

    return compiled_by_platform


def install_swift_source(catalogs):
    def encode(value):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))

    lines = [
        "// Generated by scripts/generate-built-in-rules.py. Edit the client packs in clients/.",
        "",
        "enum EmbeddedInstallRules {",
    ]
    for platform, clients in catalogs.items():
        if not clients:
            lines.append(f'    static let {platform} = "[]"')
            continue
        payload = "[\n" + ",\n".join("  " + encode(client) for client in clients) + "\n]"
        delimiter = "#"
        while '"' + delimiter in payload or "\\" + delimiter in payload:
            delimiter += "#"
        lines.append(f'    static let {platform} = {delimiter}"""')
        lines.extend(f"    {line}" for line in payload.split("\n"))
        lines.append(f'    """{delimiter}')
    return "\n".join([*lines, "}", ""])


def rules_i18n_ts_source(packs, templates, i18n_templates_by_locale, catalogs, compiled_install):
    """Resolve per-locale built-in copy from i18n bundles and emit the generated TS tables.

    `i18n_templates_by_locale` maps locale -> {template: {suffix: {displayName, explanation}}}
    (from clients/_templates.json). `packs` entries are (cid, manifest, en_i18n, <locale> i18n)
    tuples for every shipped locale, in pack order. Every non-English locale bundle must stay
    key-aligned with en.json (same top-level keys, same rules/installEntries ids).
    """
    # Track template origins for expanded rule IDs across all packs & platforms.
    template_origin = {}
    expected_rules_by_client = {}
    for cid, manifest, _, _ in packs:
        client_rule_ids = expected_rules_by_client.setdefault(cid, set())
        for platform, plat_entry in manifest["platforms"].items():
            for entry in plat_entry["rules"]:
                if "use" in entry:
                    tname = entry["use"]
                    tdef = templates[tname]
                    args = entry["with"]
                    for rule in tdef["rules"]:
                        if "when" in rule:
                            param = PARAMETER_PATTERN.fullmatch(rule["when"])[1]
                            if not args[param]:
                                continue
                        expanded_id = render_text(rule["id"], args)
                        suffix = rule["id"].replace("{{prefix}}", "")
                        template_origin[expanded_id] = (tname, suffix)
                        client_rule_ids.add(expanded_id)
                else:
                    client_rule_ids.add(entry["id"])

    expected_install_by_client = {}
    for clients in compiled_install.values():
        for client in clients:
            cid = client["profileId"]
            bucket = expected_install_by_client.setdefault(cid, set())
            for kind in ("apps", "packages", "binaries", "residues", "dataRoots"):
                for entry in client.get(kind, []):
                    bucket.add(entry["id"])

    allowed_i18n_top = {"name", "description", "protectedSummary", "rules", "installEntries"}
    locales = list(i18n_templates_by_locale)
    resolved_by_locale = {}
    for locale in locales:
        i18n_templates = i18n_templates_by_locale[locale]
        resolved_profiles = {}
        resolved_rules = {}
        resolved_install = {}
        used_template_keys = set()

        # Pack tuples are (cid, manifest, en_i18n, ja_i18n, ...): en sits at
        # position 2 and each further locale follows in `locales` order.
        bundle_index = 2 + locales.index(locale)
        for pack in packs:
            cid = pack[0]
            bundle = pack[bundle_index]
            if not isinstance(bundle, dict):
                raise ValueError(f"clients/{cid}/i18n/{locale}.json must be a JSON object")
            unknown_top = set(bundle.keys()) - allowed_i18n_top
            if unknown_top:
                raise ValueError(
                    f"clients/{cid}/i18n/{locale}.json has unexpected keys: " + ", ".join(sorted(unknown_top))
                )

            desc = bundle.get("description")
            prot = bundle.get("protectedSummary")
            if not isinstance(desc, str) or not desc.strip() or not isinstance(prot, str) or not prot.strip():
                raise ValueError(
                    f"clients/{cid}/i18n/{locale}.json must declare non-empty description and protectedSummary"
                )
            resolved_profiles[cid] = {"description": desc, "protectedSummary": prot}

            i18n_rules = bundle.get("rules", {})
            if not isinstance(i18n_rules, dict):
                raise ValueError(f"clients/{cid}/i18n/{locale}.json field 'rules' must be an object")

            used_direct_rules = set()
            missing_rules = []
            for rid in sorted(expected_rules_by_client.get(cid, set())):
                if rid in i18n_rules:
                    entry = i18n_rules[rid]
                    used_direct_rules.add(rid)
                elif rid in template_origin:
                    tname, suffix = template_origin[rid]
                    entry = i18n_templates.get(tname, {}).get(suffix)
                    if entry is not None:
                        used_template_keys.add((tname, suffix))
                else:
                    entry = None

                if entry is None:
                    missing_rules.append(rid)
                    continue
                dn = entry.get("displayName") if isinstance(entry, dict) else None
                exp = entry.get("explanation") if isinstance(entry, dict) else None
                if not isinstance(dn, str) or not dn.strip() or not isinstance(exp, str) or not exp.strip():
                    raise ValueError(
                        f"clients/{cid}/i18n/{locale}.json rule {rid!r} must have non-empty displayName and explanation"
                    )
                resolved_rules[rid] = {"displayName": dn, "explanation": exp}

            if missing_rules:
                raise ValueError(
                    f"clients/{cid}/i18n/{locale}.json missing {len(missing_rules)} rules: " + ", ".join(missing_rules[:10])
                )
            orphan_rules = sorted(set(i18n_rules) - used_direct_rules)
            if orphan_rules:
                raise ValueError(
                    f"clients/{cid}/i18n/{locale}.json has unused rules: " + ", ".join(orphan_rules[:10])
                )

            i18n_install = bundle.get("installEntries", {})
            if not isinstance(i18n_install, dict):
                raise ValueError(f"clients/{cid}/i18n/{locale}.json field 'installEntries' must be an object")
            expected_install = expected_install_by_client.get(cid, set())
            missing_install = sorted(expected_install - set(i18n_install))
            if missing_install:
                raise ValueError(
                    f"clients/{cid}/i18n/{locale}.json missing {len(missing_install)} installEntries: "
                    + ", ".join(missing_install[:10])
                )
            orphan_install = sorted(set(i18n_install) - expected_install)
            if orphan_install:
                raise ValueError(
                    f"clients/{cid}/i18n/{locale}.json has unused installEntries: " + ", ".join(orphan_install[:10])
                )
            for eid in sorted(expected_install):
                val = i18n_install[eid]
                if not isinstance(val, str) or not val.strip():
                    raise ValueError(f"clients/{cid}/i18n/{locale}.json installEntries[{eid!r}] must be a non-empty string")
                resolved_install[eid] = val

        # Non-English bundles must stay key-aligned with en.json so the fallback
        # chain never serves a half-translated pack.
        if locale != "en":
            for pack in packs:
                cid = pack[0]
                en_bundle = pack[2]
                bundle = pack[bundle_index]
                if set(bundle.keys()) != set(en_bundle.keys()):
                    raise ValueError(
                        f"clients/{cid}/i18n/{locale}.json top-level keys must match en.json "
                        f"(missing: {', '.join(sorted(set(en_bundle) - set(bundle))[:10]) or 'none'}; "
                        f"extra: {', '.join(sorted(set(bundle) - set(en_bundle))[:10]) or 'none'})"
                    )
                en_rules = en_bundle.get("rules", {})
                bundle_rules = bundle.get("rules", {})
                if set(bundle_rules) != set(en_rules):
                    raise ValueError(
                        f"clients/{cid}/i18n/{locale}.json rules keys must match en.json "
                        f"(missing: {', '.join(sorted(set(en_rules) - set(bundle_rules))[:10]) or 'none'}; "
                        f"extra: {', '.join(sorted(set(bundle_rules) - set(en_rules))[:10]) or 'none'})"
                    )
                en_install = en_bundle.get("installEntries", {})
                bundle_install = bundle.get("installEntries", {})
                if set(bundle_install) != set(en_install):
                    raise ValueError(
                        f"clients/{cid}/i18n/{locale}.json installEntries keys must match en.json "
                        f"(missing: {', '.join(sorted(set(en_install) - set(bundle_install))[:10]) or 'none'}; "
                        f"extra: {', '.join(sorted(set(bundle_install) - set(en_install))[:10]) or 'none'})"
                    )

        for tname, tmap in i18n_templates.items():
            if not isinstance(tmap, dict):
                raise ValueError(f"clients/_templates.json i18n.{locale}.{tname!r} must be an object")
            for suffix in sorted(tmap):
                if (tname, suffix) not in used_template_keys:
                    raise ValueError(
                        f"clients/_templates.json has unused template rule i18n {locale}:{tname}:{suffix}"
                    )

        resolved_by_locale[locale] = (resolved_profiles, resolved_rules, resolved_install)

    def encode_map(mapping):
        sorted_mapping = {key: mapping[key] for key in sorted(mapping)}
        return json.dumps(sorted_mapping, ensure_ascii=False, indent=2)

    sources = {}
    for locale in locales:
        resolved_profiles, resolved_rules, resolved_install = resolved_by_locale[locale]
        const_prefix = locale.upper().replace("-", "_")
        header = [
            f"// Generated by scripts/generate-built-in-rules.py. Edit clients/<id>/i18n/{locale}.json and clients/_templates.json.",
            "",
        ]
        if locale == "en":
            body = [
                "export interface LocalizedProfileCopy {",
                "  readonly description: string;",
                "  readonly protectedSummary: string;",
                "}",
                "",
                "export interface LocalizedRuleCopy {",
                "  readonly displayName: string;",
                "  readonly explanation: string;",
                "}",
                "",
            ]
        else:
            body = [
                "import type { LocalizedProfileCopy, LocalizedRuleCopy } from './rules.en.generated';",
                "",
            ]
        tail = [
            f"export const {const_prefix}_PROFILE_COPY: Readonly<Record<string, LocalizedProfileCopy>> = {encode_map(resolved_profiles)};",
            "",
            f"export const {const_prefix}_RULE_COPY: Readonly<Record<string, LocalizedRuleCopy>> = {encode_map(resolved_rules)};",
            "",
            f"export const {const_prefix}_INSTALL_ENTRY_NAMES: Readonly<Record<string, string>> = {encode_map(resolved_install)};",
            "",
        ]
        sources[locale] = "\n".join([*header, *body, *tail])
    return sources


def rust_built_in_json(catalogs, packs, inventory_entries):
    protections = [
        entry
        for _, manifest, _, _ in packs
        for entry in manifest.get("clientDataProtection", [])
    ]
    payload = {
        "platforms": {platform: catalogs[platform] for platform in ("macos", "windows", "linux")},
        "clientDataProtection": protections,
        "inventory": inventory_entries,
    }
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"


def rust_install_json(compiled_install):
    payload = {
        "platforms": {platform: compiled_install[platform] for platform in ("macos", "windows", "linux")},
    }
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="verify the committed generated catalogs are current")
    args = parser.parse_args()
    try:
        client_pack_validator, template_validator = build_schema_validators()
        templates, i18n_templates_en, i18n_templates_ja = load_templates(template_validator)
        packs = load_built_in_packs(client_pack_validator)
        validate_cross_platform_parity(packs)
        catalogs = build_catalog(packs, templates)
        inventory_entries = build_inventory_catalog(packs)
        tokens = client_token_map(catalogs)
        compiled_install = build_install_catalogs(packs)
        rules_sources = rules_i18n_ts_source(
            packs, templates, {"en": i18n_templates_en, "ja": i18n_templates_ja}, catalogs, compiled_install
        )
        outputs = {
            OUTPUT: swift_source(catalogs, packs, inventory_entries),
            SESSION_ADAPTERS_OUTPUT: session_adapters_swift_source(packs, catalogs),
            TS_OUTPUT: ts_source(tokens, css_accent_tokens(tokens), logo_specs(tokens)),
            TS_RULES_EN_OUTPUT: rules_sources["en"],
            TS_RULES_JA_OUTPUT: rules_sources["ja"],
            INSTALL_OUTPUT: install_swift_source(compiled_install),
            RUST_BUILT_IN_OUTPUT: rust_built_in_json(catalogs, packs, inventory_entries),
            RUST_INSTALL_OUTPUT: rust_install_json(compiled_install),
        }
        if args.check:
            for path, expected in outputs.items():
                if not path.exists() or path.read_text(encoding="utf-8") != expected:
                    raise ValueError(
                        f"{path.relative_to(REPO)} is stale; run python3 scripts/generate-built-in-rules.py"
                    )
        else:
            for path, content in outputs.items():
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content, encoding="utf-8")
    except (OSError, ValueError) as error:
        print(f"built-in rules: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
