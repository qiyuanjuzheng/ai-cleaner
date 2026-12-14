use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

use aicleaner_core::readers::{ReadOnlySQLiteReader, ZstandardDecoder};
use rusqlite::Connection;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let raw = std::env::temp_dir().join(format!("aicl-rust-readers-{prefix}-{pid}-{id}"));
        let _ = fs::remove_dir_all(&raw);
        fs::create_dir_all(&raw).expect("create temp dir");
        let path = fs::canonicalize(&raw).unwrap_or(raw);
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

// MARK: - SQLite & FTS5 Tests

#[test]
fn bundled_sqlite_searches_conversation_text_with_trigrams() {
    let conn = Connection::open_in_memory().expect("open in-memory sqlite");
    conn.execute_batch(
        "CREATE VIRTUAL TABLE conversations USING fts5(body, tokenize='trigram');
         INSERT INTO conversations(body) VALUES ('排查签名失败的过程'), ('unrelated conversation');",
    )
    .expect("create fts5 table and insert");

    let mut stmt = conn
        .prepare("SELECT rowid FROM conversations WHERE conversations MATCH '签名失败'")
        .expect("prepare match query");
    let ids: Vec<i64> = stmt
        .query_map([], |row| row.get(0))
        .expect("query")
        .collect::<Result<Vec<_>, _>>()
        .expect("collect");
    assert_eq!(ids, vec![1]);
}

#[test]
fn read_only_sqlite_reader_queries_without_creating_wal_and_respects_row_limit() {
    let dir = TempDir::new("sqlite-ro");
    let db_path = dir.path.join("state.sqlite");

    {
        let conn = Connection::open(&db_path).expect("create sqlite db");
        conn.execute_batch(
            "CREATE TABLE sessions (id TEXT, title TEXT, score INT);
             INSERT INTO sessions VALUES ('s1', 'First Session', 10);
             INSERT INTO sessions VALUES ('s2', NULL, 20);
             INSERT INTO sessions VALUES ('s3', 'Third Session', 30);",
        )
        .expect("seed db");
    }

    let rows = ReadOnlySQLiteReader::with_read_only_database(&db_path, None, |conn| {
        ReadOnlySQLiteReader::query_string_rows(
            conn,
            "SELECT id, title, score FROM sessions ORDER BY id",
            3,
            2,
        )
    })
    .expect("open db read-only");

    assert_eq!(rows.len(), 2);
    assert_eq!(
        rows[0],
        vec![
            Some("s1".to_string()),
            Some("First Session".to_string()),
            Some("10".to_string()),
        ]
    );
    assert_eq!(
        rows[1],
        vec![Some("s2".to_string()), None, Some("20".to_string())]
    );

    // Must not create any -wal or -shm sidecars
    assert!(!dir.path.join("state.sqlite-wal").exists());
    assert!(!dir.path.join("state.sqlite-shm").exists());

    // Missing table returns empty gracefully
    let empty = ReadOnlySQLiteReader::with_read_only_database(&db_path, None, |conn| {
        ReadOnlySQLiteReader::query_string_rows(conn, "SELECT * FROM no_such_table", 1, 10)
    })
    .expect("open db");
    assert!(empty.is_empty());

    // Symlinked DB rejected on POSIX
    #[cfg(unix)]
    {
        let link_path = dir.path.join("linked.sqlite");
        std::os::unix::fs::symlink(&db_path, &link_path).expect("symlink db");
        assert!(ReadOnlySQLiteReader::with_read_only_database(&link_path, None, |_| 1).is_none());
    }
}

#[test]
fn sqlite_immutable_uri_escapes_special_chars_and_handles_windows_drives() {
    assert_eq!(
        ReadOnlySQLiteReader::make_immutable_read_only_uri("/tmp/a%b?c#d.db"),
        "file:/tmp/a%25b%3Fc%23d.db?mode=ro&immutable=1"
    );
    assert_eq!(
        ReadOnlySQLiteReader::make_immutable_read_only_uri(r"C:\Users\Alice\state#1.vscdb"),
        "file:///C:/Users/Alice/state%231.vscdb?mode=ro&immutable=1"
    );
}

// MARK: - ZstandardDecoder Tests (1:1 port of Swift ZstandardDecoderTests)

