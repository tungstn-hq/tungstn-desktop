//! Bound allocations while serializing responses and events for Electron.
use std::io::{self, Write};

pub(crate) fn serialize(value: &impl serde::Serialize, limit: usize) -> serde_json::Result<String> {
    struct Frame {
        bytes: Vec<u8>,
        limit: usize,
    }

    impl Write for Frame {
        fn write(&mut self, data: &[u8]) -> io::Result<usize> {
            if data.len() > self.limit - self.bytes.len() {
                return Err(io::Error::other("Sidecar output exceeds frame limit"));
            }
            self.bytes.extend_from_slice(data);
            Ok(data.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    let mut frame = Frame {
        bytes: Vec::new(),
        limit,
    };
    serde_json::to_writer(&mut frame, value)?;
    String::from_utf8(frame.bytes).map_err(|err| serde_json::Error::io(io::Error::other(err)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounds_escaped_json_and_multibyte_text_in_wire_bytes() {
        let value = "a\n😀";
        let expected = serde_json::to_string(value).expect("JSON string");
        assert_eq!(serialize(&value, expected.len()).expect("fits"), expected);
        assert!(serialize(&value, expected.len() - 1).is_err());
    }
}
