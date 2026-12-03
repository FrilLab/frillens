use crate::Status;

const MAX_BYTES: u64 = 512 * 1024 * 1024;

struct Chunk {
    kind: [u8; 4],
    remaining: u64,
    payload_length: u32,
    prefix: [u8; 16],
    used: usize,
}

#[derive(Default)]
pub struct WaveValidator {
    received: u64,
    declared: Option<u64>,
    prefix: [u8; 12],
    used: usize,
    chunk: Option<Chunk>,
    chunks: usize,
    pcm: bool,
    samples: bool,
    error: Option<Status>,
}

impl WaveValidator {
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
            .filter(|size| *size <= MAX_BYTES)
            .ok_or(Status::Limit)?;
        if self.declared.is_none() {
            let count = input.len().min(12 - self.used);
            self.prefix[self.used..self.used + count].copy_from_slice(&input[..count]);
            self.used += count;
            input = &input[count..];
            if self.used != 12 {
                return Ok(());
            }
            if &self.prefix[..4] != b"RIFF" || &self.prefix[8..] != b"WAVE" {
                return Err(Status::Invalid);
            }
            let size =
                u32::from_le_bytes(self.prefix[4..8].try_into().map_err(|_| Status::Invalid)?);
            let total = u64::from(size) + 8;
            if total > MAX_BYTES {
                return Err(Status::Limit);
            }
            if total < 44 {
                return Err(Status::Invalid);
            }
            self.declared = Some(total);
            self.used = 0;
        }
        if self.declared.is_some_and(|total| self.received > total) {
            return Err(Status::Invalid);
        }
        while !input.is_empty() {
            if let Some(chunk) = self.chunk.as_mut() {
                let count = chunk.remaining.min(input.len() as u64) as usize;
                if &chunk.kind == b"fmt " && chunk.payload_length >= 16 {
                    let prefix = count.min(16 - chunk.used);
                    chunk.prefix[chunk.used..chunk.used + prefix].copy_from_slice(&input[..prefix]);
                    chunk.used += prefix;
                }
                chunk.remaining -= count as u64;
                input = &input[count..];
                if chunk.remaining == 0 {
                    let chunk = self.chunk.take().ok_or(Status::Invalid)?;
                    if &chunk.kind == b"fmt " && chunk.used == 16 {
                        self.pcm = matches!(
                            u16::from_le_bytes([chunk.prefix[0], chunk.prefix[1]]),
                            1 | 3
                        ) && chunk.prefix[2..4] != [0; 2]
                            && chunk.prefix[4..8] != [0; 4];
                    }
                    if &chunk.kind == b"data" && chunk.payload_length > 0 {
                        self.samples = true;
                    }
                }
                continue;
            }
            let count = input.len().min(8 - self.used);
            self.prefix[self.used..self.used + count].copy_from_slice(&input[..count]);
            self.used += count;
            input = &input[count..];
            if self.used != 8 {
                continue;
            }
            self.used = 0;
            self.chunks += 1;
            if self.chunks > 4096 {
                return Err(Status::Limit);
            }
            let kind = self.prefix[..4].try_into().map_err(|_| Status::Invalid)?;
            let size =
                u32::from_le_bytes(self.prefix[4..8].try_into().map_err(|_| Status::Invalid)?);
            if size != 0 {
                self.chunk = Some(Chunk {
                    kind,
                    remaining: u64::from(size) + u64::from(size % 2),
                    payload_length: size,
                    prefix: [0; 16],
                    used: 0,
                });
            }
        }
        Ok(())
    }

    pub fn finish(self) -> Status {
        self.error.unwrap_or_else(|| {
            if self.declared != Some(self.received) || self.chunk.is_some() || self.used != 0 {
                Status::Incomplete
            } else if self.pcm && self.samples {
                Status::Valid
            } else {
                Status::Invalid
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const WAVE: &[u8] = b"RIFF\x26\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0data\x02\0\0\0\0\0";

    #[test]
    fn checks_pcm_across_all_chunk_boundaries_and_refuses_truncation() {
        for step in 1..WAVE.len() {
            let mut validator = WaveValidator::default();
            for part in WAVE.chunks(step) {
                validator.push(part).unwrap();
            }
            assert_eq!(validator.finish(), Status::Valid);
        }
        let mut short = WaveValidator::default();
        short.push(&WAVE[..WAVE.len() - 1]).unwrap();
        assert_eq!(short.finish(), Status::Incomplete);
    }
}
