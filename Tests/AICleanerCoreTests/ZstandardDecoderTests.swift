import AICleanerCore
import Foundation
import XCTest

final class ZstandardDecoderTests: XCTestCase {
    // MARK: - Minimal RFC 8878 frame builders for deterministic test fixtures

    private static func makeRawFrame(_ payload: [UInt8], windowByte: UInt8? = nil) -> Data {
        var bytes: [UInt8] = [0x28, 0xB5, 0x2F, 0xFD]
        if let windowByte {
            // Single_Segment_Flag = 0, FCS = 0, no checksum, no dict
            bytes.append(0x00)
            bytes.append(windowByte)
        } else {
            // Single_Segment_Flag = 1, 1-byte FCS (valid for <= 255 bytes; else 2-byte)
            if payload.count <= 255 {
                bytes.append(0x20)
                bytes.append(UInt8(payload.count))
            } else if payload.count <= 65_791 {
                bytes.append(0x60) // fcsFlag = 1 -> 2-byte FCS + 256
                let encoded = UInt16(payload.count - 256)
                bytes.append(UInt8(encoded & 0xFF))
                bytes.append(UInt8((encoded >> 8) & 0xFF))
            } else {
                bytes.append(0xA0) // fcsFlag = 2 -> 4-byte FCS
                let encoded = UInt32(payload.count)
                bytes.append(UInt8(encoded & 0xFF))
                bytes.append(UInt8((encoded >> 8) & 0xFF))
                bytes.append(UInt8((encoded >> 16) & 0xFF))
                bytes.append(UInt8((encoded >> 24) & 0xFF))
            }
        }

        // Emit raw blocks (max 128 KiB per block; here split into 16 KiB blocks to exercise multi-block streaming)
        let blockChunk = 16 * 1024
        if payload.isEmpty {
            // Empty last raw block: header = (0 << 3) | (0 << 1) | 1 = 1
            bytes.append(contentsOf: [0x01, 0x00, 0x00])
        } else {
            var offset = 0
            while offset < payload.count {
                let end = min(payload.count, offset + blockChunk)
                let size = end - offset
                let isLast: UInt32 = (end == payload.count) ? 1 : 0
                let header = (UInt32(size) << 3) | isLast // blockType = 0 (Raw)
                bytes.append(UInt8(header & 0xFF))
                bytes.append(UInt8((header >> 8) & 0xFF))
                bytes.append(UInt8((header >> 16) & 0xFF))
                bytes.append(contentsOf: payload[offset..<end])
                offset = end
            }
        }
        return Data(bytes)
    }

    private static func makeSkippableFrame(payload: [UInt8]) -> Data {
        var bytes: [UInt8] = [0x50, 0x2A, 0x4D, 0x18] // 0x184D2A50
        let len = UInt32(payload.count)
        bytes.append(UInt8(len & 0xFF))
        bytes.append(UInt8((len >> 8) & 0xFF))
        bytes.append(UInt8((len >> 16) & 0xFF))
        bytes.append(UInt8((len >> 24) & 0xFF))
        bytes.append(contentsOf: payload)
        return Data(bytes)
    }

    private static func makeDictionaryFrame(dictID: UInt32, payload: [UInt8]) -> Data {
        var bytes: [UInt8] = [0x28, 0xB5, 0x2F, 0xFD]
        // Single_Segment_Flag = 1, dictIDFlag = 3 (4-byte dict ID)
        bytes.append(0x23)
        bytes.append(UInt8(dictID & 0xFF))
        bytes.append(UInt8((dictID >> 8) & 0xFF))
        bytes.append(UInt8((dictID >> 16) & 0xFF))
        bytes.append(UInt8((dictID >> 24) & 0xFF))
        bytes.append(UInt8(payload.count))
        let header = (UInt32(payload.count) << 3) | 1
        bytes.append(UInt8(header & 0xFF))
        bytes.append(UInt8((header >> 8) & 0xFF))
        bytes.append(UInt8((header >> 16) & 0xFF))
        bytes.append(contentsOf: payload)
        return Data(bytes)
    }

    func testEmptyStandardFrameReturnsEmptyDataWhileSkippableOnlyReturnsNil() {
        let emptyFrame = Self.makeRawFrame([])
        XCTAssertEqual(ZstandardDecoder.decompressPrefix(from: emptyFrame, maxOutputBytes: 1024), Data())

        let skippableOnly = Self.makeSkippableFrame(payload: [1, 2, 3, 4])
        XCTAssertNil(ZstandardDecoder.decompressPrefix(from: skippableOnly, maxOutputBytes: 1024))
    }

    func testSkippableFramePrecedingStandardFrameIsSkippedCleanly() throws {
        let payload = Array("hello after skippable frame".utf8)
        var combined = Self.makeSkippableFrame(payload: [0xDE, 0xAD, 0xBE, 0xEF])
        combined.append(Self.makeRawFrame(payload))

        let decoded = try XCTUnwrap(ZstandardDecoder.decompressPrefix(from: combined, maxOutputBytes: 1024))
        XCTAssertEqual(decoded, Data(payload))
    }

