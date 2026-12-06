#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// 只读解析一个 `mcpConfig` 源并产出已脱敏的 `MCPServerEntry`。原文（env/headers 值、密钥参数、URL query）永不出本类型。
public enum MCPSConfigReader {
    public static let maxConfigBytes: Int = 2 * 1024 * 1024
    private static let readChunkSize = 64 * 1024

    public struct Output: Sendable, Equatable {
        public let servers: [MCPServerEntry]
        public let status: InventorySourceStatus

        public init(servers: [MCPServerEntry], status: InventorySourceStatus) {
            self.servers = servers
            self.status = status
        }
    }

    struct ServerTable {
        let name: String
        let scope: String
        let projectPath: String?
        let table: [String: Any]
    }

    public static func read(source: ResolvedInventorySource, platform: any PlatformAdapter) -> Output {
        guard let format = source.format else { return Output(servers: [], status: .parseError) }
        guard let reader = platform.openReadOnlyRegularFile(at: source.url) else {
            return Output(servers: [], status: .unreadable)
        }
        let data = readAllData(from: reader, maxBytes: maxConfigBytes)
        guard !data.isEmpty else { return Output(servers: [], status: .empty) }
        let text = String(decoding: data, as: UTF8.self)

        switch format {
        case .toml:
            return readTOML(text: text, source: source)
        case .json, .jsonc:
            return readJSON(text: text, jsonc: format == .jsonc, source: source)
        }
    }

    // MARK: - JSON / JSONC

    static func readJSON(text: String, jsonc: Bool, source: ResolvedInventorySource) -> Output {
        let body = jsonc ? stripJSONC(text) : text
        guard let root = CoreJSONValue.decodeObject(from: Data(body.utf8)) else {
            return Output(servers: [], status: .parseError)
        }
        var tables: [ServerTable] = []
        for expr in source.servers {
            tables.append(contentsOf: evaluateServersExpression(expr, root: root))
        }
        guard !tables.isEmpty else { return Output(servers: [], status: .empty) }

        var seen = Set<String>()
        var entries: [MCPServerEntry] = []
        let configPath = PlatformPath.normalize(source.url)
        for table in tables where seen.insert("\(table.scope)|\(table.projectPath ?? "")|\(table.name)").inserted {
            if let entry = entry(fromTable: table, sourceID: source.sourceID, clientID: source.clientID, configPath: configPath) {
                entries.append(entry)
            }
        }
        let sorted = entries.sorted(by: lexLess)
        return Output(servers: sorted, status: sorted.isEmpty ? .empty : .ok)
    }

    private static func lexLess(_ a: MCPServerEntry, _ b: MCPServerEntry) -> Bool {
        if a.scope != b.scope { return a.scope < b.scope }
        let pa = a.projectPath ?? ""
        let pb = b.projectPath ?? ""
        if pa != pb { return pa.utf8.lexicographicallyPrecedes(pb.utf8) }
        return a.name.utf8.lexicographicallyPrecedes(b.name.utf8)
    }

    /// 剥离 `//`、`/* */` 注释与尾逗号；字符串内部（含转义）原样保留。
    static func stripJSONC(_ text: String) -> String {
        var out = ""
        out.reserveCapacity(text.count)
        var chars = Array(text.unicodeScalars)
        chars.append(" ")   // 哨兵，简化边界判断
        var i = 0
        var inString = false
        while i < chars.count - 1 {
            let c = chars[i]
            if inString {
                out.unicodeScalars.append(c)
                if c == "\\" {
                    out.unicodeScalars.append(chars[i + 1])
                    i += 2
                    continue
                }
                if c == "\"" { inString = false }
                i += 1
                continue
            }
            if c == "\"" {
                inString = true
                out.unicodeScalars.append(c)
                i += 1
                continue
            }
            if c == "/", chars[i + 1] == "/" {
                while i < chars.count - 1, chars[i] != "\n" { i += 1 }
                continue
            }
            if c == "/", chars[i + 1] == "*" {
                i += 2
                while i < chars.count - 1, !(chars[i] == "*" && chars[i + 1] == "/") { i += 1 }
                i = min(i + 2, chars.count - 1)
                continue
            }
            out.unicodeScalars.append(c)
            i += 1
        }
        return removeTrailingCommas(out)
    }