fn make_raw_frame(payload: &[u8], window_byte: Option<u8>) -> Vec<u8> {
    let mut bytes: Vec<u8> = vec![0x28, 0xB5, 0x2F, 0xFD];
    if let Some(wb) = window_byte {
        bytes.push(0x00);
        bytes.push(wb);
    } else if payload.len() <= 255 {
        bytes.push(0x20);
        bytes.push(payload.len() as u8);
    } else if payload.len() <= 65_791 {
        bytes.push(0x60);
        let encoded = (payload.len() - 256) as u16;
        bytes.extend_from_slice(&encoded.to_le_bytes());
    } else {
        bytes.push(0xA0);
        let encoded = payload.len() as u32;
        bytes.extend_from_slice(&encoded.to_le_bytes());
    }

    let block_chunk = 16 * 1024;
    if payload.is_empty() {
        bytes.extend_from_slice(&[0x01, 0x00, 0x00]);
    } else {
        let mut offset = 0;
        while offset < payload.len() {
            let end = payload.len().min(offset + block_chunk);
            let size = end - offset;
            let is_last: u32 = if end == payload.len() { 1 } else { 0 };
            let header = ((size as u32) << 3) | is_last;
            bytes.push((header & 0xFF) as u8);
            bytes.push(((header >> 8) & 0xFF) as u8);
            bytes.push(((header >> 16) & 0xFF) as u8);
            bytes.extend_from_slice(&payload[offset..end]);
            offset = end;
        }
    }
    bytes
}

fn make_skippable_frame(payload: &[u8]) -> Vec<u8> {
    let mut bytes = vec![0x50, 0x2A, 0x4D, 0x18];
    bytes.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    bytes.extend_from_slice(payload);
    bytes
}

fn make_dictionary_frame(dict_id: u32, payload: &[u8]) -> Vec<u8> {
    let mut bytes = vec![0x28, 0xB5, 0x2F, 0xFD, 0x23];
    bytes.extend_from_slice(&dict_id.to_le_bytes());
    bytes.push(payload.len() as u8);
    let header = ((payload.len() as u32) << 3) | 1;
    bytes.push((header & 0xFF) as u8);
    bytes.push(((header >> 8) & 0xFF) as u8);
    bytes.push(((header >> 16) & 0xFF) as u8);
    bytes.extend_from_slice(payload);
    bytes
}

#[test]
fn empty_standard_frame_returns_empty_while_skippable_only_returns_none() {
    let empty_frame = make_raw_frame(&[], None);
    assert_eq!(
        ZstandardDecoder::decompress_prefix(&empty_frame, 1024, None),
        Some(Vec::new())
    );

    let skippable_only = make_skippable_frame(&[1, 2, 3, 4]);
    assert_eq!(
        ZstandardDecoder::decompress_prefix(&skippable_only, 1024, None),
        None
    );
}

#[test]
fn skippable_frame_preceding_standard_frame_is_skipped_cleanly() {
    let payload = b"hello after skippable frame";
    let mut combined = make_skippable_frame(&[0xDE, 0xAD, 0xBE, 0xEF]);
    combined.extend_from_slice(&make_raw_frame(payload, None));

    let decoded = ZstandardDecoder::decompress_prefix(&combined, 1024, None).expect("decoded");
    assert_eq!(decoded, payload);
}

#[test]
fn early_stop_callback_halts_multi_block_streaming_before_cap() {
    let payload = vec![b'A'; 80 * 1024];
    let frame = make_raw_frame(&payload, None);

    let mut callback_invocations = 0usize;
    let mut stop_fn = |partial: &[u8]| {
        callback_invocations += 1;
        partial.len() >= 16 * 1024
    };
    let decoded = ZstandardDecoder::decompress_prefix(&frame, 128 * 1024, Some(&mut stop_fn))
        .expect("decoded");

    assert!(callback_invocations >= 1);
    assert!(decoded.len() >= 16 * 1024);
    assert!(decoded.len() < payload.len());
}

#[test]
fn truncated_multi_block_stream_returns_decoded_prefix_gracefully() {
    let payload: Vec<u8> = (0..(48 * 1024)).map(|i| (i & 0xFF) as u8).collect();
    let full_frame = make_raw_frame(&payload, None);
    let truncated = &full_frame[..20 * 1024];

    let decoded = ZstandardDecoder::decompress_prefix(truncated, 64 * 1024, None)
        .expect("decoded prefix");
    assert!(decoded.len() >= 16 * 1024);
    assert!(decoded.len() < payload.len());
    assert_eq!(decoded, &payload[..decoded.len()]);
}