    func testEarlyStopCallbackHaltsMultiBlockStreamingBeforeCap() throws {
        // 80 KiB payload -> 5 blocks of 16 KiB each
        let payload = Array(repeating: UInt8(ascii: "A"), count: 80 * 1024)
        let frame = Self.makeRawFrame(payload)

        var callbackInvocations = 0
        let decoded = try XCTUnwrap(
            ZstandardDecoder.decompressPrefix(from: frame, maxOutputBytes: 128 * 1024) { partial in
                callbackInvocations += 1
                return partial.count >= 16 * 1024
            }
        )

        XCTAssertGreaterThanOrEqual(callbackInvocations, 1)
        XCTAssertGreaterThanOrEqual(decoded.count, 16 * 1024)
        XCTAssertLessThan(decoded.count, payload.count)
    }

    func testTruncatedMultiBlockStreamReturnsDecodedPrefixGracefully() throws {
        let payload = (0..<(48 * 1024)).map { UInt8($0 & 0xFF) }
        let fullFrame = Self.makeRawFrame(payload)
        // Cut right in the middle of the second 16 KiB block
        let truncated = fullFrame.prefix(20 * 1024)

        let decoded = try XCTUnwrap(ZstandardDecoder.decompressPrefix(from: truncated, maxOutputBytes: 64 * 1024))
        XCTAssertGreaterThanOrEqual(decoded.count, 16 * 1024)
        XCTAssertLessThan(decoded.count, payload.count)
        XCTAssertEqual(decoded, Data(payload.prefix(decoded.count)))
    }

    func testExternalDictionaryAndExcessiveWindowLogAreRejectedGracefully() {
        let dictFrame = Self.makeDictionaryFrame(dictID: 0x1234_5678, payload: Array("secret".utf8))
        XCTAssertNil(ZstandardDecoder.decompressPrefix(from: dictFrame, maxOutputBytes: 1024))

        // windowDescriptor = exponent << 3 | mantissa; windowLog = 10 + exponent.
        // exponent = 18 -> windowLog = 28 (256 MiB > maxWindowLog 27).
        let hugeWindowFrame = Self.makeRawFrame(Array("boom".utf8), windowByte: 18 << 3)
        XCTAssertNil(ZstandardDecoder.decompressPrefix(from: hugeWindowFrame, maxOutputBytes: 1024))
    }

