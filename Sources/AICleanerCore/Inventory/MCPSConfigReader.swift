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
            return readTOML(text: text, source: source)   // Task 3 实现；本任务先返回 .parseError 桩
        case .json, .jsonc:
            return readJSON(text: text, jsonc: format == .jsonc, source: source)
        }
    }

    // MARK: - JSON / JSONC

    static func readJSON(text: String, jsonc: Bool, source: ResolvedInventorySource) -> Output {
        let body = jsonc ? stripJSONC(text) : text
        guard let root = try? JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any] else {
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
        let patterns = [
            #"^sk-[A-Za-z0-9_-]{20,}$"#,
            #"^(ghp_|gho_|github_pat_)[A-Za-z0-9_]+$"#,
            #"^xox[baprs]-[A-Za-z0-9-]+$"#,
            #"^AKIA[0-9A-Z]{16}$"#,
            #"^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$"#,
        ]
        for pattern in patterns where s.range(of: pattern, options: .regularExpression) != nil {
            return "<redacted>"
        }
        return nil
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

    // MARK: - TOML 子集（Task 3 替换此桩）
    static func readTOML(text: String, source: ResolvedInventorySource) -> Output {
        Output(servers: [], status: .parseError)
    }
}
