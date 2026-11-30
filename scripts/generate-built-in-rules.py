#!/usr/bin/env python3
"""Validate the built-in rule packs and embed their platform catalogs in Swift.

Also derives the desktop client branding tables (accent token set, client token
map, logo specs) from the rule packs, the --client-accent-* tokens in
apps/desktop/src/styles/tokens.css, and the bundled client logos.
Requires jsonschema (pip install jsonschema==4.23.0).
Run this script after editing a pack; CI runs it with --check.
"""

import argparse
import json
import re
import sys
from pathlib import Path

from jsonschema import Draft202012Validator, ValidationError


REPO = Path(__file__).resolve().parents[1]
SCHEMA = REPO / "protocol/rules-v1.schema.json"
OUTPUT = REPO / "Sources/AICleanerCore/Rules/EmbeddedBuiltInRules.swift"
TOKENS_CSS = REPO / "apps/desktop/src/styles/tokens.css"
LOGO_DIR = REPO / "apps/desktop/public/client-logos"
LOGO_SOURCES = LOGO_DIR / "SOURCES.md"
TS_OUTPUT = REPO / "apps/desktop/src/lib/client-branding.generated.ts"
SYSTEM_TOKENS = {"custom", "tempAI", "tempUnattributed"}
ROOTS = {
    "macos": {"home", "appSupport", "caches", "logs", "tmp"},
    "windows": {"home", "appData", "localAppData", "tmp"},
    "linux": {"home", "xdgConfig", "xdgCache", "xdgData", "tmp"},
}
INSTALL_SCHEMA = REPO / "protocol/install-rules-v1.schema.json"
INSTALL_DIR = REPO / "rules/install"
INSTALL_OUTPUT = REPO / "Sources/AICleanerCore/Uninstall/EmbeddedInstallRules.swift"
# Install packs may additionally reference the macOS system application directory.
INSTALL_ROOTS = {**ROOTS, "macos": ROOTS["macos"] | {"applications"}}
ROOT_PATTERN = re.compile(r"\{([A-Za-z]+)\}/(.+)")
PARAMETER_PATTERN = re.compile(r"\{\{([A-Za-z][A-Za-z0-9]*)\}\}")
CSS_ACCENT_PATTERN = re.compile(r"--client-accent-([A-Za-z0-9_-]+)\s*:")


def read_json(path):
    def unique_keys(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError(f"{path.name}: duplicate JSON key {key!r}")
            result[key] = value
        return result

    return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_keys)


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
    for component in components:
        if component in {"", ".", ".."} or any(
            char in '~\\{}:\x00' or ord(char) < 32 for char in component
        ):
            raise ValueError(f"invalid path component in {path!r}")
        if platform == "windows":
            if component.rstrip(" .") != component or any(char in '*?<>|"' for char in component):
                raise ValueError(f"invalid Windows path component in {path!r}")
    return match[1], match[2]


def compile_rule(rule, platform):
    if "path" in rule:
        paths = [rule["path"]]
    else:
        path = rule["paths"][platform]
        paths = path if isinstance(path, list) else [path]

    compiled = {key: value for key, value in rule.items()
                if key not in {"path", "paths", "platforms", "protected", "verification", "evidence"}}
    if rule.get("protected"):
        compiled.update(category="protectedData", mode="directory", recommendation="notRecommended")
    if compiled["category"] == "protectedData" and compiled.get("recommendation", "notRecommended") != "notRecommended":
        raise ValueError("protected data must use the notRecommended recommendation")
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


def build_catalog(packs):
    catalogs = {platform: [] for platform in ROOTS}
    profiles_by_id = {}
    rule_owners = {}
    seen_rules = {platform: set() for platform in ROOTS}

    for pack in packs:
        pack_profile_ids = set()
        for profile in pack["profiles"]:
            profile_id = profile["id"]
            if profile_id in pack_profile_ids:
                raise ValueError(f"duplicate profile ID {profile_id!r} in the same pack")
            pack_profile_ids.add(profile_id)
            profile_fields = {key: value for key, value in profile.items() if key not in {"rules", "platforms"}}
            if profiles_by_id.setdefault(profile_id, profile_fields) != profile_fields:
                raise ValueError(f"profile {profile_id!r} has conflicting metadata across packs")
            rules_by_platform = {platform: [] for platform in ROOTS}

            for entry in profile["rules"]:
                for rule in expand_rule(entry, pack.get("templates", {})):
                    rule_id = rule["id"]
                    platforms = rule.get("platforms", profile.get("platforms", ROOTS))
                    if "paths" in rule and set(rule["paths"]) != set(platforms):
                        raise ValueError(f"{rule_id}: paths must match the declared platforms")
                    if rule_owners.setdefault(rule_id, profile_id) != profile_id:
                        raise ValueError(f"rule ID {rule_id!r} is shared by more than one profile")
                    for platform in platforms:
                        if rule_id in seen_rules[platform]:
                            raise ValueError(f"duplicate {platform} rule ID {rule_id!r}")
                        seen_rules[platform].add(rule_id)
                        try:
                            rules_by_platform[platform].extend(compile_rule(rule, platform))
                        except ValueError as error:
                            raise ValueError(f"{rule_id}: {error}") from error

            for platform, rules in rules_by_platform.items():
                if rules:
                    if any(existing["id"] == profile_id for existing in catalogs[platform]):
                        raise ValueError(f"duplicate profile {profile_id!r} in {platform} rules")
                    catalogs[platform].append(dict(profile_fields, rules=rules))
    return catalogs


