import CZstd
#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// 严格只读、基于静态内置 `CZstd`（官方 Zstandard 单文件解码器）的流式头部解压器。
/// 面向 Codex（`.jsonl.zst`）与 DeepSeek Harness（`.jsonl.zstd`）等压缩会话归档，
/// 限制读取、解压字节与窗口上限，不落盘、不修改原文件，遇到损坏/截断/带外部字典的数据时优雅降级。
public enum ZstandardDecoder {
    /// 限制单帧解压窗口为 2^27（128 MiB，与 libzstd `ZSTD_WINDOWLOG_LIMIT_DEFAULT` 对齐），
    /// 兼顾大体积单段归档兼容与超大窗口解压炸弹防御。
    private static let maxWindowLog: Int32 = 27
    /// 每次流式吐出的临时块上限，兼顾吞吐与 `shouldStop` 提前终止响应速度。
    private static let streamChunkSize = 32 * 1024

    /// 从内存中的 Zstandard 字节流解压至多 `maxOutputBytes` 字节（支持多帧、Skippable Frame 与头部截断流）。
    /// - Parameters:
    ///   - data: 压缩字节流（可为大文件的头部截断切片）
    ///   - maxOutputBytes: 最大输出解压字节数上限
    ///   - shouldStop: 可选的按块提前终止回调（接收当前已解压的累计字节数组；返回 `true` 时立即停止后续解压）
    /// - Returns: 成功解压的前缀数据；若无任何有效数据可解压或魔数不匹配，返回 `nil`。
    public static func decompressPrefix(
        from data: Data,
        maxOutputBytes: Int = 393_216,
        shouldStop: (([UInt8]) -> Bool)? = nil
    ) -> Data? {
        guard maxOutputBytes > 0, data.count >= 4 else { return nil }
        guard let dstream = ZSTD_createDStream() else { return nil }
        defer { ZSTD_freeDStream(dstream) }

        let setWindowResult = ZSTD_DCtx_setParameter(dstream, ZSTD_d_windowLogMax, maxWindowLog)
        guard ZSTD_isError(setWindowResult) == 0 else { return nil }

        let chunkCapacity = min(maxOutputBytes, streamChunkSize)
        var chunkBuffer = [UInt8](repeating: 0, count: chunkCapacity)
        var output: [UInt8] = []
        output.reserveCapacity(min(maxOutputBytes, max(4096, data.count * 2)))

        var decodedAnyStandardFrame = false

        data.withUnsafeBytes { rawInput in
            guard let inputBase = rawInput.baseAddress else { return }
            var inBuf = ZSTD_inBuffer(src: inputBase, size: rawInput.count, pos: 0)
            var currentFrameIsStandard = Self.startsWithStandardMagic(rawInput, offset: 0)

            chunkBuffer.withUnsafeMutableBufferPointer { typedChunk in
                guard let chunkBase = typedChunk.baseAddress else { return }

                while output.count < maxOutputBytes {
                    let remainingBudget = maxOutputBytes - output.count
                    let stepCapacity = min(chunkCapacity, remainingBudget)
                    var outBuf = ZSTD_outBuffer(dst: chunkBase, size: stepCapacity, pos: 0)
                    let prevInPos = inBuf.pos

                    let ret = ZSTD_decompressStream(dstream, &outBuf, &inBuf)
                    if ZSTD_isError(ret) != 0 {
                        break
                    }

                    if outBuf.pos > 0 {
                        output.append(contentsOf: typedChunk.prefix(outBuf.pos))
                        decodedAnyStandardFrame = true
                    }

                    if ret == 0 {
                        if currentFrameIsStandard {
                            decodedAnyStandardFrame = true
                        }
                        if inBuf.pos >= inBuf.size {
                            break
                        }
                        currentFrameIsStandard = Self.startsWithStandardMagic(rawInput, offset: inBuf.pos)
                    }

                    if output.count >= maxOutputBytes {
                        break
                    }

                    if outBuf.pos > 0, let shouldStop, shouldStop(output) {
                        break
                    }

                    // 截断流已耗尽全部输入且未产出新字节时停止循环，保留已解出的前缀。
                    if inBuf.pos == prevInPos && outBuf.pos == 0 {
                        break
                    }
                }
            }
        }

        guard decodedAnyStandardFrame || !output.isEmpty else {
            return nil
        }
        return Data(output)
    }

    /// 严格只读地从本地常规文件读取头部至多 `maxCompressedBytes` 字节并解压前 `maxOutputBytes` 字节。
    public static func decompressFilePrefix(
        at url: URL,
        maxCompressedBytes: Int = 262_144,
        maxOutputBytes: Int = 393_216,
        platform: (any PlatformAdapter)? = nil,
        shouldStop: (([UInt8]) -> Bool)? = nil
    ) -> Data? {
        guard maxCompressedBytes > 0, maxOutputBytes > 0 else { return nil }
        let platform = platform ?? HostPlatformAdapter.shared
        guard let reader = platform.openReadOnlyRegularFile(at: url) else { return nil }
        defer { reader.close() }
        guard let compressed = reader.read(upToCount: maxCompressedBytes), !compressed.isEmpty else { return nil }
        return decompressPrefix(from: compressed, maxOutputBytes: maxOutputBytes, shouldStop: shouldStop)
    }

    private static func startsWithStandardMagic(_ buffer: UnsafeRawBufferPointer, offset: Int) -> Bool {
        guard offset >= 0, offset + 4 <= buffer.count else { return false }
        let b0 = UInt32(buffer[offset])
        let b1 = UInt32(buffer[offset + 1]) << 8
        let b2 = UInt32(buffer[offset + 2]) << 16
        let b3 = UInt32(buffer[offset + 3]) << 24
        return (b0 | b1 | b2 | b3) == UInt32(ZSTD_MAGICNUMBER)
    }
}
