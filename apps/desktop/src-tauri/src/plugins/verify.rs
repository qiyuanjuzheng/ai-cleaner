use serde_json::json;

use crate::HostError;

use super::models::RegistryPluginIcons;
use super::{
    ALLOWED_PACK_FILES, MAX_ASSET_BYTES, MAX_MANIFEST_BYTES, PNG_MAGIC, REGISTRY_PUBLIC_KEY_HEX,
    WINDOWS_RESERVED_NAMES,
};

pub(super) fn decode_hex(input: &str) -> Option<Vec<u8>> {
    let bytes = input.trim().as_bytes();
    if bytes.len() % 2 != 0 {
        return None;
    }
    bytes
        .chunks(2)
        .map(|pair| {
            let hi = (pair[0] as char).to_digit(16)?;
            let lo = (pair[1] as char).to_digit(16)?;
            Some((hi * 16 + lo) as u8)
        })
        .collect()
}

/// Verifies `signature_hex` (64-byte Ed25519 signature, hex) over the exact registry bytes.
pub fn verify_registry_signature(
    registry_bytes: &[u8],
    signature_hex: &str,
    public_key: &[u8; 32],
) -> Result<(), String> {
    let signature = decode_hex(signature_hex)
        .filter(|sig| sig.len() == 64)
        .ok_or_else(|| "插件市场索引签名格式无效".to_string())?;
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, public_key)
        .verify(registry_bytes, &signature)
        .map_err(|_| "插件市场索引签名校验失败".to_string())
}

pub(super) fn pinned_registry_public_key() -> [u8; 32] {
    let decoded = decode_hex(REGISTRY_PUBLIC_KEY_HEX).expect("valid pinned registry key");
    decoded.try_into().expect("32-byte pinned registry key")
}

