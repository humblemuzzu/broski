//! Files the phone uploads into a terminal: the daemon's own folder for providers that take none
//! themselves, and the names and ids every upload uses.

mod files;
mod name;

use broski_mux_proto::{ErrorKind, ReplyError};

pub use files::UploadDir;

/// A version 4 UUID in lower-case canonical form: Rex wants one in an upload's ref, and it makes a
/// kept file's name unguessable and new.
pub(crate) fn uuid() -> Result<String, ReplyError> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|error| {
        ReplyError::new(
            ErrorKind::ProviderOffline,
            format!("no randomness: {error}"),
        )
    })?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    ))
}

#[cfg(test)]
mod tests {
    use super::uuid;

    #[test]
    fn an_id_is_a_canonical_version_4_uuid() {
        let id = uuid().expect("random");
        let parts: Vec<&str> = id.split('-').collect();
        assert_eq!(
            parts.iter().map(|part| part.len()).collect::<Vec<_>>(),
            [8, 4, 4, 4, 12]
        );
        assert!(parts[2].starts_with('4'));
        assert!(matches!(parts[3].as_bytes()[0], b'8' | b'9' | b'a' | b'b'));
    }
}
