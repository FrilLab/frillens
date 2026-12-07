const MAX_MOVIE_METADATA: usize = 2 * 1024 * 1024;
const MAX_BOXES: usize = 4096;
const MAX_NESTED_BOXES: usize = 16384;
const MAX_CHUNK_OFFSETS: usize = 65536;

#[repr(u8)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    Valid = 0,
    Invalid = 1,
    Incomplete = 2,
    Limit = 3,
    Protected = 4,
}

struct BoxHeader {
    kind: [u8; 4],
    payload: Option<u64>,
}

fn parse_header(bytes: &[u8]) -> Result<BoxHeader, Status> {
    let size = u32::from_be_bytes(
        bytes
            .get(..4)
            .ok_or(Status::Incomplete)?
            .try_into()
            .map_err(|_| Status::Invalid)?,
    );
    let kind = bytes
        .get(4..8)
        .ok_or(Status::Incomplete)?
        .try_into()
        .map_err(|_| Status::Invalid)?;
    let payload = match size {
        0 => None,
        1 => Some(
            u64::from_be_bytes(
                bytes
                    .get(8..16)
                    .ok_or(Status::Incomplete)?
                    .try_into()
                    .map_err(|_| Status::Invalid)?,
            )
            .checked_sub(16)
            .ok_or(Status::Invalid)?,
        ),
        size => Some(u64::from(size).checked_sub(8).ok_or(Status::Invalid)?),
    };
    Ok(BoxHeader { kind, payload })
}

struct Payload {
    kind: [u8; 4],
    remaining: Option<u64>,
    length: u64,
    start: u64,
}

pub struct IsoValidator {
    quicktime: bool,
    bytes: u64,
    boxes: usize,
    header: [u8; 16],
    used: usize,
    payload: Option<Payload>,
    metadata: Vec<u8>,
    header_ok: bool,
    movie: bool,
    sample_ranges: Vec<(u64, u64)>,
    chunk_offsets: Vec<u64>,
    failure: Option<Status>,
}

impl IsoValidator {
    pub fn new(quicktime: bool) -> Self {
        Self {
            quicktime,
            bytes: 0,
            boxes: 0,
            header: [0; 16],
            used: 0,
            payload: None,
            metadata: Vec::new(),
            header_ok: false,
            movie: false,
            sample_ranges: Vec::new(),
            chunk_offsets: Vec::new(),
            failure: None,
        }
    }

    pub fn bytes_inspected(&self) -> u64 {
        self.bytes
    }

    pub fn push(&mut self, bytes: &[u8]) -> Result<(), Status> {
        if let Some(status) = self.failure {
            return Err(status);
        }
        let result = self.consume(bytes);
        if let Err(status) = result {
            self.failure = Some(status);
        }
        result
    }

