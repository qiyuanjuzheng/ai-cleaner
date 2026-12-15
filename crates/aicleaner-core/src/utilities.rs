use std::cmp::Ordering;

use ring::digest::{Context, SHA256};
use ring::rand::{SecureRandom, SystemRandom};

use crate::platform::FileTimestamp;

/// Deterministic, ICU-free text comparators mirroring Swift `CoreTextCompare`.
pub struct CoreTextCompare;

impl CoreTextCompare {
    /// Case-insensitive lexicographical comparison (tie-breaking on original string).
    pub fn case_insensitive_cmp(lhs: &str, rhs: &str) -> Ordering {
        let l = lhs.to_lowercase();
        let r = rhs.to_lowercase();
        match l.cmp(&r) {
            Ordering::Equal => lhs.cmp(rhs),
            ord => ord,
        }
    }

    /// Natural sort order: consecutive ASCII digits compare numerically, text compares case-insensitively.
    pub fn natural_cmp(lhs: &str, rhs: &str) -> Ordering {
        let l_chars: Vec<char> = lhs.to_lowercase().chars().collect();
        let r_chars: Vec<char> = rhs.to_lowercase().chars().collect();
        let mut i = 0;
        let mut j = 0;

        while i < l_chars.len() && j < r_chars.len() {
            let l_digit = l_chars[i].is_ascii_digit();
            let r_digit = r_chars[j].is_ascii_digit();
            if l_digit && r_digit {
                let l_start = i;
                while i < l_chars.len() && l_chars[i].is_ascii_digit() {
                    i += 1;
                }
                let r_start = j;
                while j < r_chars.len() && r_chars[j].is_ascii_digit() {
                    j += 1;
                }

                let mut lz = l_start;
                while lz < i && l_chars[lz] == '0' {
                    lz += 1;
                }
                let mut rz = r_start;
                while rz < j && r_chars[rz] == '0' {
                    rz += 1;
                }

                let l_sig = i - lz;
                let r_sig = j - rz;
                if l_sig != r_sig {
                    return l_sig.cmp(&r_sig);
                }
                for offset in 0..l_sig {
                    if l_chars[lz + offset] != r_chars[rz + offset] {
                        return l_chars[lz + offset].cmp(&r_chars[rz + offset]);
                    }
                }
                let l_total = i - l_start;
                let r_total = j - r_start;
                if l_total != r_total {
                    return l_total.cmp(&r_total);
                }
            } else {
                if l_chars[i] != r_chars[j] {
                    return l_chars[i].cmp(&r_chars[j]);
                }
                i += 1;
                j += 1;
            }
        }

        match l_chars.len().cmp(&r_chars.len()) {
            Ordering::Equal => lhs.cmp(rhs),
            ord => ord,
        }
    }
}

/// Streaming SHA-256 hasher backed by `ring::digest::SHA256`.
pub struct Sha256Hasher {
    ctx: Context,
}

impl Sha256Hasher {
    pub fn new() -> Self {
        Self {
            ctx: Context::new(&SHA256),
        }
    }

    pub fn update(&mut self, bytes: &[u8]) {
        self.ctx.update(bytes);
    }

    pub fn finalize_hex(self) -> String {
        let digest = self.ctx.finish();
        let mut out = String::with_capacity(64);
        const HEX: &[u8; 16] = b"0123456789abcdef";
        for &b in digest.as_ref() {
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
        out
    }
}

impl Default for Sha256Hasher {
    fn default() -> Self {
        Self::new()
    }
}

/// Computes lowercase hex SHA-256 digest via `ring::digest::SHA256`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256Hasher::new();
    hasher.update(bytes);
    hasher.finalize_hex()
}

/// Generates an uppercase RFC 4122 v4 UUID string matching Swift `UUID().uuidString`.
pub fn generate_uuid_v4() -> String {
    let rng = SystemRandom::new();
    let mut bytes = [0u8; 16];
    rng.fill(&mut bytes).expect("OS CSPRNG unavailable");
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!(
        "{:02X}{:02X}{:02X}{:02X}-{:02X}{:02X}-{:02X}{:02X}-{:02X}{:02X}-{:02X}{:02X}{:02X}{:02X}{:02X}{:02X}",
        bytes[0], bytes[1], bytes[2], bytes[3],
        bytes[4], bytes[5],
        bytes[6], bytes[7],
        bytes[8], bytes[9],
        bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
    )
}

