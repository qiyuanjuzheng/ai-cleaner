use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::{Map, Value};

use crate::inventory::models::{
    InventorySourceStatus, McpConfigFormat, McpHealthStatus, McpServerEntry, McpTransport,
    ResolvedInventorySource,
};
use crate::platform::{PlatformAdapter, PlatformPath, ReadOnlyFileReader};
use crate::utilities::sha256_hex;

/// 只读解析一个 `mcpConfig` 源并产出已脱敏的 `McpServerEntry`（1:1 port of Swift `MCPSConfigReader`）。
/// 原文（env/headers 值、密钥参数、URL query）永不出本类型。
pub struct McpConfigReader;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpConfigReadOutput {
    pub servers: Vec<McpServerEntry>,
    pub status: InventorySourceStatus,
}

struct ServerTable {
    name: String,
    scope: String,
    project_path: Option<String>,
    table: Map<String, Value>,
}

#[derive(Default)]
struct TomlServerTable {
    values: Map<String, Value>,
    env_keys: Vec<String>,
    header_keys: Vec<String>,
    malformed: bool,
}

struct TomlTableHeader {
    server: String,
    subtable: Option<String>, // "env" | "headers" | None
}

impl McpConfigReader {
    pub const MAX_CONFIG_BYTES: usize = 2 * 1024 * 1024;
    const READ_CHUNK_SIZE: usize = 64 * 1024;

