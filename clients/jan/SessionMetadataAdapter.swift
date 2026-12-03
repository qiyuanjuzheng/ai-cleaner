#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

extension SessionMetadataReader {
    func readJanThreadDirectory(
        _ dirURL: URL,
        sessionIndex: ClientSessionIndex,
        fileManager: FileManager
    ) -> SessionItemMetadata? {
        let threadJSON = dirURL.appendingPathComponent("thread.json")
        var title: String?
        if let data = Self.readBoundedRegularFile(threadJSON, maxBytes: Self.maxSmallJSONBytes),
           let json = Self.parseJSON(data) {
            title = Self.nonBlank(json["title"])
                ?? ((json["metadata"] as? [String: Any]).flatMap { Self.nonBlank($0["title"]) })
        }

        var snippet: String?
        let messagesJSONL = dirURL.appendingPathComponent("messages.jsonl")
        if title == nil, fileManager.fileExists(atPath: PlatformPath.fileSystemPath(for: messagesJSONL)) {
            let preview = readJSONLPreview(from: messagesJSONL)
            title = preview.title
            snippet = preview.summary ?? preview.promptSnippet
        }

        guard let best = title ?? snippet else { return nil }
        let record = SessionRecord(title: title, promptSnippet: snippet)
        return SessionItemMetadata(
            displayName: best,
            title: title,
            resolvedRecord: record,
            resolvedSessionID: dirURL.lastPathComponent
        )
    }
}