/// Encodes `bytes` into standard RFC 4648 base64 (with `=` padding).
pub fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    let mut chunks = bytes.chunks_exact(3);
    for chunk in &mut chunks {
        let n = ((chunk[0] as u32) << 16) | ((chunk[1] as u32) << 8) | (chunk[2] as u32);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push(TABLE[(n & 0x3f) as usize] as char);
    }
    let rem = chunks.remainder();
    match rem.len() {
        1 => {
            let n = (rem[0] as u32) << 16;
            out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
            out.push('=');
            out.push('=');
        }
        2 => {
            let n = ((rem[0] as u32) << 16) | ((rem[1] as u32) << 8);
            out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
            out.push('=');
        }
        _ => {}
    }
    out
}

/// Deserializer helper for `#[serde(default, deserialize_with = "...")]`: allows omitted fields
/// (via `#[serde(default)]`) while rejecting explicit JSON `null` values (mirroring `ClientPackField.validate`).
pub fn deserialize_non_null_option<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

/// Pure-integer Gregorian calendar conversion (Howard Hinnant's civil algorithm).
pub fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400) as u64; // [0, 399]
    let m = u64::from(month);
    let d = u64::from(day);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1; // [0, 365]
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy; // [0, 146096]
    era * 146_097 + doe as i64 - 719_468
}

/// Converts days since 1970-01-01 to `(year, month, day)`.
pub fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let year = if m <= 2 { y + 1 } else { y };
    (year, m as u32, d as u32)
}

/// Returns Unix timestamp (seconds) of the start of the calendar day in `tz_offset_secs`.
pub fn start_of_day_secs(unix_secs: i64, tz_offset_secs: i64) -> i64 {
    let local = unix_secs + tz_offset_secs;
    let local_day_start = local.div_euclid(86_400) * 86_400;
    local_day_start - tz_offset_secs
}

/// Formats `FileTimestamp` as UTC ISO-8601 (`YYYY-MM-DDTHH:MM:SSZ`), matching Swift `JSONEncoder.dateEncodingStrategy = .iso8601`.
pub fn format_iso8601_utc(ts: FileTimestamp) -> String {
    let secs = ts.seconds;
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = sod / 3600;
    let minute = (sod % 3600) / 60;
    let second = sod % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

/// Formats `FileTimestamp` as compact UTC (`YYYYMMDDTHHMMSSZ`), matching `CoreStorageIO.formatCompactUTCTimestamp`.
pub fn format_compact_utc(ts: FileTimestamp) -> String {
    let secs = ts.seconds;
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = sod / 3600;
    let minute = (sod % 3600) / 60;
    let second = sod % 60;
    format!("{year:04}{month:02}{day:02}T{hour:02}{minute:02}{second:02}Z")
}

/// Parses RFC 3339 / ISO-8601 timestamp strings (`YYYY-MM-DDTHH:MM:SS[.fff][Z|±HH:MM|±HHMM]`).
pub fn parse_iso8601(raw: &str) -> Option<FileTimestamp> {
    let s = raw.trim();
    if s.len() < 20 || !s.is_ascii() {
        return None;
    }
    let bytes = s.as_bytes();
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || !matches!(bytes[10], b'T' | b't' | b' ')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let parse_digits = |slice: &str| -> Option<i64> {
        if !slice.is_empty() && slice.bytes().all(|b| b.is_ascii_digit()) {
            slice.parse().ok()
        } else {
            None
        }
    };
    let year: i64 = parse_digits(&s[0..4])?;
    let month: u32 = parse_digits(&s[5..7])? as u32;
    let day: u32 = parse_digits(&s[8..10])? as u32;
    let hour: i64 = parse_digits(&s[11..13])?;
    let minute: i64 = parse_digits(&s[14..16])?;
    let second: i64 = parse_digits(&s[17..19])?;

    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }

    let mut rest = &s[19..];
    let mut nanos: i32 = 0;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits_len = after_dot
            .bytes()
            .take_while(|b| b.is_ascii_digit())
            .count();
        if digits_len == 0 {
            return None;
        }
        let frac_str = &after_dot[..digits_len];
        let mut scale: i32 = 100_000_000;
        for b in frac_str.bytes().take(9) {
            nanos += i32::from(b - b'0') * scale;
            scale /= 10;
        }
        rest = &after_dot[digits_len..];
    }

    let tz_offset_secs: i64 = if rest.eq_ignore_ascii_case("Z") {
        0
    } else if rest.starts_with('+') || rest.starts_with('-') {
        let sign: i64 = if rest.starts_with('+') { 1 } else { -1 };
        let tz = &rest[1..];
        let (tz_h, tz_m) = if tz.len() == 5 && tz.as_bytes()[2] == b':' {
            (parse_digits(&tz[0..2])?, parse_digits(&tz[3..5])?)
        } else if tz.len() == 4 {
            (parse_digits(&tz[0..2])?, parse_digits(&tz[2..4])?)
        } else if tz.len() == 2 {
            (parse_digits(&tz[0..2])?, 0)
        } else {
            return None;
        };
        if !(0..=23).contains(&tz_h) || !(0..=59).contains(&tz_m) {
            return None;
        }
        sign * (tz_h * 3600 + tz_m * 60)
    } else {
        return None;
    };

    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + hour * 3600 + minute * 60 + second - tz_offset_secs;
    Some(FileTimestamp::new(secs, nanos))
}