    const SENSITIVE_KEY_FRAGMENTS: &'static [&'static str] = &[
        "key",
        "token",
        "secret",
        "password",
        "passwd",
        "pwd",
        "auth",
        "credential",
        "cookie",
        "session",
        "apikey",
        "bearer",
    ];

    pub fn read(
        source: &ResolvedInventorySource,
        platform: &dyn PlatformAdapter,
    ) -> McpConfigReadOutput {
        let Some(format) = source.format else {
            return McpConfigReadOutput {
                servers: Vec::new(),
                status: InventorySourceStatus::ParseError,
            };
        };
        let Some(mut reader) = platform.open_read_only_regular_file(&source.path) else {
            return McpConfigReadOutput {
                servers: Vec::new(),
                status: InventorySourceStatus::Unreadable,
            };
        };
        let data = Self::read_all_data(reader.as_mut(), Self::MAX_CONFIG_BYTES);
        if data.is_empty() {
            return McpConfigReadOutput {
                servers: Vec::new(),
                status: InventorySourceStatus::Empty,
            };
        }
        let raw_text = String::from_utf8_lossy(&data);
        let text = raw_text.strip_prefix('\u{FEFF}').unwrap_or(&raw_text);

        match format {
            McpConfigFormat::Toml => Self::read_toml(text, source),
            McpConfigFormat::Json => Self::read_json(text, false, source),
            McpConfigFormat::Jsonc => Self::read_json(text, true, source),
        }
    }

    // MARK: - JSON / JSONC

    pub fn read_json(
        text: &str,
        jsonc: bool,
        source: &ResolvedInventorySource,
    ) -> McpConfigReadOutput {
        let body = if jsonc {
            Self::strip_jsonc(text)
        } else {
            text.to_string()
        };
        let Ok(Value::Object(root)) = serde_json::from_str::<Value>(&body) else {
            return McpConfigReadOutput {
                servers: Vec::new(),
                status: InventorySourceStatus::ParseError,
            };
        };
        let mut tables = Vec::new();
        for expr in &source.servers {
            tables.extend(Self::evaluate_servers_expression(expr, &root));
        }
        if tables.is_empty() {
            return McpConfigReadOutput {
                servers: Vec::new(),
                status: InventorySourceStatus::Empty,
            };
        }

        let mut seen: HashSet<String> = HashSet::new();
        let mut entries: Vec<McpServerEntry> = Vec::new();
        let config_path = PlatformPath::normalize_path(&source.path);
        for table in tables {
            let dedup = format!(
                "{}|{}|{}",
                table.scope,
                table.project_path.as_deref().unwrap_or(""),
                table.name
            );
            if !seen.insert(dedup) {
                continue;
            }
            if let Some(entry) =
                Self::entry_from_table(&table, &source.source_id, &source.client_id, &config_path)
            {
                entries.push(entry);
            }
        }
        entries.sort_by(Self::lex_cmp);
        let status = if entries.is_empty() {
            InventorySourceStatus::Empty
        } else {
            InventorySourceStatus::Ok
        };
        McpConfigReadOutput {
            servers: entries,
            status,
        }
    }

    fn lex_cmp(a: &McpServerEntry, b: &McpServerEntry) -> std::cmp::Ordering {
        a.scope
            .cmp(&b.scope)
            .then_with(|| {
                a.project_path
                    .as_deref()
                    .unwrap_or("")
                    .as_bytes()
                    .cmp(b.project_path.as_deref().unwrap_or("").as_bytes())
            })
            .then_with(|| a.name.as_bytes().cmp(b.name.as_bytes()))
    }

    /// 剥离 `//`、`/* */` 注释与尾逗号；字符串内部（含转义）原样保留。
    pub fn strip_jsonc(text: &str) -> String {
        let mut out = String::with_capacity(text.len());
        let mut chars: Vec<char> = text.chars().collect();
        chars.push(' ');
        let mut i = 0usize;
        let mut in_string = false;
        while i + 1 < chars.len() {
            let c = chars[i];
            if in_string {
                out.push(c);
                if c == '\\' {
                    out.push(chars[i + 1]);
                    i += 2;
                    continue;
                }
                if c == '"' {
                    in_string = false;
                }
                i += 1;
                continue;
            }
            if c == '"' {
                in_string = true;
                out.push(c);
                i += 1;
                continue;
            }
            if c == '/' && chars[i + 1] == '/' {
                while i + 1 < chars.len() && chars[i] != '\n' {
                    i += 1;
                }
                continue;
            }
            if c == '/' && chars[i + 1] == '*' {
                i += 2;
                while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                    i += 1;
                }
                i = (i + 2).min(chars.len() - 1);
                continue;
            }
            out.push(c);
            i += 1;
        }
        Self::remove_trailing_commas(&out)
    }

    fn remove_trailing_commas(s: &str) -> String {
        let mut out = String::with_capacity(s.len());
        let chars: Vec<char> = s.chars().collect();
        let mut i = 0usize;
        let mut in_string = false;
        while i < chars.len() {
            let ch = chars[i];
            if in_string {
                out.push(ch);
                if ch == '\\' && i + 1 < chars.len() {
                    out.push(chars[i + 1]);
                    i += 2;
                    continue;
                }
                if ch == '"' {
                    in_string = false;
                }
                i += 1;
                continue;
            }
            if ch == '"' {
                in_string = true;
                out.push(ch);
                i += 1;
                continue;
            }
            if ch == ',' {
                let mut j = i + 1;
                while j < chars.len() && chars[j].is_whitespace() {
                    j += 1;
                }
                if j < chars.len() && (chars[j] == '}' || chars[j] == ']') {
                    i += 1;
                    continue;
                }
            }
            out.push(ch);
            i += 1;
        }
        out
    }

    // MARK: - servers 表达式

    fn evaluate_servers_expression(expr: &str, root: &Map<String, Value>) -> Vec<ServerTable> {
        let parts: Vec<&str> = expr.split('.').filter(|s| !s.is_empty()).collect();
        if parts.is_empty() {
            return Vec::new();
        }
        if let Some(star_idx) = parts.iter().position(|&p| p == "*") {
            if parts.len() < 2 || star_idx != parts.len() - 2 {
                return Vec::new();
            }
        }

        let root_val = Value::Object(root.clone());
        let mut containers: Vec<(&Value, String, Option<String>)> =
            vec![(&root_val, "user".to_string(), None)];

        for (index, &part) in parts.iter().enumerate() {
            let is_wildcard = part == "*";
            let wildcard_provides_project = is_wildcard && index + 2 == parts.len();
            let mut next = Vec::new();
            for (value, scope, project_path) in &containers {
                let Some(dict) = value.as_object() else {
                    continue;
                };
                if is_wildcard {
                    for (key, child) in dict {
                        next.push((
                            child,
                            if wildcard_provides_project {
                                "project".to_string()
                            } else {
                                scope.clone()
                            },
                            if wildcard_provides_project {
                                Some(key.clone())
                            } else {
                                project_path.clone()
                            },
                        ));
                    }
                } else if let Some(child) = dict.get(part) {
                    next.push((child, scope.clone(), project_path.clone()));
                }
            }
            containers = next;
            if containers.is_empty() {
                return Vec::new();
            }
        }

        let mut result = Vec::new();
        for (value, scope, project_path) in containers {
            let Some(servers) = value.as_object() else {
                continue;
            };
            for (name, server_val) in servers {
                let Some(table) = server_val.as_object() else {
                    continue;
                };
                result.push(ServerTable {
                    name: name.clone(),
                    scope: scope.clone(),
                    project_path: project_path.clone(),
                    table: table.clone(),
                });
            }
        }
        result
    }

    // MARK: - 条目构造

    fn entry_from_table(
        st: &ServerTable,
        source_id: &str,
        client_id: &str,
        config_path: &str,
    ) -> Option<McpServerEntry> {
        let table = &st.table;
        let url = table
            .get("url")
            .and_then(Value::as_str)
            .map(Self::redact_url);

        let mut command: Option<String> = None;
        let mut args: Vec<String> = Vec::new();
        if let Some(single) = table.get("command").and_then(Value::as_str) {
            command = Some(single.to_string());
            if let Some(arr) = table.get("args").and_then(Value::as_array) {
                args = arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect();
            }
        } else if let Some(arr) = table.get("command").and_then(Value::as_array) {
            if let Some(first) = arr.first().and_then(Value::as_str) {
                command = Some(first.to_string());
                args = arr
                    .iter()
                    .skip(1)
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect();
            }
        }

        let transport = if let Some(ref u) = url {
            let ty = table
                .get("type")
                .and_then(Value::as_str)
                .map(str::to_lowercase);
            if ty.as_deref() == Some("sse") || u.ends_with("/sse") {
                McpTransport::Sse
            } else {
                McpTransport::Http
            }
        } else if command.is_some() {
            McpTransport::Stdio
        } else {
            return None;
        };

        let is_disabled = table.get("disabled").and_then(Value::as_bool) == Some(true)
            || table.get("enabled").and_then(Value::as_bool) == Some(false);
        let entry_id = sha256_hex(
            format!(
                "{}|{}|{}|{}",
                source_id,
                st.scope,
                st.project_path.as_deref().unwrap_or(""),
                st.name
            )
            .as_bytes(),
        );

        let mut env_keys: Vec<String> = table
            .get("env")
            .and_then(Value::as_object)
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();
        env_keys.sort();

        let mut header_keys: Vec<String> = table
            .get("headers")
            .and_then(Value::as_object)
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();
        header_keys.sort();

        Some(McpServerEntry {
            entry_id,
            source_id: source_id.to_string(),
            client_id: client_id.to_string(),
            name: st.name.clone(),
            transport,
            command,
            args: Self::redact_args(&args),
            url,
            env_keys,
            header_keys,
            scope: st.scope.clone(),
            project_path: st.project_path.clone(),
            config_path: config_path.to_string(),
            status: McpHealthStatus::Unknown,
            status_reason: is_disabled.then(|| "disabled".to_string()),
            status_reason_message: None,
            command_outside_path: false,
        })
    }

    // MARK: - 脱敏

    pub fn redact_args(args: &[String]) -> Vec<String> {
        let mut out = Vec::with_capacity(args.len());
        let mut redact_next = false;
        for arg in args {
            if redact_next {
                redact_next = false;
                if !arg.starts_with('-') {
                    out.push("<redacted>".to_string());
                    continue;
                }
            }

            if let Some(eq) = arg.find('=') {
                let key_part = &arg[..eq];
                let value_part = &arg[eq + 1..];
                if Self::is_sensitive_key(key_part) && !value_part.is_empty() {
                    out.push(format!("{key_part}=<redacted>"));
                    continue;
                }
            }

            if arg.starts_with('-') && Self::is_sensitive_key(arg.trim_start_matches('-')) {
                out.push(arg.clone());
                redact_next = true;
                continue;
            }

            if let Some(masked) = Self::mask_bare_secret(arg) {
                out.push(masked);
                continue;
            }

            out.push(arg.clone());
        }
        out
    }

    fn is_sensitive_key(raw: &str) -> bool {
        let normalized: String = raw
            .trim_start_matches('-')
            .to_lowercase()
            .chars()
            .filter(|&c| c != '_' && c != '-')
            .collect();
        Self::SENSITIVE_KEY_FRAGMENTS
            .iter()
            .any(|frag| normalized.contains(frag))
    }

    /// Fail-closed URL redaction matching Swift `URLComponents` behavior:
    /// - Rejects control chars / whitespace / illegal RFC 3986 chars / malformed `%XX` / invalid ports >65535 / invalid scheme / unclosed IPv6 -> `"<redacted>"`.
    /// - Redacts `user[:pass]@` to `<redacted>@`.
    /// - Redacts every query item value to `<redacted>` (`name=<redacted>`).
    pub fn redact_url(url: &str) -> String {
        if url.is_empty() || !Self::has_valid_uri_bytes_and_escapes(url) {
            return "<redacted>".to_string();
        }

        // Split fragment `#...`
        let (before_frag, fragment) = match url.find('#') {
            Some(idx) => (&url[..idx], Some(&url[idx + 1..])),
            None => (url, None),
        };
        if let Some(frag) = fragment {
            if frag.contains('[') || frag.contains(']') {
                return "<redacted>".to_string();
            }
        }
        // Split query `?...`
        let (before_query, query) = match before_frag.find('?') {
            Some(idx) => (&before_frag[..idx], Some(&before_frag[idx + 1..])),
            None => (before_frag, None),
        };
        if let Some(q) = query {
            if q.contains('[') || q.contains(']') {
                return "<redacted>".to_string();
            }
        }

        // Parse optional scheme (`ALPHA *( ALPHA / DIGIT / "+" / "-" / "." ) ":"`)
        let (scheme, after_scheme) = if let Some(colon) = before_query.find(':') {
            let candidate = &before_query[..colon];
            let valid_scheme = !candidate.is_empty()
                && candidate.as_bytes()[0].is_ascii_alphabetic()
                && candidate.bytes().all(|b| {
                    b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.')
                });
            if valid_scheme {
                (Some(candidate), &before_query[colon + 1..])
            } else {
                // If there's a colon before any slash and it's not a valid scheme, URLComponents fails.
                if !before_query[..colon].contains('/') {
                    return "<redacted>".to_string();
                }
                (None, before_query)
            }
        } else {
            (None, before_query)
        };

        let mut out = String::with_capacity(url.len() + 16);
        if let Some(sc) = scheme {
            out.push_str(sc);
            out.push(':');
        }

        if let Some(after_slashes) = after_scheme.strip_prefix("//") {
            let (authority, path) = match after_slashes.find('/') {
                Some(idx) => (&after_slashes[..idx], &after_slashes[idx..]),
                None => (after_slashes, ""),
            };
            if path.contains('[') || path.contains(']') {
                return "<redacted>".to_string();
            }
            let (has_userinfo, hostport) = match authority.rfind('@') {
                Some(idx) => (true, &authority[idx + 1..]),
                None => (false, authority),
            };
            if !Self::is_valid_hostport(hostport) {
                return "<redacted>".to_string();
            }
            out.push_str("//");
            if has_userinfo {
                out.push_str("<redacted>@");
            }
            out.push_str(hostport);
            out.push_str(path);
        } else {
            if after_scheme.contains('[') || after_scheme.contains(']') {
                return "<redacted>".to_string();
            }
            out.push_str(after_scheme);
        }

        if let Some(q) = query {
            out.push('?');
            if !q.is_empty() {
                let mut first = true;
                for pair in q.split('&') {
                    if !first {
                        out.push('&');
                    }
                    first = false;
                    let name = match pair.find('=') {
                        Some(eq) => &pair[..eq],
                        None => pair,
                    };
                    out.push_str(name);
                    out.push_str("=<redacted>");
                }
            }
        }

        if let Some(frag) = fragment {
            out.push('#');
            out.push_str(frag);
        }

        out
    }

    fn has_valid_uri_bytes_and_escapes(url: &str) -> bool {
        let bytes = url.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            let b = bytes[i];
            if b <= 0x20
                || b == 0x7F
                || matches!(b, b'<' | b'>' | b'"' | b'{' | b'}' | b'|' | b'\\' | b'^' | b'`')
            {
                return false;
            }
            if b == b'%' {
                if i + 2 >= bytes.len()
                    || !bytes[i + 1].is_ascii_hexdigit()
                    || !bytes[i + 2].is_ascii_hexdigit()
                {
                    return false;
                }
                i += 3;
                continue;
            }
            i += 1;
        }
        true
    }

    fn is_valid_hostport(hostport: &str) -> bool {
        if hostport.is_empty() {
            return true;
        }
        if let Some(rest) = hostport.strip_prefix('[') {
            let Some(close) = rest.find(']') else {
                return false;
            };
            let after = &rest[close + 1..];
            if after.is_empty() {
                return true;
            }
            let Some(port) = after.strip_prefix(':') else {
                return false;
            };
            return port.is_empty()
                || (port.bytes().all(|b| b.is_ascii_digit()) && port.parse::<u16>().is_ok());
        }
        if hostport.contains('[') || hostport.contains(']') {
            return false;
        }
        if let Some(colon) = hostport.rfind(':') {
            let host = &hostport[..colon];
            let port = &hostport[colon + 1..];
            if host.contains(':') {
                return false;
            }
            return port.is_empty()
                || (port.bytes().all(|b| b.is_ascii_digit()) && port.parse::<u16>().is_ok());
        }
        true
    }

    fn mask_bare_secret(s: &str) -> Option<String> {
        if s.starts_with("Bearer ") && s.len() > 7 {
            return Some("Bearer <redacted>".to_string());
        }
        if Self::matches_bare_secret_pattern(s) {
            return Some("<redacted>".to_string());
        }
        None
    }

    fn matches_bare_secret_pattern(s: &str) -> bool {
        let bytes = s.as_bytes();
        let is_upper_or_digit = |b: u8| b.is_ascii_digit() || b.is_ascii_uppercase();
        let is_alnum = |b: u8| b.is_ascii_alphanumeric();
        let is_word = |b: u8| is_alnum(b) || b == b'_';
        let is_alnum_or_hyphen = |b: u8| is_alnum(b) || b == b'-';
        let is_word_or_hyphen = |b: u8| is_word(b) || b == b'-';

        // 1. ^sk-[A-Za-z0-9_-]{20,}$
        if s.starts_with("sk-") && bytes.len() >= 23 && bytes[3..].iter().copied().all(is_word_or_hyphen)
        {
            return true;
        }
        // 2. ^(ghp_|gho_|github_pat_)[A-Za-z0-9_]+$
        for prefix in ["ghp_", "gho_", "github_pat_"] {
            if let Some(rest) = s.strip_prefix(prefix) {
                if !rest.is_empty() && rest.bytes().all(is_word) {
                    return true;
                }
            }
        }
        // 3. ^xox[baprs]-[A-Za-z0-9-]+$
        for prefix in ["xoxb-", "xoxa-", "xoxp-", "xoxr-", "xoxs-"] {
            if let Some(rest) = s.strip_prefix(prefix) {
                if !rest.is_empty() && rest.bytes().all(is_alnum_or_hyphen) {
                    return true;
                }
            }
        }
        // 4. ^AKIA[0-9A-Z]{16}$
        if s.starts_with("AKIA")
            && bytes.len() == 20
            && bytes[4..].iter().copied().all(is_upper_or_digit)
        {
            return true;
        }
        // 5. ^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$
        if s.starts_with("eyJ") {
            let segments: Vec<&[u8]> = bytes.split(|&b| b == b'.').collect();
            if segments.len() == 3
                && segments[0].len() > 3
                && !segments[1].is_empty()
                && !segments[2].is_empty()
                && segments
                    .iter()
                    .all(|seg| seg.iter().copied().all(is_word_or_hyphen))
            {
                return true;
            }
        }
        false
    }

    // MARK: - 读取

    fn read_all_data(reader: &mut dyn ReadOnlyFileReader, max_bytes: usize) -> Vec<u8> {
        let mut result = Vec::new();
        while result.len() < max_bytes {
            let count = Self::READ_CHUNK_SIZE.min(max_bytes - result.len());
            let Some(chunk) = reader.read_up_to(count) else {
                break;
            };
            if chunk.is_empty() {
                break;
            }
            result.extend_from_slice(&chunk);
        }
        result
    }

    // MARK: - TOML 子集

    pub fn read_toml(text: &str, source: &ResolvedInventorySource) -> McpConfigReadOutput {
        let prefix = source
            .servers
            .first()
            .map(String::as_str)
            .unwrap_or("mcp_servers");
        let mut tables: HashMap<String, TomlServerTable> = HashMap::new();
        let mut current_name: Option<String> = None;
        let mut current_subtable: Option<String> = None;
        let mut pending_array: Option<(String, String, Vec<String>)> = None;
        let mut saw_prefix_table = false;

        let finish_pending =
            |pending: &mut Option<(String, String, Vec<String>)>,
             tables: &mut HashMap<String, TomlServerTable>| {
                if let Some((server, key, items)) = pending.take() {
                    if let Some(tbl) = tables.get_mut(&server) {
                        tbl.values.insert(
                            key,
                            Value::Array(items.into_iter().map(Value::String).collect()),
                        );
                    }
                }
            };

        for raw_line in text.split('\n') {
            let stripped = Self::strip_toml_comment(raw_line.trim_end_matches('\r'));
            let line = stripped.trim();
            if line.is_empty() {
                continue;
            }

            // 表头
            if line.starts_with('[') && line.ends_with(']') && !line.starts_with("[[") {
                finish_pending(&mut pending_array, &mut tables);
                let inner = &line[1..line.len() - 1];
                let Some(header) = Self::parse_toml_table_header(inner, prefix) else {
                    current_name = None;
                    current_subtable = None;
                    continue;
                };
                saw_prefix_table = true;
                current_name = Some(header.server.clone());
                current_subtable = header.subtable;
                tables.entry(header.server).or_default();
                continue;
            }
            if line.starts_with("[[") {
                finish_pending(&mut pending_array, &mut tables);
                current_name = None;
                current_subtable = None;
                continue;
            }

            // 多行数组续行
            if let Some((server, key, mut items)) = pending_array.take() {
                if line == "]" {
                    if let Some(tbl) = tables.get_mut(&server) {
                        tbl.values.insert(
                            key,
                            Value::Array(items.into_iter().map(Value::String).collect()),
                        );
                    }
                    continue;
                }
                let item = line.trim_matches(',').trim_matches([' ', '\t']);
                if !item.is_empty() {
                    if let Some(parsed) = Self::parse_toml_string(item) {
                        items.push(parsed);
                    } else {
                        if let Some(tbl) = tables.get_mut(&server) {
                            tbl.malformed = true;
                        }
                        continue;
                    }
                }
                pending_array = Some((server, key, items));
                continue;
            }

            // 键值
            let Some(ref server) = current_name else {
                continue;
            };
            let Some(eq) = line.find('=') else {
                continue;
            };
            let key = line[..eq].trim_matches([' ', '\t']);
            let raw_value = line[eq + 1..].trim_matches([' ', '\t']);
            if key.is_empty() {
                continue;
            }

            if let Some(ref subtable) = current_subtable {
                if let Some(tbl) = tables.get_mut(server) {
                    if subtable == "env" {
                        tbl.env_keys.push(key.to_string());
                    } else {
                        tbl.header_keys.push(key.to_string());
                    }
                }
                continue;
            }

            if raw_value == "[" {
                pending_array = Some((server.clone(), key.to_string(), Vec::new()));
                continue;
            }

            if raw_value.starts_with('{')
                || raw_value.starts_with("\"\"\"")
                || raw_value.starts_with("'''")
            {
                if let Some(tbl) = tables.get_mut(server) {
                    tbl.malformed = true;
                }
                continue;
            }
            if raw_value.starts_with('[') {
                if let Some(items) = Self::parse_toml_inline_array(raw_value) {
                    if let Some(tbl) = tables.get_mut(server) {
                        tbl.values.insert(
                            key.to_string(),
                            Value::Array(items.into_iter().map(Value::String).collect()),
                        );
                    }
                } else if let Some(tbl) = tables.get_mut(server) {
                    tbl.malformed = true;
                }
                continue;
            }
            if let Some(parsed) = Self::parse_toml_string(raw_value) {
                if let Some(tbl) = tables.get_mut(server) {
                    tbl.values.insert(key.to_string(), Value::String(parsed));
                }
            } else if raw_value == "true" {
                if let Some(tbl) = tables.get_mut(server) {
                    tbl.values.insert(key.to_string(), Value::Bool(true));
                }
            } else if raw_value == "false" {
                if let Some(tbl) = tables.get_mut(server) {
                    tbl.values.insert(key.to_string(), Value::Bool(false));
                }
            } else if raw_value.replace('_', "").parse::<f64>().is_ok() {
                // 整数/浮点：读到后忽略
            } else if let Some(tbl) = tables.get_mut(server) {
                tbl.malformed = true;
            }
        }
        finish_pending(&mut pending_array, &mut tables);

        if !saw_prefix_table {
            return McpConfigReadOutput {
                servers: Vec::new(),
                status: InventorySourceStatus::Empty,
            };
        }

        let mut entries = Vec::new();
        let config_path = PlatformPath::normalize_path(&source.path);
        for (name, table) in tables {
            if table.malformed {
                continue;
            }
            let mut merged = table.values;
            if !table.env_keys.is_empty() {
                let mut env_obj = Map::new();
                for k in table.env_keys {
                    env_obj.entry(k).or_insert_with(|| Value::String(String::new()));
                }
                merged.insert("env".to_string(), Value::Object(env_obj));
            }
            if !table.header_keys.is_empty() {
                let mut hdr_obj = Map::new();
                for k in table.header_keys {
                    hdr_obj.entry(k).or_insert_with(|| Value::String(String::new()));
                }
                merged.insert("headers".to_string(), Value::Object(hdr_obj));
            }
            let st = ServerTable {
                name,
                scope: "user".to_string(),
                project_path: None,
                table: merged,
            };
            if let Some(entry) =
                Self::entry_from_table(&st, &source.source_id, &source.client_id, &config_path)
            {
                entries.push(entry);
            }
        }
        entries.sort_by(|a, b| a.name.as_bytes().cmp(b.name.as_bytes()));
        let status = if entries.is_empty() {
            InventorySourceStatus::Empty
        } else {
            InventorySourceStatus::Ok
        };
        McpConfigReadOutput {
            servers: entries,
            status,
        }
    }

    fn parse_toml_table_header(inner: &str, prefix: &str) -> Option<TomlTableHeader> {
        let mut segments: Vec<String> = Vec::new();
        let mut current = String::new();
        let mut in_quotes = false;
        for ch in inner.chars() {
            if ch == '"' {
                in_quotes = !in_quotes;
                continue;
            }
            if ch == '.' && !in_quotes {
                segments.push(current.trim_matches([' ', '\t']).to_string());
                current.clear();
                continue;
            }
            current.push(ch);
        }
        segments.push(current.trim_matches([' ', '\t']).to_string());
        if segments.first().map(String::as_str) != Some(prefix) || segments.len() < 2 {
            return None;
        }

        let rest: Vec<String> = segments[1..]
            .iter()
            .map(|s| s.replace('"', ""))
            .collect();
        let is_subtable = |s: &str| s == "env" || s == "headers";
        if rest.len() >= 2 {
            if let Some(last) = rest.last() {
                if is_subtable(last) {
                    return Some(TomlTableHeader {
                        server: rest[..rest.len() - 1].join("."),
                        subtable: Some(last.clone()),
                    });
                }
            }
        }
        if rest.len() == 1 {
            let only = &rest[0];
            if let Some(dot) = only.rfind('.') {
                let tail = &only[dot + 1..];
                if is_subtable(tail) {
                    return Some(TomlTableHeader {
                        server: only[..dot].to_string(),
                        subtable: Some(tail.to_string()),
                    });
                }
            }
        }
        Some(TomlTableHeader {
            server: rest.join("."),
            subtable: None,
        })
    }

    fn strip_toml_comment(line: &str) -> String {
        let mut quote: Option<char> = None;
        let mut out = String::with_capacity(line.len());
        let mut previous = ' ';
        for ch in line.chars() {
            if let Some(open) = quote {
                if ch == open && !(open == '"' && previous == '\\') {
                    quote = None;
                }
            } else if ch == '"' || ch == '\'' {
                quote = Some(ch);
            }
            if ch == '#' && quote.is_none() {
                return out;
            }
            out.push(ch);
            previous = ch;
        }
        out
    }

    fn parse_toml_string(raw: &str) -> Option<String> {
        let t = raw.trim_matches([' ', '\t']);
        if t.len() >= 2 && t.starts_with('"') && t.ends_with('"') {
            let inner = &t[1..t.len() - 1];
            return Some(inner.replace("\\\"", "\"").replace("\\\\", "\\"));
        }
        if t.len() >= 2 && t.starts_with('\'') && t.ends_with('\'') {
            return Some(t[1..t.len() - 1].to_string());
        }
        None
    }

    fn parse_toml_inline_array(raw: &str) -> Option<Vec<String>> {
        let t = raw.trim_matches([' ', '\t']);
        if !t.starts_with('[') || !t.ends_with(']') {
            return None;
        }
        let body = &t[1..t.len() - 1];
        if body.trim_matches([' ', '\t']).is_empty() {
            return Some(Vec::new());
        }
        let mut items = Vec::new();
        let mut current = String::new();
        let mut in_string = false;
        for ch in body.chars() {
            if ch == '"' {
                in_string = !in_string;
                current.push(ch);
                continue;
            }
            if ch == ',' && !in_string {
                let piece = current.trim_matches([' ', '\t']);
                if !piece.is_empty() {
                    items.push(Self::parse_toml_string(piece)?);
                }
                current.clear();
                continue;
            }
            current.push(ch);
        }
        let piece = current.trim_matches([' ', '\t']);
        if !piece.is_empty() {
            items.push(Self::parse_toml_string(piece)?);
        }
        Some(items)
    }
}

// Keep unused import check clean when BTreeMap is used in tests or extensions
#[allow(dead_code)]
fn _unused_marker(_: BTreeMap<String, String>) {}
