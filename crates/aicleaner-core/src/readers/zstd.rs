use std::path::Path;

use zstd_safe::{DCtx, DParameter, InBuffer, OutBuffer};

use crate::platform::{HostPlatformAdapter, PlatformAdapter};

const ZSTD_MAGIC: u32 = 0xFD2F_B528;
/// 限制单帧解压窗口为 2^27（128 MiB，与 libzstd `ZSTD_WINDOWLOG_LIMIT_DEFAULT` 对齐）。
const MAX_WINDOW_LOG: u32 = 27;
const STREAM_CHUNK_SIZE: usize = 32 * 1024;

/// 严格只读、基于静态内置 `libzstd` (`zstd-safe`) 的流式头部解压器（1:1 port of Swift `ZstandardDecoder`）。
/// 面向 Codex（`.jsonl.zst`）与 DeepSeek Harness（`.jsonl.zstd`）等压缩会话归档，
/// 限制读取、解压字节与窗口上限，不落盘、不修改原文件，遇到损坏/截断/带外部字典的数据时优雅降级。
pub struct ZstandardDecoder;

impl ZstandardDecoder {
    pub const DEFAULT_MAX_COMPRESSED_BYTES: usize = 262_144;
    pub const DEFAULT_MAX_OUTPUT_BYTES: usize = 393_216;

    /// 从内存中的 Zstandard 字节流解压至多 `max_output_bytes` 字节（支持多帧、Skippable Frame 与头部截断流）。
    pub fn decompress_prefix(
        data: &[u8],
        max_output_bytes: usize,
        mut should_stop: Option<&mut dyn FnMut(&[u8]) -> bool>,
    ) -> Option<Vec<u8>> {
        if max_output_bytes == 0 || data.len() < 4 {
            return None;
        }

        let mut dctx = DCtx::try_create()?;
        dctx.set_parameter(DParameter::WindowLogMax(MAX_WINDOW_LOG))
            .ok()?;

        let chunk_capacity = max_output_bytes.min(STREAM_CHUNK_SIZE);
        let mut chunk = vec![0u8; chunk_capacity];
        let mut output = Vec::with_capacity(
            max_output_bytes.min(data.len().saturating_mul(2).max(4096)),
        );

        let mut in_buf = InBuffer::around(data);
        let mut current_frame_is_standard = Self::starts_with_standard_magic(data, 0);
        let mut decoded_any_standard_frame = false;

        while output.len() < max_output_bytes {
            let remaining_budget = max_output_bytes - output.len();
            let step_capacity = chunk_capacity.min(remaining_budget);
            let mut out_buf = OutBuffer::around(&mut chunk[..step_capacity]);
            let prev_in_pos = in_buf.pos();

            let ret = match dctx.decompress_stream(&mut out_buf, &mut in_buf) {
                Ok(r) => r,
                Err(_) => break,
            };

            let produced = out_buf.pos();
            if produced > 0 {
                output.extend_from_slice(&chunk[..produced]);
                decoded_any_standard_frame = true;
            }

            if ret == 0 {
                if current_frame_is_standard {
                    decoded_any_standard_frame = true;
                }
                if in_buf.pos() >= data.len() {
                    break;
                }
                current_frame_is_standard = Self::starts_with_standard_magic(data, in_buf.pos());
            }

            if output.len() >= max_output_bytes {
                break;
            }

            if produced > 0 {
                if let Some(ref mut stop_fn) = should_stop {
                    if stop_fn(&output) {
                        break;
                    }
                }
            }

            // 截断流已耗尽全部输入且未产出新字节时停止循环，保留已解出的前缀。
            if in_buf.pos() == prev_in_pos && produced == 0 {
                break;
            }
        }

        if decoded_any_standard_frame || !output.is_empty() {
            Some(output)
        } else {
            None
        }
    }

    /// 严格只读地从本地常规文件读取头部至多 `max_compressed_bytes` 字节并解压前 `max_output_bytes` 字节。
    pub fn decompress_file_prefix(
        path: &Path,
        max_compressed_bytes: usize,
        max_output_bytes: usize,
        platform: Option<&dyn PlatformAdapter>,
        should_stop: Option<&mut dyn FnMut(&[u8]) -> bool>,
    ) -> Option<Vec<u8>> {
        if max_compressed_bytes == 0 || max_output_bytes == 0 {
            return None;
        }
        let host = HostPlatformAdapter::new();
        let platform: &dyn PlatformAdapter = platform.unwrap_or(&host);
        let mut reader = platform.open_read_only_regular_file(path)?;
        let compressed = reader.read_up_to(max_compressed_bytes)?;
        if compressed.is_empty() {
            return None;
        }
        Self::decompress_prefix(&compressed, max_output_bytes, should_stop)
    }

    fn starts_with_standard_magic(data: &[u8], offset: usize) -> bool {
        if offset + 4 > data.len() {
            return false;
        }
        let magic = u32::from_le_bytes([
            data[offset],
            data[offset + 1],
            data[offset + 2],
            data[offset + 3],
        ]);
        magic == ZSTD_MAGIC
    }
}
