const MAX_GLB_BYTES: u32 = 256 * 1024 * 1024;

pub struct GlbLayout {
    total: u32,
    next: u32,
    chunks: u8,
    binary: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct InvalidGlb;

impl GlbLayout {
    pub fn new(header: &[u8], total: u32) -> Result<Self, InvalidGlb> {
        if !(20..=MAX_GLB_BYTES).contains(&total)
            || header.get(..8) != Some(b"glTF\x02\0\0\0")
            || u32_at(header, 8) != Some(total)
        {
            return Err(InvalidGlb);
        }
        Ok(Self {
            total,
            next: 12,
            chunks: 0,
            binary: false,
        })
    }

    pub fn chunk(&mut self, header: &[u8]) -> Result<u32, InvalidGlb> {
        let length = u32_at(header, 0).ok_or(InvalidGlb)?;
        let kind = header.get(4..8).ok_or(InvalidGlb)?;
        let next = self
            .next
            .checked_add(8)
            .and_then(|offset| offset.checked_add(length))
            .filter(|end| *end <= self.total)
            .ok_or(InvalidGlb)?;
        if self.chunks >= 32
            || length % 4 != 0
            || ((self.chunks == 0) != (kind == b"JSON"))
            || (self.binary && kind == b"BIN\0")
        {
            return Err(InvalidGlb);
        }
        self.chunks += 1;
        self.next = next;
        self.binary |= kind == b"BIN\0";
        Ok(next)
    }

    pub fn finished(&self) -> bool {
        self.chunks > 0 && self.next == self.total
    }
}

fn u32_at(bytes: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_le_bytes(
        bytes.get(offset..offset.checked_add(4)?)?.try_into().ok()?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn checks_layout_and_alignment_without_payload_reads() {
        let mut layout = GlbLayout::new(b"glTF\x02\0\0\0\x20\0\0\0", 32).unwrap();
        assert_eq!(layout.chunk(b"\x04\0\0\0JSON"), Ok(24));
        assert!(!layout.finished());
        assert_eq!(layout.chunk(b"\xff\xff\xff\xffBIN\0"), Err(InvalidGlb));
        assert_eq!(layout.chunk(b"\0\0\0\0BIN\0"), Ok(32));
        assert!(layout.finished());
    }
}
