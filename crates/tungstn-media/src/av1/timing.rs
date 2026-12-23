//! Compatibility with the pinned cros-codecs parser's 31-bit bit-reader limit.
//!
//! AV1 timing_info contains two unsigned 32-bit fields (AV1 specification §5.5.3).
//! Read them as two 16-bit halves, then parse the rest of the sequence using a
//! temporary header without timing_info. Restore the exact timing structure before
//! parsing frames. The access unit and cached sequence keep their original bytes.
//! Decoder-model timing is deliberately unsupported: it has additional 32-bit fields
//! and changes frame-header syntax, unlike display timing alone.

use super::Av1Error;
use cros_codecs::codec::av1::parser::{Obu, ObuAction, ObuType, ParsedObu, Parser, TimingInfo};
use std::rc::Rc;

struct TimingBits<'a> {
    bytes: &'a [u8],
    position: usize,
}
impl<'a> TimingBits<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, position: 0 }
    }
    fn read_bits(&mut self, count: usize) -> Result<u32, String> {
        if count > 32 || count > (self.bytes.len() * 8).saturating_sub(self.position) {
            return Err("truncated AV1 display timing".into());
        }
        let mut value = 0;
        for _ in 0..count {
            value = (value << 1)
                | u32::from((self.bytes[self.position / 8] >> (7 - self.position % 8)) & 1);
            self.position += 1;
        }
        Ok(value)
    }
    fn read_bit(&mut self) -> Result<bool, String> {
        Ok(self.read_bits(1)? != 0)
    }
    fn skip_bits(&mut self, count: usize) -> Result<(), String> {
        self.read_bits(count).map(|_| ())
    }
}

pub(super) fn parse_obu<'a>(parser: &mut Parser, obu: Obu<'a>) -> Result<ParsedObu<'a>, Av1Error> {
    if obu.header.obu_type != ObuType::SequenceHeader {
        return parser.parse_obu(obu).map_err(Av1Error::Parser);
    }
    let payload = obu.as_ref();
    let first = *payload.first().ok_or(Av1Error::InvalidAv1)?;
    // The surrounding contract only supports Profile 0 moving pictures.
    if first & 0xf8 != 0 || payload.len() > 64 * 1024 {
        return Err(Av1Error::InvalidAv1);
    }
    if first & 4 == 0 {
        return parser.parse_obu(obu).map_err(Av1Error::Parser);
    }
    let (timing, rest) = display_timing(payload).map_err(Av1Error::Parser)?;
    let normalized = without_timing(payload, rest);
    let ObuAction::Process(normalized_obu) =
        parser.read_obu(&normalized).map_err(Av1Error::Parser)?
    else {
        return Err(Av1Error::InvalidAv1);
    };
    if normalized_obu.bytes_used != normalized.len() {
        return Err(Av1Error::InvalidAv1);
    }
    let ParsedObu::SequenceHeader(mut sequence) =
        parser.parse_obu(normalized_obu).map_err(Av1Error::Parser)?
    else {
        return Err(Av1Error::InvalidAv1);
    };
    let restored = Rc::make_mut(&mut sequence);
    restored.timing_info_present_flag = true;
    restored.timing_info = timing;
    parser.sequence_header = Some(sequence.clone());
    Ok(ParsedObu::SequenceHeader(sequence))
}

fn display_timing(payload: &[u8]) -> Result<(TimingInfo, usize), String> {
    let mut reader = TimingBits::new(payload);
    reader.skip_bits(6)?;
    let mut timing = TimingInfo {
        num_units_in_display_tick: unsigned32(&mut reader)?,
        time_scale: unsigned32(&mut reader)?,
        equal_picture_interval: reader.read_bit()?,
        ..Default::default()
    };
    if timing.num_units_in_display_tick == 0 || timing.time_scale == 0 {
        return Err("AV1 display timing must have a nonzero clock and tick".into());
    }
    if timing.equal_picture_interval {
        let mut leading = 0;
        while !reader.read_bit()? {
            leading += 1;
            if leading >= 32 {
                return Err("AV1 picture interval exceeds supported bounds".into());
            }
        }
        timing.num_ticks_per_picture_minus_1 =
            (1_u32 << leading) - 1 + reader.read_bits(leading)?;
    }
    if reader.read_bit()? {
        return Err("AV1 decoder-model timing is unsupported".into());
    }
    Ok((timing, reader.position))
}