    /// 去掉 `}` / `]` 前的尾逗号（跳过中间空白）。
    private static func removeTrailingCommas(_ s: String) -> String {
        var out = ""
        out.reserveCapacity(s.count)
        let chars = Array(s)
        var i = 0
        var inString = false
        while i < chars.count {
            let ch = chars[i]
            if inString {
                out.append(ch)
                if ch == "\\", i + 1 < chars.count {
                    out.append(chars[i + 1])
                    i += 2
                    continue
                }
                if ch == "\"" { inString = false }
                i += 1
                continue
            }
            if ch == "\"" {
                inString = true
                out.append(ch)
                i += 1
                continue
            }
            if ch == "," {
                var j = i + 1
                while j < chars.count, chars[j].isWhitespace { j += 1 }
                if j < chars.count, chars[j] == "}" || chars[j] == "]" {
                    i += 1
                    continue
                }
            }
            out.append(ch)
            i += 1
        }
        return out
    }

    // MARK: - servers 表达式

    /// 「点号分隔键名」+ 一个 `*`。`*` 必须是倒数第二段（表示该层每个对象都是容器，键名作为 projectPath）。
    static func evaluateServersExpression(_ expr: String, root: [String: Any]) -> [ServerTable] {
        let parts = expr.split(separator: ".").map(String.init)
        guard parts.count >= 1, !parts.contains("*") || parts.firstIndex(of: "*") == parts.count - 2 else { return [] }

        var containers: [(value: Any, scope: String, projectPath: String?)] = [(root, "user", nil)]
        for (index, part) in parts.enumerated() {
            let isWildcard = part == "*"
            let wildcardProvidesProject = isWildcard && index == parts.count - 2
            var next: [(value: Any, scope: String, projectPath: String?)] = []
            for container in containers {
                guard let dict = container.value as? [String: Any] else { continue }
                if isWildcard {
                    for (key, value) in dict {
                        next.append((value, wildcardProvidesProject ? "project" : container.scope, wildcardProvidesProject ? key : container.projectPath))
                    }
                } else if let value = dict[part] {
                    next.append((value, container.scope, container.projectPath))
                }
            }
            containers = next
            if containers.isEmpty { return [] }
        }

        var result: [ServerTable] = []
        for container in containers {
            guard let servers = container.value as? [String: Any] else { continue }
            for (name, value) in servers {
                guard let table = value as? [String: Any] else { continue }
                result.append(ServerTable(name: name, scope: container.scope, projectPath: container.projectPath, table: table))
            }
        }
        return result
    }

    // MARK: - 条目构造

    static func entry(fromTable st: ServerTable, sourceID: String, clientID: String, configPath: String) -> MCPServerEntry? {
        let table = st.table
        let url: String? = (table["url"] as? String).map(redactURL)

        var command: String?
        var args: [String] = []
        if let single = table["command"] as? String {
            command = single
            // 字符串型 command 的 args 存在于独立的 "args" 数组字段；数组型 command 的 argv 已在下方拆出。
            if let argArray = table["args"] as? [Any] {
                args = argArray.compactMap { $0 as? String }
            }
        } else if let array = table["command"] as? [Any], let first = array.first as? String {
            command = first
            args = array.dropFirst().compactMap { $0 as? String }
        }

        let transport: MCPTransport
        if let url {
            let type = (table["type"] as? String)?.lowercased()
            transport = (type == "sse" || url.hasSuffix("/sse")) ? .sse : .http
        } else if command != nil {
            transport = .stdio
        } else {
            return nil
        }

        let isDisabled = (table["disabled"] as? Bool) == true || (table["enabled"] as? Bool) == false
        let entryID = CoreSHA256.hexDigest(of: Data("\(sourceID)|\(st.scope)|\(st.projectPath ?? "")|\(st.name)".utf8))

        return MCPServerEntry(
            entryID: entryID,
            sourceID: sourceID,
            clientID: clientID,
            name: st.name,
            transport: transport,
            command: command,
            args: redactArgs(args),
            url: url,
            envKeys: (table["env"] as? [String: Any])?.keys.sorted() ?? [],
            headerKeys: (table["headers"] as? [String: Any])?.keys.sorted() ?? [],
            scope: st.scope,
            projectPath: st.projectPath,
            configPath: configPath,
            status: .unknown,
            statusReason: isDisabled ? "disabled" : nil
        )
    }

