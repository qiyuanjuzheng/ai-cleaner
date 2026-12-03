#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// Optional behavior layered over the normal session preview and exact ownership pipeline.
public struct SessionMetadataRule: Codable, Hashable, Sendable {
    enum Artifact: String, Codable, Sendable {
        case imageCache, fileSnapshot, debugLog, temporaryDirectory, runtime
    }

    enum Directory: String, Codable, Sendable {
        case workspace, nestedTranscripts
    }

    struct IndexedFile: Codable, Hashable, Sendable {
        let suffix: String
        let unnamedLabel: String

        private enum CodingKeys: String, CodingKey, CaseIterable { case suffix, unnamedLabel }

        init(from decoder: Decoder) throws {
            try ClientPackField.validate(CodingKeys.self, in: decoder)
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            suffix = try fields.decode(String.self, forKey: .suffix)
            unnamedLabel = try fields.decode(String.self, forKey: .unnamedLabel)
        }
    }

    let artifact: Artifact?
    let directory: Directory?
    let indexedFile: IndexedFile?
    let directoryAdapter: String?
    let artifactAdapter: String?

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case artifact, directory, indexedFile, directoryAdapter, artifactAdapter
    }

    public init(from decoder: Decoder) throws {
        try ClientPackField.validate(CodingKeys.self, in: decoder)
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        artifact = try fields.decodeIfPresent(Artifact.self, forKey: .artifact)
        directory = try fields.decodeIfPresent(Directory.self, forKey: .directory)
        indexedFile = try fields.decodeIfPresent(IndexedFile.self, forKey: .indexedFile)
        directoryAdapter = try fields.decodeIfPresent(String.self, forKey: .directoryAdapter)
        artifactAdapter = try fields.decodeIfPresent(String.self, forKey: .artifactAdapter)
    }

    var associatesExactArtifacts: Bool {
        switch artifact {
        case .imageCache, .fileSnapshot, .debugLog: true
        default: false
        }
    }

    var isValidForClientPack: Bool {
        guard directoryAdapter == nil, artifactAdapter == nil else { return false }
        guard let indexedFile else { return true }
        return indexedFile.suffix.first == "."
            && ClientPackField.isPortableComponent(indexedFile.suffix)
            && !indexedFile.unnamedLabel.isEmpty
            && indexedFile.unnamedLabel.unicodeScalars.count <= 64
    }
}