def swift_source(catalogs):
    lines = [
        "// Generated by scripts/generate-built-in-rules.py. Edit the JSON packs in rules/.",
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
    return "\n".join([*lines, "}", ""])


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
        raise ValueError("client logos for unknown clients (no profile in rules/): " + ", ".join(sorted(unknown)))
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
        "// Generated by scripts/generate-built-in-rules.py. Edit the JSON packs in rules/,",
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


def build_install_catalog(platform, pack, profile_ids):
    """Compile one platform's install pack; every profile must exist in that platform's rule catalog."""
    seen_ids = set()
    seen_profiles = set()
    clients = []

    def claim(identifier, owner):
        if identifier in seen_ids:
            raise ValueError(f"{owner}: duplicate install id {identifier!r}")
        seen_ids.add(identifier)

    for client in pack["clients"]:
        profile_id = client["profileId"]
        if profile_id not in profile_ids:
            raise ValueError(f"install pack references unknown {platform} profile {profile_id!r}")
        if profile_id in seen_profiles:
            raise ValueError(f"duplicate install entry for profile {profile_id!r}")
        seen_profiles.add(profile_id)
        compiled = {"profileId": profile_id}
        for kind in ("apps", "binaries"):
            entries = []
            for entry in client.get(kind, []):
                claim(entry["id"], profile_id)
                paths = [compile_install_path(path, platform) for path in entry["paths"]]
                if kind == "apps" and platform == "macos":
                    for path in entry["paths"]:
                        if not path.endswith(".app"):
                            raise ValueError(f"{entry['id']}: macOS app path must end with .app: {path!r}")
                entries.append({**{k: v for k, v in entry.items() if k != "paths"}, "paths": paths})
            if entries:
                compiled[kind] = entries
        packages = []
        for entry in client.get("packages", []):
            claim(entry["id"], profile_id)
            packages.append(entry)
        if packages:
            compiled["packages"] = packages
        for kind in ("residues", "dataRoots"):
            entries = []
            for entry in client.get(kind, []):
                claim(entry["id"], profile_id)
                entries.append({**{k: v for k, v in entry.items() if k != "path"},
                                "path": compile_install_path(entry["path"], platform)})
            if entries:
                compiled[kind] = entries
        if len(compiled) == 1:
            raise ValueError(f"install entry for {profile_id!r} declares nothing")
        clients.append(compiled)
    return clients


def install_swift_source(catalogs):
    def encode(value):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))

    lines = [
        "// Generated by scripts/generate-built-in-rules.py. Edit the JSON packs in rules/install/.",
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


def install_outputs(catalogs):
    schema = read_json(INSTALL_SCHEMA)
    Draft202012Validator.check_schema(schema)
    validator = Draft202012Validator(schema)
    compiled = {platform: [] for platform in ROOTS}
    for platform in ROOTS:
        path = INSTALL_DIR / f"{platform}.json"
        if not path.exists():
            continue
        pack = read_json(path)
        try:
            validator.validate(pack)
        except ValidationError as error:
            location = ".".join(map(str, error.absolute_path))
            raise ValueError(f"install/{path.name}:{location}: {error.message}") from error
        compiled[platform] = build_install_catalog(platform, pack, {p["id"] for p in catalogs[platform]})
    return {INSTALL_OUTPUT: install_swift_source(compiled)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="verify the committed Swift catalog is current")
    args = parser.parse_args()
    try:
        schema = read_json(SCHEMA)
        Draft202012Validator.check_schema(schema)
        validator = Draft202012Validator(schema)
        packs = []
        for path in sorted((REPO / "rules").glob("*.json")):
            pack = read_json(path)
            try:
                validator.validate(pack)
            except ValidationError as error:
                location = ".".join(map(str, error.absolute_path))
                raise ValueError(f"{path.name}:{location}: {error.message}") from error
            packs.append(pack)
        if not packs:
            raise ValueError("no built-in rule packs found in rules/")
        catalogs = build_catalog(packs)
        tokens = client_token_map(catalogs)
        outputs = {
            OUTPUT: swift_source(catalogs),
            TS_OUTPUT: ts_source(tokens, css_accent_tokens(tokens), logo_specs(tokens)),
            **install_outputs(catalogs),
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