    // MARK: - 脱敏

    private static let sensitiveKeyFragments = ["key", "token", "secret", "password", "passwd", "pwd", "auth", "credential", "cookie", "session", "apikey", "bearer"]

    /// 两层：① 键名命中敏感词表（`--flag=value` / `--flag value`）→ 值掩码；② 裸值仅匹配高置信度密钥模式；其余原样保留。
    static func redactArgs(_ args: [String]) -> [String] {
        var out: [String] = []
        out.reserveCapacity(args.count)
        var redactNext = false
        for arg in args {
            if redactNext {
                if arg.hasPrefix("-") {
                    out.append(arg)
                } else {
                    out.append("<redacted>")
                }
                redactNext = false
                continue
            }

            if let eq = arg.firstIndex(of: "=") {
                let keyPart = String(arg[..<eq])
                let valuePart = String(arg[arg.index(after: eq)...])
                if isSensitiveKey(keyPart), !valuePart.isEmpty {
                    out.append(keyPart + "=<redacted>")
                    continue
                }
            }

            if arg.hasPrefix("-"), isSensitiveKey(String(arg.drop(while: { $0 == "-" }))) {
                out.append(arg)
                redactNext = true
                continue
            }

            if let masked = maskBareSecret(arg) {
                out.append(masked)
                continue
            }

            out.append(arg)
        }
        return out
    }

    private static func isSensitiveKey(_ raw: String) -> Bool {
        let normalized = raw
            .drop(while: { $0 == "-" })
            .lowercased()
            .replacingOccurrences(of: "_", with: "")
            .replacingOccurrences(of: "-", with: "")
        return sensitiveKeyFragments.contains { normalized.contains($0) }
    }

    static func redactURL(_ url: String) -> String {
        // Fail closed：URLComponents 无法解析的 URL 一律返回保守掩码，绝不能原样放行可能携带的 userinfo / query。
        guard var components = URLComponents(string: url) else { return "<redacted>" }
        if components.user != nil || components.password != nil {
            components.user = "<redacted>"
            components.password = nil
        }
        if let items = components.queryItems {
            components.queryItems = items.map { URLQueryItem(name: $0.name, value: "<redacted>") }
        }
        // `URLComponents.string` 会把掩码的尖括号百分号编码为 %3C / %3E；仅还原掩码本身，其余转义保持不变。
        // 同样 fail closed：`string` 为 nil 时不得回退到原始输入。
        guard let string = components.string else { return "<redacted>" }
        return string.replacingOccurrences(of: "%3Credacted%3E", with: "<redacted>")
    }

    private static func maskBareSecret(_ s: String) -> String? {
        if s.hasPrefix("Bearer "), s.count > 7 { return "Bearer <redacted>" }
        if matchesBareSecretPattern(s) {
            return "<redacted>"
        }
        return nil
    }

