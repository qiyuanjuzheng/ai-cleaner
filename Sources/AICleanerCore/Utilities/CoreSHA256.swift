#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif
#if canImport(CommonCrypto)
import CommonCrypto
#endif

/// Pure-Swift FIPS 180-4 SHA-256 implementation with CommonCrypto acceleration on Apple platforms.
/// Compiles identically on macOS, Linux, and Windows (`FoundationEssentials`).
public enum CoreSHA256 {
    private static let hexDigits: [UInt8] = Array("0123456789abcdef".utf8)

    #if !canImport(CommonCrypto)
    private static let initialHash: [UInt32] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
    ]

    private static let roundConstants: [UInt32] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ]

    @inline(__always)
    private static func rotateRight(_ value: UInt32, by bits: UInt32) -> UInt32 {
        (value >> bits) | (value << (32 - bits))
    }
    #endif

    /// Streaming incremental SHA-256 hasher.
    public struct Hasher: Sendable {
        #if canImport(CommonCrypto)
        private var ctx: CC_SHA256_CTX
        #else
        private var h0: UInt32
        private var h1: UInt32
        private var h2: UInt32
        private var h3: UInt32
        private var h4: UInt32
        private var h5: UInt32
        private var h6: UInt32
        private var h7: UInt32
        private var buffer: [UInt8]
        private var totalBytes: UInt64
        #endif

        public init() {
            #if canImport(CommonCrypto)
            self.ctx = CC_SHA256_CTX()
            CC_SHA256_Init(&self.ctx)
            #else
            self.h0 = CoreSHA256.initialHash[0]
            self.h1 = CoreSHA256.initialHash[1]
            self.h2 = CoreSHA256.initialHash[2]
            self.h3 = CoreSHA256.initialHash[3]
            self.h4 = CoreSHA256.initialHash[4]
            self.h5 = CoreSHA256.initialHash[5]
            self.h6 = CoreSHA256.initialHash[6]
            self.h7 = CoreSHA256.initialHash[7]
            self.buffer = []
            self.buffer.reserveCapacity(64)
            self.totalBytes = 0
            #endif
        }

        public mutating func update(_ data: Data) {
            #if canImport(CommonCrypto)
            data.withUnsafeBytes { rawBuffer in
                guard let base = rawBuffer.baseAddress, rawBuffer.count > 0 else { return }
                var offset = 0
                let chunkSize = Int(UInt32.max / 2)
                while offset < rawBuffer.count {
                    let len = min(chunkSize, rawBuffer.count - offset)
                    CC_SHA256_Update(&ctx, base.advanced(by: offset), CC_LONG(len))
                    offset += len
                }
            }
            #else
            guard !data.isEmpty else { return }
            totalBytes &+= UInt64(data.count)
            data.withUnsafeBytes { rawBuffer in
                let bytes = rawBuffer.bindMemory(to: UInt8.self)
                let count = bytes.count
                var offset = 0

                if !buffer.isEmpty {
                    let needed = 64 - buffer.count
                    let take = min(needed, count)
                    for i in 0..<take {
                        buffer.append(bytes[i])
                    }
                    offset += take
                    if buffer.count == 64 {
                        buffer.withUnsafeBufferPointer { buf in
                            processBlock(buf, offset: 0)
                        }
                        buffer.removeAll(keepingCapacity: true)
                    }
                }

                while offset + 64 <= count {
                    processBlock(bytes, offset: offset)
                    offset += 64
                }

                if offset < count {
                    for i in offset..<count {
                        buffer.append(bytes[i])
                    }
                }
            }
            #endif
        }

        public mutating func finalizeHex() -> String {
            #if canImport(CommonCrypto)
            var digest = [UInt8](repeating: 0, count: Int(CC_SHA256_DIGEST_LENGTH))
            CC_SHA256_Final(&digest, &ctx)
            var hex = [UInt8]()
            hex.reserveCapacity(64)
            for byte in digest {
                hex.append(CoreSHA256.hexDigits[Int(byte >> 4)])
                hex.append(CoreSHA256.hexDigits[Int(byte & 0x0F)])
            }
            return String(decoding: hex, as: UTF8.self)
            #else
            let remaining = buffer.count
            let paddedLength = remaining < 56 ? 64 : 128
            var tail = [UInt8](repeating: 0, count: paddedLength)
            for i in 0..<remaining {
                tail[i] = buffer[i]
            }
            tail[remaining] = 0x80

            let bitLength = totalBytes &* 8
            for i in 0..<8 {
                tail[paddedLength - 8 + i] = UInt8(truncatingIfNeeded: bitLength >> (56 - i * 8))
            }

            tail.withUnsafeBufferPointer { tailBuf in
                processBlock(tailBuf, offset: 0)
                if paddedLength == 128 {
                    processBlock(tailBuf, offset: 64)
                }
            }
            buffer.removeAll(keepingCapacity: false)

            let words = [h0, h1, h2, h3, h4, h5, h6, h7]
            var hex = [UInt8]()
            hex.reserveCapacity(64)
            for word in words {
                for shift in stride(from: 28, through: 0, by: -4) {
                    let nibble = Int((word >> shift) & 0x0F)
                    hex.append(CoreSHA256.hexDigits[nibble])
                }
            }
            return String(decoding: hex, as: UTF8.self)
            #endif
        }

        #if !canImport(CommonCrypto)
        private mutating func processBlock(_ block: UnsafeBufferPointer<UInt8>, offset: Int) {
            var w = [UInt32](repeating: 0, count: 64)
            for i in 0..<16 {
                let idx = offset + i * 4
                w[i] = (UInt32(block[idx]) << 24)
                    | (UInt32(block[idx + 1]) << 16)
                    | (UInt32(block[idx + 2]) << 8)
                    | UInt32(block[idx + 3])
            }
            for i in 16..<64 {
                let w15 = w[i - 15]
                let s0 = CoreSHA256.rotateRight(w15, by: 7) ^ CoreSHA256.rotateRight(w15, by: 18) ^ (w15 >> 3)
                let w2 = w[i - 2]
                let s1 = CoreSHA256.rotateRight(w2, by: 17) ^ CoreSHA256.rotateRight(w2, by: 19) ^ (w2 >> 10)
                w[i] = w[i - 16] &+ s0 &+ w[i - 7] &+ s1
            }

            var a = h0
            var b = h1
            var c = h2
            var d = h3
            var e = h4
            var f = h5
            var g = h6
            var h = h7

            for i in 0..<64 {
                let s1 = CoreSHA256.rotateRight(e, by: 6) ^ CoreSHA256.rotateRight(e, by: 11) ^ CoreSHA256.rotateRight(e, by: 25)
                let ch = (e & f) ^ ((~e) & g)
                let temp1 = h &+ s1 &+ ch &+ CoreSHA256.roundConstants[i] &+ w[i]
                let s0 = CoreSHA256.rotateRight(a, by: 2) ^ CoreSHA256.rotateRight(a, by: 13) ^ CoreSHA256.rotateRight(a, by: 22)
                let maj = (a & b) ^ (a & c) ^ (b & c)
                let temp2 = s0 &+ maj

                h = g
                g = f
                f = e
                e = d &+ temp1
                d = c
                c = b
                b = a
                a = temp1 &+ temp2
            }

            h0 = h0 &+ a
            h1 = h1 &+ b
            h2 = h2 &+ c
            h3 = h3 &+ d
            h4 = h4 &+ e
            h5 = h5 &+ f
            h6 = h6 &+ g
            h7 = h7 &+ h
        }
        #endif
    }

    /// Returns the 64-character lowercase hexadecimal SHA-256 digest of `data`.
    public static func hexDigest(of data: Data) -> String {
        var hasher = Hasher()
        hasher.update(data)
        return hasher.finalizeHex()
    }
}