/// Serde adapter for ISO-8601 UTC `FileTimestamp` fields (matches Swift `JSONEncoder/Decoder .iso8601`).
pub mod iso8601_timestamp {
    use serde::{Deserialize, Deserializer, Serializer};

    use super::{format_iso8601_utc, parse_iso8601};
    use crate::platform::FileTimestamp;

    pub fn serialize<S: Serializer>(ts: &FileTimestamp, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&format_iso8601_utc(*ts))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<FileTimestamp, D::Error> {
        let s = String::deserialize(deserializer)?;
        parse_iso8601(&s)
            .ok_or_else(|| serde::de::Error::custom(format!("invalid ISO-8601 timestamp: {s}")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn natural_sort_handles_numbers_and_leading_zeros() {
        let mut items = vec!["v10.0", "v2.0", "v2.10", "v2.2", "v02.0"];
        items.sort_by(|a, b| CoreTextCompare::natural_cmp(a, b));
        assert_eq!(items, vec!["v2.0", "v2.2", "v2.10", "v02.0", "v10.0"]);
    }

    #[test]
    fn case_insensitive_cmp_is_deterministic() {
        assert_eq!(
            CoreTextCompare::case_insensitive_cmp("alpha", "Beta"),
            Ordering::Less
        );
        assert_eq!(
            CoreTextCompare::case_insensitive_cmp("Alpha", "alpha"),
            Ordering::Less
        );
    }

    #[test]
    fn sha256_matches_nist_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn iso8601_roundtrips_and_parses_offsets_and_fractions() {
        let ts = parse_iso8601("2026-04-01T12:00:00Z").expect("valid utc");
        assert_eq!(format_iso8601_utc(ts), "2026-04-01T12:00:00Z");
        assert_eq!(format_compact_utc(ts), "20260401T120000Z");

        let offset = parse_iso8601("2026-04-01T20:00:00+08:00").expect("valid offset");
        assert_eq!(offset.seconds, ts.seconds);

        let frac = parse_iso8601("2026-04-01T12:00:00.25Z").expect("valid frac");
        assert_eq!(frac.seconds, ts.seconds);
        assert_eq!(frac.nanoseconds, 250_000_000);

        assert!(parse_iso8601("not-a-date").is_none());
        // Regression tests for non-ASCII byte slicing & signed digits (#13)
        assert!(parse_iso8601("2026-01-01T00:00:0中Z").is_none());
        assert!(parse_iso8601("2026-01-01T00:00:00+0中:00").is_none());
        assert!(parse_iso8601("+202-01-01T00:00:00Z").is_none());
        assert!(parse_iso8601("2026-01-01T00:00:+5Z").is_none());
    }

    #[test]
    fn uuid_v4_has_canonical_uppercase_format() {
        let u1 = generate_uuid_v4();
        let u2 = generate_uuid_v4();
        assert_eq!(u1.len(), 36);
        assert_ne!(u1, u2);
        assert_eq!(u1.as_bytes()[14], b'4');
        assert!(matches!(u1.as_bytes()[19], b'8' | b'9' | b'A' | b'B'));
    }

    #[test]
    fn base64_matches_rfc4648_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foob"), "Zm9vYg==");
        assert_eq!(encode_base64(b"fooba"), "Zm9vYmE=");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
    }
}
