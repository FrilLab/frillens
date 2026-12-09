/// Check a bounded slice of FLOAT VEC3 positions or unsigned scalar indices.
/// The caller verifies accessor layout and supplies a per-primitive index limit.
pub fn validate_glb_values(
    bytes: &[u8],
    stride: usize,
    count: usize,
    component: u32,
    limit: u32,
) -> bool {
    let width = match component {
        5121 => 1,
        5123 => 2,
        5125 => 4,
        5126 => 12,
        _ => return false,
    };
    if count == 0 || stride < width || bytes.len() > 1024 * 1024 {
        return false;
    }
    if (count - 1)
        .checked_mul(stride)
        .and_then(|n| n.checked_add(width))
        != Some(bytes.len())
    {
        return false;
    }
    for index in 0..count {
        let at = index * stride;
        let value = &bytes[at..at + width];
        if component == 5126 {
            for axis in value.chunks_exact(4) {
                let number = f32::from_le_bytes([axis[0], axis[1], axis[2], axis[3]]);
                if !number.is_finite() {
                    return false;
                }
            }
        } else {
            let number = match component {
                5121 => u32::from(value[0]),
                5123 => u32::from(u16::from_le_bytes([value[0], value[1]])),
                _ => u32::from_le_bytes([value[0], value[1], value[2], value[3]]),
            };
            if number >= limit {
                return false;
            }
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn indices_check_each_value_and_stride() {
        assert!(validate_glb_values(&[0, 0, 2, 0], 2, 2, 5123, 3));
        assert!(!validate_glb_values(&[0, 0, 3, 0], 2, 2, 5123, 3));
        assert!(!validate_glb_values(&[0, 0, 2], 2, 2, 5123, 3));
        assert!(validate_glb_values(&[1, 0, 0, 0, 2], 4, 2, 5121, 3));
    }

    #[test]
    fn positions_reject_non_finite_values() {
        assert!(validate_glb_values(&[0; 12], 12, 1, 5126, 0));
        let mut values = [0; 12];
        values[4..8].copy_from_slice(&f32::NAN.to_le_bytes());
        assert!(!validate_glb_values(&values, 12, 1, 5126, 0));
    }
}
