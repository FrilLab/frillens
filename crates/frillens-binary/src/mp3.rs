use crate::Status;

const MAX_BYTES: u64 = 512 * 1024 * 1024;
const MAX_FRAMES: u32 = 2_000_000;

#[derive(Default)]
pub struct Mp3Validator {
    received: u64,
    prefix: [u8; 10],
    used: usize,
    remaining: usize,
    frames: u32,
    reading_id3: bool,
    terminal_tag: bool,
    error: Option<Status>,
}

impl Mp3Validator {
    pub fn push(&mut self, input: &[u8]) -> Result<(), Status> {
        if let Some(error) = self.error {
            return Err(error);
        }
        let result = self.consume(input);
        if let Err(error) = result {
            self.error = Some(error);
        }
        result
    }

    fn consume(&mut self, mut input: &[u8]) -> Result<(), Status> {
        self.received = self
            .received
            .checked_add(input.len() as u64)
            .filter(|total| *total <= MAX_BYTES)
            .ok_or(Status::Limit)?;
        while !input.is_empty() {
            let skip = self.remaining.min(input.len());
            input = &input[skip..];
            self.remaining -= skip;
            if input.is_empty() {
                break;
            }
            if self.terminal_tag {
                return Err(Status::Invalid);
            }
            let needed = if self.reading_id3 { 10 } else { 4 };
            let take = (needed - self.used).min(input.len());
            self.prefix[self.used..self.used + take].copy_from_slice(&input[..take]);
            self.used += take;
            input = &input[take..];
            if self.used != needed {
                continue;
            }
            if self.reading_id3 {
                let mut size = 0usize;
                for &byte in &self.prefix[6..10] {
                    if byte > 127 {
                        return Err(Status::Invalid);
                    }
                    size = (size << 7) | usize::from(byte);
                }
                if size > 8 * 1024 * 1024 {
                    return Err(Status::Limit);
                }
                self.remaining = size
                    + if self.prefix[3] == 4 && self.prefix[5] & 0x10 != 0 {
                        10
                    } else {
                        0
                    };
                self.reading_id3 = false;
            } else if self.frames == 0
                && self.received - input.len() as u64 == 4
                && self.prefix.starts_with(b"ID3")
            {
                if !(2..=4).contains(&self.prefix[3]) {
                    return Err(Status::Invalid);
                }
                self.reading_id3 = true;
                continue;
            } else if self.prefix.starts_with(b"TAG") && self.frames >= 2 {
                self.terminal_tag = true;
                self.remaining = 128 - 4;
            } else {
                if self.frames >= MAX_FRAMES {
                    return Err(Status::Limit);
                }
                self.remaining = frame_length(&self.prefix[..4]).ok_or(Status::Invalid)? - 4;
                self.frames += 1;
            }
            self.used = 0;
        }
        Ok(())
    }

    pub fn finish(self) -> Status {
        if let Some(error) = self.error {
            error
        } else if self.used != 0 || self.remaining != 0 || self.reading_id3 {
            Status::Incomplete
        } else if self.frames >= 2 {
            Status::Valid
        } else {
            Status::Invalid
        }
    }
}

fn frame_length(header: &[u8]) -> Option<usize> {
    let version = (header[1] >> 3) & 3;
    let rate = usize::from((header[2] >> 2) & 3);
    let index = usize::from(header[2] >> 4);
    if header[0] != 255 || header[1] & 224 != 224 || version == 1 || (header[1] >> 1) & 3 != 1 {
        return None;
    }
    let sample_rate = [44_100, 48_000, 32_000].get(rate)?
        / match version {
            3 => 1,
            2 => 2,
            _ => 4,
        };
    let bitrate = match version {
        3 => [
            0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
        ]
        .get(index)?,
        _ => [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160].get(index)?,
    };
    let frame = (if version == 3 { 144_000 } else { 72_000 }) * bitrate / sample_rate
        + usize::from((header[2] >> 1) & 1);
    (frame >= 4 && *bitrate > 0).then_some(frame)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn supports_split_id3_frames_and_truncation() {
        let mut frame = [0; 417];
        frame[..4].copy_from_slice(&[255, 251, 144, 0]);
        let data = [b"ID3\x04\0\0\0\0\0\x01x".as_slice(), &frame, &frame].concat();
        for step in 1..data.len() {
            let mut validator = Mp3Validator::default();
            for chunk in data.chunks(step) {
                validator.push(chunk).unwrap();
            }
            assert_eq!(validator.finish(), Status::Valid);
        }
        let mut validator = Mp3Validator::default();
        validator.push(&data[..data.len() - 1]).unwrap();
        assert_eq!(validator.finish(), Status::Incomplete);
    }
}