fn unsigned32(reader: &mut TimingBits<'_>) -> Result<u32, String> {
    Ok((reader.read_bits(16)? << 16) | reader.read_bits(16)?)
}

fn without_timing(payload: &[u8], rest: usize) -> Vec<u8> {
    let remaining = payload.len() * 8 - rest;
    let mut normalized = vec![0_u8; (6 + remaining).div_ceil(8)];
    normalized[0] = payload[0] & 0xf8;
    for bit in 0..remaining {
        let value = (payload[(rest + bit) / 8] >> (7 - (rest + bit) % 8)) & 1;
        normalized[(6 + bit) / 8] |= value << (7 - (6 + bit) % 8);
    }
    let mut obu = vec![0x0a]; // Sequence header, explicit OBU size, no extension.
    let mut length = normalized.len();
    loop {
        let byte = (length & 127) as u8;
        length >>= 7;
        obu.push(byte | if length == 0 { 0 } else { 128 });
        if length == 0 {
            break;
        }
    }
    obu.extend_from_slice(&normalized);
    obu
}

#[cfg(test)]
mod tests {
    use super::*;

    // Exact sequence from this project's synthetic 640x360 AMD hardware probe.
    const SEQUENCE: &[u8] = &[
        0x0a, 0x97, 0, 0x04, 0, 0, 0x0f, 0xa0, 0, 3, 0xa9, 0x83, 0, 0, 1, 0x98, 0x9f, 0xec, 0xfd,
        0, 0x27, 0xd1, 1, 1, 1, 4,
    ];

    #[test]
    fn parses_hardware_sequence_and_restores_exact_display_timing() {
        let mut parser = Parser::default();
        let ObuAction::Process(obu) = parser.read_obu(SEQUENCE).expect("OBU") else {
            panic!("sequence");
        };
        let ParsedObu::SequenceHeader(sequence) = parse_obu(&mut parser, obu).expect("sequence")
        else {
            panic!("sequence");
        };
        assert!(sequence.timing_info_present_flag);
        assert_eq!(sequence.timing_info.num_units_in_display_tick, 1000);
        assert_eq!(sequence.timing_info.time_scale, 60_000);
        assert!(sequence.timing_info.equal_picture_interval);
        assert_eq!(sequence.timing_info.num_ticks_per_picture_minus_1, 0);
        assert!(!sequence.decoder_model_info_present_flag);
        assert_eq!(sequence.max_frame_width_minus_1, 639);
        assert_eq!(sequence.max_frame_height_minus_1, 359);
        assert_eq!(
            parser.sequence_header.as_ref().expect("state").timing_info,
            sequence.timing_info
        );
    }

    #[test]
    fn unsigned_timing_retains_high_bit_and_rejects_truncation() {
        for value in [0_u32, 0x7fff_ffff, 0x8000_0000, u32::MAX] {
            let bytes = value.to_be_bytes();
            assert_eq!(
                unsigned32(&mut TimingBits::new(&bytes)).expect("32 bits"),
                value
            );
        }
        for length in 0..4 {
            assert!(unsigned32(&mut TimingBits::new(&[0; 4][..length])).is_err());
        }
        let payload = &SEQUENCE[3..];
        for length in 0..9 {
            assert!(display_timing(&payload[..length]).is_err());
        }
        let mut model = payload.to_vec();
        model[9] |= 0x80;
        assert!(
            display_timing(&model)
                .expect_err("decoder model")
                .contains("decoder-model")
        );
        assert!(display_timing(&[0; 16]).is_err());
    }
}
