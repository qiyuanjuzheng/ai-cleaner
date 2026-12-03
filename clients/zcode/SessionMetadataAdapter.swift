#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

extension SessionMetadataReader {
    func loadZCodeIndex(
        into index: inout ClientSessionIndex,
        homeDirectory: URL,
        safetyGuard: SafetyGuard,
        fileManager: FileManager
    ) {
        let dbURL = homeDirectory.appendingPathComponent(".zcode/v2/tasks-index.sqlite")
        ReadOnlySQLiteReader.withReadOnlyDatabase(at: dbURL, platform: platform) { db in
            let taskRows = ReadOnlySQLiteReader.queryStringRows(
                db: db,
                sql: "SELECT task_id, SUBSTR(title, 1, 256), SUBSTR(cli_title, 1, 256), workspace_key, workspace_path, root_path FROM tasks ORDER BY updated_at DESC LIMIT \(ReadOnlySQLiteReader.defaultRowLimit)",
                columnCount: 6
            )
            for row in taskRows {
                let taskID = Self.nonBlank(row[0])
                let title = row[1].flatMap { Self.sanitizeDatabaseTitle($0) }
                    ?? row[2].flatMap { Self.sanitizeDatabaseTitle($0) }
                let workspaceKey = Self.nonBlank(row[3])
                let workspacePath = Self.nonBlank(row[4])
                let rootPath = Self.nonBlank(row[5])
                let projectName = (rootPath ?? workspacePath).flatMap { Self.projectName(fromPath: $0) }
                let record = SessionRecord(
                    title: title,
                    projectName: projectName,
                    workspacePath: rootPath ?? workspacePath
                )
                if let taskID {
                    index.register(sessionID: taskID, record: record, preferExisting: true)
                    if let uuid = Self.extractEmbeddedUUID(from: taskID) {
                        if ClientSessionIndex.exactKey(taskID) != uuid {
                            index.register(sessionID: uuid, record: record, isExactID: false)
                        }
                    }
                }
                if let workspaceKey {
                    index.register(sessionID: workspaceKey, record: record, isExactID: false)
                }
                if let workspacePath {
                    index.register(workspacePath: workspacePath, record: record, preferExisting: true)
                }
            }

            let projectRows = ReadOnlySQLiteReader.queryStringRows(
                db: db,
                sql: "SELECT project_id, SUBSTR(name, 1, 256) FROM projects LIMIT 5000",
                columnCount: 2
            )
            for row in projectRows {
                guard let projID = Self.nonBlank(row[0]),
                      let projName = row[1].flatMap({ Self.sanitizeDatabaseTitle($0) }) else { continue }
                index.register(
                    sessionID: projID,
                    record: SessionRecord(projectName: projName),
                    preferExisting: true
                )
            }
        }
    }
}
