# CZstd

Vendored single-file Zstandard decompressor built as a SwiftPM C target so `AICleanerCore` decodes compressed session archives (`.jsonl.zst` / `.jsonl.zstd`) identically on macOS, Linux (glibc & static musl), and Windows with zero external system dependencies.

- **Version**: Zstandard 1.6.0 (`v1.6.0`)
- **Upstream**: https://github.com/facebook/zstd/releases/tag/v1.6.0
- **Generation**: Extracted `zstd-1.6.0.tar.gz` and ran `build/single_file_libs/create_single_file_decoder.sh` (decoder-only amalgamation; legacy format support disabled, ASM disabled for portable C compilation).
- **License**: Dual-licensed under BSD-3-Clause (`LICENSE`) and GPLv2.
- **SHA-256**:
  - `zstd-1.6.0.tar.gz`: `2ba599ae2a257976278e7e71e998433a387bfd18aa7b78678229fd5d84f5e9b8`
  - `zstddeclib.c`: `4cfed1bbf0c884e2974c6a1229f22f9ed9e9181254bae6208e3844c579437b6c`
  - `include/zstd.h`: `cad5fadfeea9087daa99d72e9533810dc2dd7b96c6cf5efc4b4be0b49a307af2`
  - `include/zstd_errors.h`: `66a8c3f71d12ea6e797e4f622f31f3f8f81c41b36f48cad4f5de7d8bfb6aac0a`