    fn consume(&mut self, mut bytes: &[u8]) -> Result<(), Status> {
        self.bytes = self
            .bytes
            .checked_add(bytes.len() as u64)
            .ok_or(Status::Limit)?;
        while !bytes.is_empty() {
            if let Some(payload) = self.payload.as_mut() {
                let take = payload
                    .remaining
                    .unwrap_or(u64::MAX)
                    .min(bytes.len() as u64) as usize;
                match &payload.kind {
                    b"ftyp" => self
                        .metadata
                        .extend_from_slice(&bytes[..take.min(8 - self.metadata.len())]),
                    b"moov" => {
                        if self.metadata.len() + take > MAX_MOVIE_METADATA {
                            return Err(Status::Limit);
                        }
                        self.metadata.extend_from_slice(&bytes[..take]);
                    }
                    _ => {}
                }
                payload.length += take as u64;
                bytes = &bytes[take..];
                if let Some(remaining) = payload.remaining.as_mut() {
                    *remaining -= take as u64;
                    if *remaining == 0 {
                        self.close_box()?;
                    }
                }
                continue;
            }
            let needed = if self.used >= 8 { 16 } else { 8 };
            let take = (needed - self.used).min(bytes.len());
            self.header[self.used..self.used + take].copy_from_slice(&bytes[..take]);
            self.used += take;
            bytes = &bytes[take..];
            let extended = self.header[..4] == [0, 0, 0, 1];
            if self.used < if extended { 16 } else { 8 } {
                continue;
            }
            if self.boxes == 0 && matches!(&self.header[..4], b"RIFF" | b"OggS" | b"fLaC") {
                return Err(Status::Invalid);
            }
            let BoxHeader { kind, payload } = parse_header(&self.header[..self.used])?;
            self.boxes += 1;
            let start = self.bytes - bytes.len() as u64;
            if self.boxes > MAX_BOXES
                || payload.is_some_and(|size| {
                    start.checked_add(size).is_none_or(|end| end > (1u64 << 53))
                })
            {
                return Err(Status::Limit);
            }
            if matches!(&kind, b"moof" | b"pssh") {
                return Err(Status::Protected);
            }
            self.used = 0;
            self.payload = Some(Payload {
                kind,
                remaining: payload,
                length: 0,
                start,
            });
            if payload == Some(0) {
                self.close_box()?;
            }
        }
        Ok(())
    }

    fn close_box(&mut self) -> Result<(), Status> {
        let payload = self.payload.take().ok_or(Status::Invalid)?;
        match &payload.kind {
            b"ftyp" if self.metadata.len() >= 8 => {
                let brand = &self.metadata[..4];
                self.header_ok = if self.quicktime {
                    brand == b"qt  "
                } else {
                    matches!(
                        brand,
                        b"isom"
                            | b"mp41"
                            | b"mp42"
                            | b"avc1"
                            | b"M4V "
                            | b"M4A "
                            | b"MSNV"
                            | b"dash"
                    ) || (&brand[..3] == b"iso" && matches!(brand[3], b'2'..=b'9'))
                };
            }
            b"moov" => {
                // Preserve the conservative protection check on all movie metadata.
                if self.metadata.windows(4).any(|tag| {
                    matches!(
                        tag,
                        b"encv" | b"enca" | b"sinf" | b"pssh" | b"mvex" | b"tenc" | b"senc"
                    )
                }) {
                    return Err(Status::Protected);
                }
                let mut budget = MAX_NESTED_BOXES;
                validate_children(&self.metadata, 0, &mut budget, &mut self.chunk_offsets)?;
                self.movie = true;
            }
            b"mdat" if payload.length > 0 => {
                let end = payload
                    .start
                    .checked_add(payload.length)
                    .ok_or(Status::Invalid)?;
                self.sample_ranges.push((payload.start, end));
            }
            _ => {}
        }
        self.metadata.clear();
        Ok(())
    }

    pub fn finish(mut self) -> Status {
        if let Some(status) = self.failure {
            return status;
        }
        if let Some(payload) = &self.payload {
            if payload.remaining.is_some() {
                return Status::Incomplete;
            }
            if let Err(status) = self.close_box() {
                return status;
            }
        }
        if self.used != 0 {
            Status::Incomplete
        } else if self.header_ok
            && self.movie
            && !self.sample_ranges.is_empty()
            && self.chunk_offsets.iter().all(|offset| {
                let index = self.sample_ranges.partition_point(|(_, end)| end <= offset);
                self.sample_ranges
                    .get(index)
                    .is_some_and(|(start, _)| start <= offset)
            })
        {
            Status::Valid
        } else {
            Status::Invalid
        }
    }
}