#[test]
fn external_dictionary_and_excessive_window_log_are_rejected_gracefully() {
    let dict_frame = make_dictionary_frame(0x1234_5678, b"secret");
    assert_eq!(
        ZstandardDecoder::decompress_prefix(&dict_frame, 1024, None),
        None
    );

    // exponent = 18 -> windowLog = 28 (256 MiB > MAX_WINDOW_LOG 27)
    let huge_window_frame = make_raw_frame(b"boom", Some(18 << 3));
    assert_eq!(
        ZstandardDecoder::decompress_prefix(&huge_window_frame, 1024, None),
        None
    );
}

#[test]
fn compressed_level19_blocks_and_multi_frame_concatenation() {
    // Real zstd -19 compressed frame (Huffman + FSE + LZ77) of 40 JSONL lines (3,980 bytes -> 235 bytes)
    let compressed_frame: &[u8] = &[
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
    ];
    let expected: String = (0..40)
        .map(|i| format!("{{\"seq\":{i},\"type\":\"message\",\"role\":\"user\",\"content\":\"AI Cleaner zstd compressed block test line {i}\"}}\n"))
        .collect();

    let decoded =
        ZstandardDecoder::decompress_prefix(compressed_frame, 16_384, None).expect("decoded");
    assert_eq!(String::from_utf8(decoded).unwrap(), expected);

    let mut two_frames = compressed_frame.to_vec();
    two_frames.extend_from_slice(&make_skippable_frame(&[0x01, 0x02]));
    two_frames.extend_from_slice(compressed_frame);
    let full_two =
        ZstandardDecoder::decompress_prefix(&two_frames, 16_384, None).expect("two frames");
    assert_eq!(
        String::from_utf8(full_two).unwrap(),
        format!("{expected}{expected}")
    );

    let capped = ZstandardDecoder::decompress_prefix(&two_frames, 512, None).expect("capped");
    assert_eq!(capped.len(), 512);
    assert_eq!(capped, &expected.as_bytes()[..512]);
}

#[test]
fn fuzz_malformed_and_mutated_inputs_never_crash_and_respect_output_cap() {
    let valid_seed = make_raw_frame(b"{\"type\":\"session\",\"title\":\"fuzz-seed\"}\n", None);
    let mut state: u64 = 0x9E37_79B9_7F4A_7C15;
    let mut next_byte = || -> u8 {
        state = state
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        ((state >> 56) & 0xFF) as u8
    };

    let cap = 256;
    for i in 0..250usize {
        let input = if i % 2 == 0 {
            let mut buf = valid_seed.clone();
            let mutations = 1 + (i % 5);
            for _ in 0..mutations {
                if !buf.is_empty() {
                    let idx = (next_byte() as usize) % buf.len();
                    buf[idx] ^= next_byte();
                }
            }
            buf
        } else {
            let len = 4 + (i % 96);
            let mut buf = vec![0x28, 0xB5, 0x2F, 0xFD];
            for _ in 0..(len - 4) {
                buf.push(next_byte());
            }
            buf
        };

        if let Some(out) = ZstandardDecoder::decompress_prefix(&input, cap, None) {
            assert!(out.len() <= cap);
        }
        let _ = input.len();
    }
}

#[test]
fn decompress_file_prefix_reads_regular_file_and_honors_guards() {
    let dir = TempDir::new("zstd-file");
    let payload = b"{\"title\":\"from file\"}\n";
    let file_path = dir.path.join("session.jsonl.zst");
    fs::write(&file_path, make_raw_frame(payload, None)).expect("write zst");

    let decoded =
        ZstandardDecoder::decompress_file_prefix(&file_path, 4096, 4096, None, None).expect("ok");
    assert_eq!(decoded, payload);

    assert_eq!(
        ZstandardDecoder::decompress_file_prefix(&file_path, 0, 4096, None, None),
        None
    );
    assert_eq!(
        ZstandardDecoder::decompress_file_prefix(&file_path, 4096, 0, None, None),
        None
    );
    assert_eq!(
        ZstandardDecoder::decompress_file_prefix(
            &dir.path.join("missing.zst"),
            4096,
            4096,
            None,
            None
        ),
        None
    );
}
