#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

extension SessionMetadataReader {
    func loadWorkBuddyIndex(
        into index: inout ClientSessionIndex,
        homeDirectory: URL,
        safetyGuard: SafetyGuard,
        fileManager: FileManager
    ) {
        let candidates = [
            homeDirectory.appendingPathComponent(".workbuddy/workbuddy.db"),
            homeDirectory.appendingPathComponent(".workbuddy-ai/workbuddy.db")
        ]
        for dbURL in candidates where fileManager.fileExists(atPath: PlatformPath.fileSystemPath(for: dbURL)) {
            ReadOnlySQLiteReader.withReadOnlyDatabase(at: dbURL, platform: platform) { db in
                let rows = ReadOnlySQLiteReader.queryStringRows(
                    db: db,
                    sql: "SELECT id, cwd, SUBSTR(title, 1, 256), SUBSTR(custom_title, 1, 256) FROM sessions ORDER BY updated_at DESC LIMIT \(ReadOnlySQLiteReader.defaultRowLimit)",
                    columnCount: 4
                )
                for row in rows {
                    guard let id = Self.nonBlank(row[0]) else { continue }
                    let cwd = Self.nonBlank(row[1])
                    let customTitle = row[3].flatMap { Self.sanitizeDatabaseTitle($0) }
                    let title = customTitle ?? row[2].flatMap { Self.sanitizeDatabaseTitle($0) }
                    let projectName = cwd.flatMap { Self.projectName(fromPath: $0) }
                    let record = SessionRecord(
                        title: title,
                        projectName: projectName,
                        workspacePath: cwd
                    )
                    index.register(
                        sessionID: id,
                        workspacePath: cwd,
                        record: record,
                        preferExisting: true
                    )
                }
            }
        }
    }
}
