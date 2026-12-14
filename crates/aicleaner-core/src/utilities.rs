use std::cmp::Ordering;

use ring::digest::{Context, SHA256};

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

/// Computes lowercase hex SHA-256 digest via `ring::digest::SHA256`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut ctx = Context::new(&SHA256);
    ctx.update(bytes);
    let digest = ctx.finish();
    let mut out = String::with_capacity(64);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    for &b in digest.as_ref() {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn natural_sort_handles_numbers_and_leading_zeros() {
        let mut items = vec!["v10.0", "v2.0", "v2.10", "v2.2", "v02.0"];
        items.sort_by(|a, b| CoreTextCompare::natural_cmp(a, b));
        // Matches Swift CoreTextCompare.naturalAscending: fewer leading zeros sort before more
        // leading zeros at the numeric segment before advancing to trailing segments.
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
}