// Only the supported box hierarchy and chunk offset tables are traversed.
// Codec payloads and other sample tables remain opaque.
fn validate_children(
    mut bytes: &[u8],
    depth: u8,
    budget: &mut usize,
    offsets: &mut Vec<u64>,
) -> Result<(), Status> {
    if depth > 8 {
        return Err(Status::Limit);
    }
    while !bytes.is_empty() {
        *budget = budget.checked_sub(1).ok_or(Status::Limit)?;
        let header = parse_header(bytes)?;
        let header_size = if bytes[..4] == [0, 0, 0, 1] { 16 } else { 8 };
        let available = bytes.get(header_size..).ok_or(Status::Incomplete)?;
        let len = header.payload.unwrap_or(available.len() as u64);
        if len > available.len() as u64 {
            return Err(Status::Invalid);
        }
        let (payload, rest) = available.split_at(len as usize);
        if matches!(
            &header.kind,
            b"trak" | b"mdia" | b"minf" | b"stbl" | b"edts" | b"dinf"
        ) {
            validate_children(payload, depth + 1, budget, offsets)?;
        } else if matches!(&header.kind, b"stco" | b"co64") {
            let width = if &header.kind == b"stco" { 4 } else { 8 };
            read_offsets(payload, width, offsets)?;
        }
        bytes = rest;
    }
    Ok(())
}

fn read_offsets(payload: &[u8], width: usize, offsets: &mut Vec<u64>) -> Result<(), Status> {
    if payload.get(..4) != Some(&[0; 4]) {
        return Err(Status::Invalid);
    }
    let count = u32::from_be_bytes(
        payload
            .get(4..8)
            .ok_or(Status::Invalid)?
            .try_into()
            .map_err(|_| Status::Invalid)?,
    ) as usize;
    if count > MAX_CHUNK_OFFSETS - offsets.len() {
        return Err(Status::Limit);
    }
    let body = &payload[8..];
    if count.checked_mul(width) != Some(body.len()) {
        return Err(Status::Invalid);
    }
    for chunk in body.chunks_exact(width) {
        let mut bytes = [0; 8];
        bytes[8 - width..].copy_from_slice(chunk);
        offsets.push(u64::from_be_bytes(bytes));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &[u8] = b"\0\0\0\x10ftypisom\0\0\0\0\0\0\0\x10moov\0\0\0\x08trak\0\0\0\x09mdatX";

    #[test]
    fn handles_every_chunk_boundary() {
        for step in 1..=SAMPLE.len() {
            let mut validator = IsoValidator::new(false);
            for part in SAMPLE.chunks(step) {
                assert_eq!(validator.push(part), Ok(()));
            }
            assert_eq!(validator.finish(), Status::Valid);
        }
    }

    #[test]
    fn requires_chunk_offsets_to_point_into_media_data() {
        let prefix = b"\0\0\0\x10ftypisom\0\0\0\0\0\0\0\x09mdatX";
        for (offset, status) in [
            (24, Status::Valid),
            (2, Status::Invalid),
            (255, Status::Invalid),
        ] {
            let mut validator = IsoValidator::new(false);
            validator.push(prefix).unwrap();
            validator
                .push(b"\0\0\0\x1cmoov\0\0\0\x14stco\0\0\0\0\0\0\0\x01")
                .unwrap();
            validator.push(&[0, 0, 0, offset]).unwrap();
            assert_eq!(validator.finish(), status);
        }
    }

    #[test]
    fn rejects_truncation_overflow_and_protected_metadata() {
        let mut validator = IsoValidator::new(false);
        assert_eq!(validator.push(&SAMPLE[..SAMPLE.len() - 1]), Ok(()));
        assert_eq!(validator.finish(), Status::Incomplete);

        let mut validator = IsoValidator::new(false);
        assert_eq!(
            validator.push(b"\0\0\0\x01free\xff\xff\xff\xff\xff\xff\xff\xff"),
            Err(Status::Limit)
        );

        let mut validator = IsoValidator::new(false);
        assert_eq!(
            validator.push(b"\0\0\0\x0cmoovencv"),
            Err(Status::Protected)
        );

        let mut validator = IsoValidator::new(false);
        assert_eq!(
            validator.push(b"\0\0\0\x10moov\0\0\0\x09trak"),
            Err(Status::Invalid)
        );
    }
}