    /// 纯 Swift ASCII 校验（不依赖 `Foundation` 正则/ICU，保证 macOS/Linux/Windows `FoundationEssentials` 编译与行为一致）。
    private static func matchesBareSecretPattern(_ s: String) -> Bool {
        let bytes = Array(s.utf8)

        // 1. ^sk-[A-Za-z0-9_-]{20,}$
        if s.hasPrefix("sk-"), bytes.count >= 23, bytes.dropFirst(3).allSatisfy(isASCIIWordOrHyphen) {
            return true
        }
        // 2. ^(ghp_|gho_|github_pat_)[A-Za-z0-9_]+$
        for prefix in ["ghp_", "gho_", "github_pat_"] where s.hasPrefix(prefix) {
            let rest = bytes.dropFirst(prefix.utf8.count)
            if !rest.isEmpty, rest.allSatisfy(isASCIIWord) {
                return true
            }
        }
        // 3. ^xox[baprs]-[A-Za-z0-9-]+$
        for prefix in ["xoxb-", "xoxa-", "xoxp-", "xoxr-", "xoxs-"] where s.hasPrefix(prefix) {
            let rest = bytes.dropFirst(prefix.utf8.count)
            if !rest.isEmpty, rest.allSatisfy(isASCIIAlnumOrHyphen) {
                return true
            }
        }
        // 4. ^AKIA[0-9A-Z]{16}$
        if s.hasPrefix("AKIA"), bytes.count == 20, bytes.dropFirst(4).allSatisfy(isASCIIUpperOrDigit) {
            return true
        }
        // 5. ^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$
        if s.hasPrefix("eyJ") {
            let segments = bytes.split(separator: UInt8(ascii: "."), omittingEmptySubsequences: false)
            if segments.count == 3,
               segments[0].count > 3,
               !segments[1].isEmpty,
               !segments[2].isEmpty,
               segments.allSatisfy({ $0.allSatisfy(isASCIIWordOrHyphen) }) {
                return true
            }
        }
        return false
    }

    private static func isASCIIUpperOrDigit(_ b: UInt8) -> Bool {
        (b >= 48 && b <= 57) || (b >= 65 && b <= 90)
    }

    private static func isASCIIAlnum(_ b: UInt8) -> Bool {
        isASCIIUpperOrDigit(b) || (b >= 97 && b <= 122)
    }

    private static func isASCIIWord(_ b: UInt8) -> Bool {
        isASCIIAlnum(b) || b == UInt8(ascii: "_")
    }

    private static func isASCIIAlnumOrHyphen(_ b: UInt8) -> Bool {
        isASCIIAlnum(b) || b == UInt8(ascii: "-")
    }

    private static func isASCIIWordOrHyphen(_ b: UInt8) -> Bool {
        isASCIIWord(b) || b == UInt8(ascii: "-")
    }

    // MARK: - 读取

    private static func readAllData(from reader: any ReadOnlyFileReader, maxBytes: Int) -> Data {
        defer { reader.close() }
        var result = Data()
        while result.count < maxBytes {
            let count = min(readChunkSize, maxBytes - result.count)
            guard let chunk = reader.read(upToCount: count), !chunk.isEmpty else { break }
            result.append(chunk)
        }
        return result
    }

    // MARK: - TOML 子集（§9.2）

    private struct TOMLServerTable {
        var values: [String: Any] = [:]
        var envKeys: [String] = []
        var headerKeys: [String] = []
        var malformed = false
    }