    func testCompressedLevel19BlocksAndMultiFrameConcatenation() throws {
        // Real zstd -19 compressed frame (Huffman + FSE + LZ77) of 40 JSONL lines (3,980 bytes -> 235 bytes)
        let compressedFrame = Data([
            0x28, 0xB5, 0x2F, 0xFD, 0x04, 0x68, 0xF5, 0x06, 0x00, 0x22, 0x8B, 0x22, 0x19, 0x80, 0x6F, 0x03,
            0x50, 0xB7, 0x05, 0x09, 0x0C, 0x22, 0xE5, 0x35, 0xA6, 0xCF, 0x8B, 0x56, 0x76, 0xF7, 0x4E, 0xA9,
            0xA1, 0xA4, 0x4D, 0xA5, 0xEA, 0x01, 0x40, 0xB6, 0x94, 0xCE, 0x29, 0x65, 0x8C, 0x10, 0xBE, 0xE7,
            0xDE, 0xCD, 0xEC, 0xBC, 0x39, 0xA7, 0x74, 0x4E, 0x29, 0x63, 0x84, 0xF0, 0x3D, 0xF7, 0x6E, 0x66,
            0xD7, 0xCD, 0x35, 0xA5, 0x73, 0x4A, 0x19, 0x23, 0x84, 0xEF, 0xB9, 0x77, 0x33, 0x33, 0x53, 0x3A,
            0xA7, 0x94, 0x31, 0x42, 0xF8, 0x9E, 0x7B, 0x37, 0x33, 0x90, 0xAD, 0x6B, 0xFF, 0x2C, 0x4D, 0xA3,
            0xEA, 0x53, 0x8D, 0x41, 0xA0, 0xE6, 0x68, 0xC9, 0xD7, 0xFA, 0x53, 0xE4, 0x40, 0x48, 0x4B, 0xA8,
            0x7A, 0xB5, 0xE9, 0x1F, 0xE3, 0x1B, 0xA2, 0x15, 0x03, 0xF5, 0x3C, 0xF5, 0x40, 0xC8, 0x06, 0x3B,
            0x7D, 0xAD, 0x1A, 0x68, 0xDA, 0x60, 0x5F, 0x31, 0x6A, 0x7D, 0x67, 0x85, 0xFD, 0xC8, 0xA2, 0x36,
            0x70, 0xC2, 0x4A, 0x5F, 0x17, 0x0B, 0x50, 0xA8, 0x11, 0xA0, 0x6F, 0xFD, 0xD8, 0x1A, 0x03, 0xE0,
            0xA5, 0x61, 0x0D, 0x32, 0x18, 0x04, 0x0D, 0x82, 0x24, 0xAC, 0xE0, 0xFF, 0xFF, 0xFB, 0x01, 0x34,
            0x89, 0x26, 0x48, 0xA4, 0x69, 0x49, 0x28, 0x4E, 0xC5, 0xE9, 0xC9, 0x74, 0x0A, 0x25, 0x89, 0x26,
            0x24, 0x8E, 0x54, 0x9E, 0x4A, 0x24, 0xD2, 0x68, 0x28, 0x22, 0x2A, 0x3A, 0xA5, 0xD2, 0x9E, 0x66,
            0x4F, 0x08, 0xFB, 0x8F, 0x18, 0x3B, 0x33, 0x6D, 0x6C, 0xCA, 0xC8, 0x88, 0xA9, 0xEA, 0xF2, 0xF2,
            0xAB, 0x2E, 0xF0, 0x4B, 0xA6, 0xAD, 0x06, 0x4D, 0x34, 0x75, 0x67,
        ])
        let expected = (0..<40)
            .map { "{\"seq\":\($0),\"type\":\"message\",\"role\":\"user\",\"content\":\"AI Cleaner zstd compressed block test line \($0)\"}\n" }
            .joined()

        let decoded = try XCTUnwrap(ZstandardDecoder.decompressPrefix(from: compressedFrame, maxOutputBytes: 16_384))
        XCTAssertEqual(String(data: decoded, encoding: .utf8), expected)

        // Concatenated multi-frame compressed stream respects maxOutputBytes cap cleanly
        var twoFrames = compressedFrame
        twoFrames.append(Self.makeSkippableFrame(payload: [0x01, 0x02]))
        twoFrames.append(compressedFrame)
        let fullTwo = try XCTUnwrap(ZstandardDecoder.decompressPrefix(from: twoFrames, maxOutputBytes: 16_384))
        XCTAssertEqual(String(data: fullTwo, encoding: .utf8), expected + expected)

        let capped = try XCTUnwrap(ZstandardDecoder.decompressPrefix(from: twoFrames, maxOutputBytes: 512))
        XCTAssertEqual(capped.count, 512)
        XCTAssertEqual(capped, Data(expected.utf8.prefix(512)))
    }

    func testFuzzMalformedAndMutatedInputsNeverCrashAndRespectOutputCap() {
        let validSeed = Self.makeRawFrame(Array("{\"type\":\"session\",\"title\":\"fuzz-seed\"}\n".utf8))
        var state: UInt64 = 0x9E37_79B9_7F4A_7C15
        func nextByte() -> UInt8 {
            state = state &* 6364136223846793005 &+ 1442695040888963407
            return UInt8((state >> 56) & 0xFF)
        }

        let cap = 256
        for i in 0..<250 {
            var input: [UInt8]
            if i % 2 == 0 {
                // Mutate a valid zstd frame
                input = [UInt8](validSeed)
                let mutations = 1 + (i % 5)
                for _ in 0..<mutations where !input.isEmpty {
                    let idx = Int(nextByte()) % input.count
                    input[idx] ^= nextByte()
                }
            } else {
                // Start with valid magic + random trailing garbage
                let len = 4 + (i % 96)
                input = [0x28, 0xB5, 0x2F, 0xFD] + (0..<(len - 4)).map { _ in nextByte() }
            }

            if let out = ZstandardDecoder.decompressPrefix(from: Data(input), maxOutputBytes: cap) {
                XCTAssertLessThanOrEqual(out.count, cap)
            }
        }
    }

    func testDecompressFilePrefixReadsRegularFileAndHonorsGuards() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("zstd-decoder-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }

        let payload = Array("{\"title\":\"from file\"}\n".utf8)
        let fileURL = root.appendingPathComponent("session.jsonl.zst")
        try Self.makeRawFrame(payload).write(to: fileURL)

        let decoded = try XCTUnwrap(ZstandardDecoder.decompressFilePrefix(at: fileURL, maxCompressedBytes: 4096, maxOutputBytes: 4096))
        XCTAssertEqual(decoded, Data(payload))

        XCTAssertNil(ZstandardDecoder.decompressFilePrefix(at: fileURL, maxCompressedBytes: 0, maxOutputBytes: 4096))
        XCTAssertNil(ZstandardDecoder.decompressFilePrefix(at: fileURL, maxCompressedBytes: 4096, maxOutputBytes: 0))
        XCTAssertNil(ZstandardDecoder.decompressFilePrefix(at: root.appendingPathComponent("missing.zst")))
    }
}
