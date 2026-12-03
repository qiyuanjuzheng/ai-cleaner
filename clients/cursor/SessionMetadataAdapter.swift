#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

extension SessionMetadataReader {
    func readCursorChatDirectory(
        _ dirURL: URL,
        sessionIndex: ClientSessionIndex,
        fileManager: FileManager
    ) -> SessionItemMetadata? {
        // Cursor CLI 会话目录中可能包含 store.db（meta 表 key='0' 为十六进制编码 JSON）
        let storeDBs = Self.findBoundedMetadataFiles(
            in: dirURL,
            maxDepth: 2,
            maxFiles: 4,
            extensions: ["db"],
            fileManager: fileManager
        ).filter { $0.lastPathComponent == "store.db" }

        for dbURL in storeDBs {
            if let record = ReadOnlySQLiteReader.withReadOnlyDatabase(at: dbURL, platform: platform, { db -> SessionRecord? in
                let rows = ReadOnlySQLiteReader.queryStringRows(
                    db: db,
                    sql: "SELECT value FROM meta WHERE key = '0' LIMIT 1",
                    columnCount: 1,
                    rowLimit: 1
                )
                guard let raw = rows.first?.first ?? nil else { return nil }
                let jsonData = Self.decodeHexData(raw) ?? Data(raw.utf8)
                guard let json = Self.parseJSON(jsonData) else { return nil }
                let name = (json["name"] as? String).flatMap { Self.sanitizeDatabaseTitle($0) }
                let cwd = Self.nonBlank(json["cwd"]) ?? Self.nonBlank(json["workspace"])
                let project = cwd.flatMap { Self.projectName(fromPath: $0) }
                guard name != nil || project != nil else { return nil }
                return SessionRecord(title: name, projectName: project, workspacePath: cwd)
            }) ?? nil {
                let title = record.bestTitle
                return SessionItemMetadata(
                    displayName: [record.projectName, title ?? dirURL.lastPathComponent].compactMap { $0 }.joined(separator: " · "),
                    title: title,
                    projectName: record.projectName,
                    resolvedRecord: record
                )
            }
        }
        return nil
    }

    static func decodeHexData(_ hex: String) -> Data? {
        let trimmed = hex.trimmedWhitespaceAndNewlines()
        guard trimmed.count >= 2, trimmed.count.isMultiple(of: 2) else { return nil }
        var bytes: [UInt8] = []
        bytes.reserveCapacity(trimmed.count / 2)
        var idx = trimmed.startIndex
        while idx < trimmed.endIndex {
            let next = trimmed.index(idx, offsetBy: 2)
            guard let byte = UInt8(trimmed[idx..<next], radix: 16) else { return nil }
            bytes.append(byte)
            idx = next
        }
        return Data(bytes)
    }
}