    static func readTOML(text: String, source: ResolvedInventorySource) -> Output {
        let prefix = source.servers.first ?? "mcp_servers"
        var tables: [String: TOMLServerTable] = [:]
        var currentName: String?
        var currentSubtable: String?      // "env" | "headers" | nil
        var pendingArray: (server: String, key: String, items: [String])?
        var sawPrefixTable = false

        func finishPendingArray() {
            guard let pending = pendingArray else { return }
            tables[pending.server]?.values[pending.key] = pending.items
            pendingArray = nil
        }

        // 按行切分必须用 `isNewline`：Swift 把 `\r\n` 当作单个 Character（不等于 "\n"），
        // 用 `separator: "\n"` 会让整份 CRLF 文件变成"一行"，表头/值全部失效（Windows 上的 config.toml 就是 CRLF）。
        for rawLine in text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline) {
            // `.trimmedWhitespaceAndNewlines()`：吃掉 CRLF 文件行尾的 `\r`，否则 `[...]\r` 不满足 hasSuffix("]")，整份 Windows 配置会被静默判为 .empty。
            let line = stripTOMLComment(String(rawLine)).trimmedWhitespaceAndNewlines()
            if line.isEmpty { continue }

            // 表头
            if line.hasPrefix("["), line.hasSuffix("]"), !line.hasPrefix("[[") {
                finishPendingArray()
                let inner = String(line.dropFirst().dropLast())
                let header = parseTOMLTableHeader(inner, prefix: prefix)
                guard let header else { currentName = nil; currentSubtable = nil; continue }
                sawPrefixTable = true
                currentName = header.server
                currentSubtable = header.subtable
                if tables[header.server] == nil { tables[header.server] = TOMLServerTable() }
                continue
            }
            if line.hasPrefix("[[") {
                finishPendingArray()
                currentName = nil
                currentSubtable = nil
                continue
            }

            // 多行数组：续行（必须先于 `key = value` 拆分——续行是单独一个元素，不含 `=`）
            if var pending = pendingArray {
                if line == "]" {
                    tables[pending.server]?.values[pending.key] = pending.items
                    pendingArray = nil
                    continue
                }
                let item = line.trimmed(character: ",")
                    .trimmedHorizontalWhitespace()
                if !item.isEmpty {
                    if let parsed = parseTOMLString(item) {
                        pending.items.append(parsed)
                    } else {
                        tables[pending.server]?.malformed = true
                        pendingArray = nil
                        continue
                    }
                }
                pendingArray = pending
                continue
            }

            // 键值
            guard let server = currentName, let eq = line.firstIndex(of: "=") else { continue }
            let key = String(line[..<eq]).trimmedHorizontalWhitespace()
            let rawValue = String(line[line.index(after: eq)...]).trimmedHorizontalWhitespace()
            guard !key.isEmpty else { continue }

            if let subtable = currentSubtable {
                if subtable == "env" { tables[server]?.envKeys.append(key) } else { tables[server]?.headerKeys.append(key) }
                continue
            }

            // 多行数组：开头
            if rawValue == "[" {
                pendingArray = (server, key, [])
                continue
            }

            if rawValue.hasPrefix("{") || rawValue.hasPrefix("\"\"\"") || rawValue.hasPrefix("'''") {
                tables[server]?.malformed = true
                continue
            }
            if rawValue.hasPrefix("[") {
                if let items = parseTOMLInlineArray(rawValue) {
                    tables[server]?.values[key] = items
                } else {
                    tables[server]?.malformed = true
                }
                continue
            }
            if let parsed = parseTOMLString(rawValue) {
                tables[server]?.values[key] = parsed
            } else if rawValue == "true" {
                tables[server]?.values[key] = true
            } else if rawValue == "false" {
                tables[server]?.values[key] = false
            } else if Double(rawValue.replacingOccurrences(of: "_", with: "")) != nil {
                // 整数/浮点：读到后忽略
            } else {
                tables[server]?.malformed = true
            }
        }
        finishPendingArray()

        guard sawPrefixTable else { return Output(servers: [], status: .empty) }