/// Pure-Rust FIPS 180-4 SHA-256 digest returning a 64-character lowercase hex string.
pub fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let compress = |state: &mut [u32; 8], block: &[u8; 64]| {
        let mut w = [0u32; 64];
        for i in 0..16 {
            let j = i * 4;
            w[i] = u32::from_be_bytes([block[j], block[j + 1], block[j + 2], block[j + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = *state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(hh);
    };

    let mut chunks = data.chunks_exact(64);
    for chunk in &mut chunks {
        let block: &[u8; 64] = chunk.try_into().expect("64-byte chunk");
        compress(&mut h, block);
    }

    let rem = chunks.remainder();
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut tail = [0u8; 128];
    tail[..rem.len()].copy_from_slice(rem);
    tail[rem.len()] = 0x80;

    let final_len = if rem.len() < 56 { 64 } else { 128 };
    tail[final_len - 8..final_len].copy_from_slice(&bit_len.to_be_bytes());

    let first_block: &[u8; 64] = tail[..64].try_into().expect("first tail block");
    compress(&mut h, first_block);
    if final_len == 128 {
        let second_block: &[u8; 64] = tail[64..128].try_into().expect("second tail block");
        compress(&mut h, second_block);
    }

    let mut hex = String::with_capacity(64);
    for word in h {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{word:08x}");
    }
    hex
}

/// Validates a plugin ID against `^[a-z0-9][a-z0-9-]{1,38}$` and rejects Windows reserved names.
pub fn validate_plugin_id(id: &str) -> Result<(), HostError> {
    let bytes = id.as_bytes();
    let valid_shape = (2..=39).contains(&bytes.len())
        && is_lower_ascii_alnum(bytes[0])
        && bytes[1..]
            .iter()
            .all(|&b| is_lower_ascii_alnum(b) || b == b'-');

    if !valid_shape || WINDOWS_RESERVED_NAMES.contains(&id) {
        return Err(HostError::with_params(
            "host.plugins.invalidId",
            json!({ "id": id }),
            format!("无效的插件 ID：{id}"),
        ));
    }
    Ok(())
}

#[inline]
pub(super) fn is_lower_ascii_alnum(byte: u8) -> bool {
    byte.is_ascii_lowercase() || byte.is_ascii_digit()
}

pub(super) fn max_bytes_for_file(rel_path: &str) -> Option<usize> {
    if !ALLOWED_PACK_FILES.contains(&rel_path) {
        return None;
    }
    if rel_path == "manifest.json" {
        Some(MAX_MANIFEST_BYTES)
    } else {
        Some(MAX_ASSET_BYTES)
    }
}

pub(super) fn is_valid_png(bytes: &[u8]) -> bool {
    bytes.len() >= PNG_MAGIC.len() && bytes[..PNG_MAGIC.len()] == PNG_MAGIC
}

/// Standard RFC 4648 base64 encoder without external crate dependencies.
pub(super) fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

pub(super) fn png_to_data_url(bytes: &[u8]) -> String {
    format!("data:image/png;base64,{}", base64_encode(bytes))
}

pub(super) fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(super) fn validate_url_scheme(url: &str, allow_loopback_http: bool) -> bool {
    if url.is_empty() || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return false;
    }
    if let Some(rest) = url.strip_prefix("https://") {
        return !rest.is_empty() && !rest.starts_with('/');
    }
    if allow_loopback_http {
        if let Some(rest) = url.strip_prefix("http://127.0.0.1:") {
            return !rest.is_empty();
        }
    }
    false
}

pub(super) fn extract_url_origin(url: &str) -> Option<String> {
    let (scheme, rest) = url.split_once("://")?;
    let scheme_lower = scheme.to_ascii_lowercase();
    if scheme_lower != "https" && scheme_lower != "http" {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next()?;
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    Some(format!("{scheme_lower}://{}", authority.to_ascii_lowercase()))
}

pub(super) fn normalize_url_with_lowercase_origin(url: &str) -> Option<String> {
    let origin = extract_url_origin(url)?;
    let (_, rest) = url.split_once("://")?;
    let path_and_rest = match rest.find(['/', '?', '#']) {
        Some(idx) => &rest[idx..],
        None => "",
    };
    Some(format!("{origin}{path_and_rest}"))
}

pub(super) fn extract_url_directory_prefix(url: &str) -> Option<String> {
    let normalized = normalize_url_with_lowercase_origin(url)?;
    let without_query = normalized.split(['?', '#']).next()?;
    let last_slash = without_query.rfind('/')?;
    // Ensure the slash is after the `scheme://authority` part.
    let scheme_end = without_query.find("://")? + 3;
    if last_slash < scheme_end {
        return Some(format!("{without_query}/"));
    }
    Some(without_query[..=last_slash].to_string())
}

pub(super) fn url_matches_trusted_prefix(candidate: &str, expected_prefix: &str) -> bool {
    let Some(normalized) = normalize_url_with_lowercase_origin(candidate) else {
        return false;
    };
    let path_only = normalized.split(['?', '#']).next().unwrap_or("");
    if path_only.split('/').any(|seg| seg == "..") {
        return false;
    }
    path_only.starts_with(expected_prefix)
}

pub(super) fn validate_base_url(
    base_url: &str,
    registry_url: &str,
    allow_loopback_http: bool,
) -> Result<(), String> {
    if !validate_url_scheme(base_url, allow_loopback_http) {
        return Err(format!("不允许的插件仓库地址协议：{base_url}"));
    }
    if !base_url.ends_with('/') {
        return Err(format!("插件仓库 baseUrl 必须以 / 结尾：{base_url}"));
    }
    let expected_prefix = extract_url_directory_prefix(registry_url)
        .ok_or_else(|| format!("无效的插件市场索引地址：{registry_url}"))?;
    if !url_matches_trusted_prefix(base_url, &expected_prefix) {
        return Err(format!(
            "插件仓库 baseUrl 不在受信任的仓库路径前缀下：{base_url}"
        ));
    }
    Ok(())
}

pub(super) fn assign_icon_slot(
    icons: &mut RegistryPluginIcons,
    rel_path: &str,
    data_url: Option<String>,
) {
    match rel_path {
        "logo.png" => icons.logo_data_url = data_url,
        "logo-light.png" => icons.logo_light_data_url = data_url,
        "logo-dark.png" => icons.logo_dark_data_url = data_url,
        _ => {}
    }
}
