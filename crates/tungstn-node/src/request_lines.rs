//! Bounded stdio request frames. A frame can contain account credentials.
use std::io;
use tokio::io::{AsyncRead, AsyncReadExt};
use zeroize::{Zeroize, Zeroizing};

pub(super) const MAX_REQUEST_BYTES: usize = 96 * 1024 * 1024;

pub(super) struct RequestLines<R> {
    input: R,
    scratch: Zeroizing<Vec<u8>>,
    start: usize,
    end: usize,
    limit: usize,
}

impl<R: AsyncRead + Unpin> RequestLines<R> {
    pub(super) fn new(input: R, limit: usize) -> Self {
        Self {
            input,
            scratch: Zeroizing::new(vec![0; 8192]),
            start: 0,
            end: 0,
            limit,
        }
    }

    pub(super) async fn next_line(&mut self) -> io::Result<Option<Zeroizing<Vec<u8>>>> {
        let mut frame = Zeroizing::new(Vec::new());
        loop {
            if self.start == self.end {
                self.end = self.input.read(&mut self.scratch).await?;
                self.start = 0;
                if self.end == 0 {
                    return Ok((!frame.is_empty()).then_some(frame));
                }
            }
            let chunk = &mut self.scratch[self.start..self.end];
            let newline = chunk.iter().position(|byte| *byte == b'\n');
            let count = newline.unwrap_or(chunk.len());
            if count > self.limit - frame.len() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Request exceeds frame limit",
                ));
            }
            let required = frame.len() + count;
            if required > frame.capacity() {
                // Vec's normal growth can discard a copy of the old plaintext allocation.
                let capacity = required
                    .max(frame.capacity().saturating_mul(2))
                    .min(self.limit);
                let mut larger = Zeroizing::new(Vec::with_capacity(capacity));
                larger.extend_from_slice(&frame);
                frame = larger;
            }
            frame.extend_from_slice(&chunk[..count]);
            let consumed = count + usize::from(newline.is_some());
            chunk[..consumed].zeroize();
            self.start += consumed;
            if newline.is_some() {
                return Ok(Some(frame));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn caps_single_lines_and_wipes_consumed_bytes_between_requests() -> io::Result<()> {
        let mut lines = RequestLines::new(&b"one\n\ntwo"[..], 3);
        assert_eq!(**lines.next_line().await?.expect("first"), b"one"[..]);
        assert_eq!(lines.scratch[..4], [0; 4]);
        assert!(lines.next_line().await?.expect("empty").is_empty());
        assert_eq!(**lines.next_line().await?.expect("last"), b"two"[..]);
        assert!(lines.next_line().await?.is_none());
        assert!(
            RequestLines::new(&b"long\n"[..], 3)
                .next_line()
                .await
                .is_err()
        );
        Ok(())
    }
}