        var entries: [MCPServerEntry] = []
        let configPath = PlatformPath.normalize(source.url)
        for (name, table) in tables where !table.malformed {
            var merged = table.values
            // 重复键（TOML 本身禁止，但用户文件可能写坏）只能去重，绝不能让 `uniqueKeysWithValues` 触发运行时 trap。
            if !table.envKeys.isEmpty {
                merged["env"] = Dictionary(table.envKeys.map { ($0, "") }, uniquingKeysWith: { first, _ in first })
            }
            if !table.headerKeys.isEmpty {
                merged["headers"] = Dictionary(table.headerKeys.map { ($0, "") }, uniquingKeysWith: { first, _ in first })
            }
            let st = ServerTable(name: name, scope: "user", projectPath: nil, table: merged)
            if let entry = entry(fromTable: st, sourceID: source.sourceID, clientID: source.clientID, configPath: configPath) {
                entries.append(entry)
            }
        }
        let sorted = entries.sorted { $0.name.utf8.lexicographicallyPrecedes($1.name.utf8) }
        return Output(servers: sorted, status: sorted.isEmpty ? .empty : .ok)
    }

    struct TOMLTableHeader {
        let server: String
        let subtable: String?     // "env" | "headers" | nil
    }

    /// 解析 `[a.b."c.d"]` 这类表头。只在引号内允许点号；引号外的点号是分段符。
    /// 若最后一段是 `env` / `headers`，它是子表名；其余段用 `.` 拼回 server 名。
    static func parseTOMLTableHeader(_ inner: String, prefix: String) -> TOMLTableHeader? {
        var segments: [String] = []
        var current = ""
        var inQuotes = false
        for ch in inner {
            if ch == "\"" {
                inQuotes.toggle()
                continue
            }
            if ch == "." && !inQuotes {
                segments.append(current.trimmedHorizontalWhitespace())
                current = ""
                continue
            }
            current.append(ch)
        }
        segments.append(current.trimmedHorizontalWhitespace())
        guard segments.first == prefix, segments.count >= 2 else { return nil }

        let rest = segments.dropFirst().map { $0.replacingOccurrences(of: "\"", with: "") }
        let subtableNames: Set<String> = ["env", "headers"]
        if rest.count >= 2, let last = rest.last, subtableNames.contains(last) {
            return TOMLTableHeader(server: rest.dropLast().joined(separator: "."), subtable: last)
        }
        // 引号内带点号且以 .env / .headers 结尾：[mcp_servers."node_repl.env"]
        if rest.count == 1, let only = rest.first, let dot = only.lastIndex(of: "."), subtableNames.contains(String(only[only.index(after: dot)...])) {
            return TOMLTableHeader(server: String(only[..<dot]), subtable: String(only[only.index(after: dot)...]))
        }
        return TOMLTableHeader(server: rest.joined(separator: "."), subtable: nil)
    }

    /// 单一状态机：记录当前所处的引号种类（`"` 或 `'`），而不是两个独立布尔——
    /// 否则 `"it's"` 里的撇号会让单引号状态误开。字面量字符串（`'`）内 `\` 不是转义。
    private static func stripTOMLComment(_ line: String) -> String {
        var quote: Character?
        var out = ""
        var previous: Character = " "
        for ch in line {
            if let open = quote {
                if ch == open && !(open == "\"" && previous == "\\") { quote = nil }
            } else if ch == "\"" || ch == "'" {
                quote = ch
            }
            if ch == "#" && quote == nil { return out }
            out.append(ch)
            previous = ch
        }
        return out
    }

    private static func parseTOMLString(_ raw: String) -> String? {
        let t = raw.trimmedHorizontalWhitespace()
        if t.hasPrefix("\""), t.hasSuffix("\""), t.count >= 2 {
            let inner = String(t.dropFirst().dropLast())
            return inner.replacingOccurrences(of: "\\\"", with: "\"").replacingOccurrences(of: "\\\\", with: "\\")
        }
        if t.hasPrefix("'"), t.hasSuffix("'"), t.count >= 2 {
            return String(t.dropFirst().dropLast())
        }
        return nil
    }

    /// 行内数组只接受字符串元素；遇到非字符串元素返回 nil（调用方标 malformed）。
    private static func parseTOMLInlineArray(_ raw: String) -> [String]? {
        var t = raw.trimmedHorizontalWhitespace()
        guard t.hasPrefix("["), t.hasSuffix("]") else { return nil }
        t = String(t.dropFirst().dropLast())
        if t.trimmedHorizontalWhitespace().isEmpty { return [] }
        var items: [String] = []
        var current = ""
        var inString = false
        for ch in t {
            if ch == "\"" {
                inString.toggle()
                current.append(ch)
                continue
            }
            if ch == "," && !inString {
                let piece = current.trimmedHorizontalWhitespace()
                if !piece.isEmpty {
                    guard let parsed = parseTOMLString(piece) else { return nil }
                    items.append(parsed)
                }
                current = ""
                continue
            }
            current.append(ch)
        }
        let piece = current.trimmedHorizontalWhitespace()
        if !piece.isEmpty {
            guard let parsed = parseTOMLString(piece) else { return nil }
            items.append(parsed)
        }
        return items
    }
}
