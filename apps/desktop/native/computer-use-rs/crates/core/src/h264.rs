//! H.264 parameter sets and low-latency VUI, matching packages/media/src/h264-sps.ts.
use std::borrow::Cow;
#[derive(Default)]
pub struct ParameterSets {
    sps: Vec<u8>,
    pps: Vec<u8>,
}
const START: [u8; 4] = [0, 0, 0, 1];
fn units(bytes: &[u8]) -> Option<Vec<&[u8]>> {
    if bytes.starts_with(&START) || bytes.starts_with(&START[1..]) {
        let mut slices = Vec::new();
        let mut from = 0;
        for (i, w) in bytes.windows(3).enumerate() {
            if w != &START[1..] {
                continue;
            }
            let end = if i > 0 && bytes[i - 1] == 0 { i - 1 } else { i };
            if end > from {
                slices.push(&bytes[from..end])
            }
            from = i + 3;
        }
        if from < bytes.len() {
            slices.push(&bytes[from..])
        }
        return Some(slices);
    }
    let mut data = bytes;
    let mut slices = vec![];
    while !data.is_empty() {
        let n = u32::from_be_bytes(data.get(..4)?.try_into().ok()?) as usize;
        if n == 0 {
            return None;
        }
        slices.push(data.get(4..4 + n)?);
        data = &data[4 + n..];
    }
    Some(slices)
}
impl ParameterSets {
    pub fn configure(&mut self, header: &[u8]) {
        if header.first() == Some(&1) && header.len() >= 7 {
            // AVCDecoderConfigurationRecord.
            let mut pos = 6;
            let mut count = header[5] & 31;
            for group in 0..2 {
                if group == 1 {
                    let Some(&n) = header.get(pos) else { return };
                    count = n;
                    pos += 1
                }
                for _ in 0..count {
                    let Some(length) = header.get(pos..pos + 2) else {
                        return;
                    };
                    let n = u16::from_be_bytes([length[0], length[1]]) as usize;
                    pos += 2;
                    let Some(unit) = header.get(pos..pos + n) else {
                        return;
                    };
                    self.remember(unit);
                    pos += n;
                }
            }
        } else if let Some(nals) = units(header) {
            for nal in nals {
                self.remember(nal)
            }
        }
    }
    fn remember(&mut self, nal: &[u8]) {
        match nal.first().map(|v| v & 31) {
            Some(7) => self.sps = normalize_sps(nal).into_owned(),
            Some(8) => self.pps = nal.to_vec(),
            _ => {}
        }
    }
    pub fn access_unit(&mut self, bytes: &[u8]) -> Option<(bool, Vec<u8>)> {
        let nals = units(bytes)?;
        let mut key = false;
        let mut picture = false;
        for nal in &nals {
            self.remember(nal);
            key |= nal[0] & 31 == 5;
            picture |= matches!(nal[0] & 31, 1..=5)
        }
        // Desktop reads the profile, constraints and level after the SPS NAL header.
        if !picture || key && (self.sps.len() < 4 || self.pps.is_empty()) {
            return None;
        }
        let mut out = Vec::with_capacity(bytes.len() + self.sps.len() + self.pps.len() + 8);
        let mut push = |nal: &[u8]| {
            out.extend(START);
            out.extend_from_slice(nal);
        };
        if key {
            push(&self.sps);
            push(&self.pps)
        }
        for nal in nals {
            if !matches!(nal[0] & 31, 7 | 8) {
                push(nal)
            }
        }
        Some((key, out))
    }
}
struct Bits {
    data: Vec<bool>,
    pos: usize,
}
impl Bits {
    fn take(&mut self, n: usize) -> Option<u32> {
        let bits = self.data.get(self.pos..self.pos + n)?;
        self.pos += n;
        Some(bits.iter().fold(0u32, |v, b| (v << 1) | u32::from(*b)))
    }
    fn bit(&mut self) -> Option<bool> {
        Some(self.take(1)? == 1)
    }
    fn ue(&mut self) -> Option<u32> {
        let mut zeros = 0;
        while !self.bit()? {
            zeros += 1;
            if zeros > 30 {
                return None;
            }
        }
        Some((1 << zeros) - 1 + self.take(zeros)?)
    }
    fn skip_ue(&mut self, n: u32) -> Option<()> {
        for _ in 0..n {
            self.ue()?;
        }
        Some(())
    }
    fn write_ue(&mut self, v: u32) {
        let width = 32 - (v + 1).leading_zeros();
        self.data
            .extend(std::iter::repeat_n(false, (width - 1) as usize));
        self.data
            .extend((0..width).rev().map(|i| (v + 1) & (1 << i) != 0));
    }
    fn finish(mut self) -> Vec<u8> {
        self.data.push(true);
        self.data.resize(self.data.len().next_multiple_of(8), false);
        let mut out = vec![];
        for bits in self.data.chunks_exact(8) {
            let byte = bits.iter().fold(0u8, |v, b| (v << 1) | u8::from(*b));
            if byte <= 3 && out.ends_with(&[0, 0]) {
                out.push(3)
            }
            out.push(byte)
        }
        out
    }
    fn skip_vui(&mut self) -> Option<()> {
        if self.bit()? && self.take(8)? == 255 {
            self.take(32)?;
        }
        if self.bit()? {
            self.take(1)?;
        }
        if self.bit()? {
            self.take(4)?;
            if self.bit()? {
                self.take(24)?;
            }
        }
        if self.bit()? {
            self.skip_ue(2)?;
        }
        if self.bit()? {
            self.take(65)?;
        }
        let mut hrd = false;
        for _ in 0..2 {
            if self.bit()? {
                hrd = true;
                let cpb = self.ue()?;
                if cpb > 31 {
                    return None;
                }
                self.take(8)?;
                for _ in 0..=cpb {
                    self.skip_ue(2)?;
                    self.bit()?;
                }
                self.take(20)?;
            }
        }
        if hrd {
            self.bit()?;
        }
        self.bit()?;
        Some(())
    }
    fn patch(mut self) -> Option<Vec<u8>> {
        self.take(8)?;
        let profile = self.take(8)?;
        self.take(16)?;
        self.ue()?;
        if matches!(
            profile,
            100 | 110 | 122 | 244 | 44 | 83 | 86 | 118 | 128 | 138 | 139 | 134 | 135
        ) {
            let chroma = self.ue()?;
            if chroma > 3 {
                return None;
            }
            if chroma == 3 {
                self.bit()?;
            }
            self.skip_ue(2)?;
            self.bit()?;
            if self.bit()? {
                for i in 0..if chroma == 3 { 12 } else { 8 } {
                    if !self.bit()? {
                        continue;
                    }
                    let mut scale = 8i32;
                    for _ in 0..if i < 6 { 16 } else { 64 } {
                        if scale == 0 {
                            break;
                        }
                        let code = self.ue()? as i32;
                        let delta = if code % 2 == 1 {
                            (code + 1) / 2
                        } else {
                            -code / 2
                        };
                        scale = (scale + delta) & 255;
                    }
                }
            }
        }
        self.ue()?;
        match self.ue()? {
            0 => {
                self.ue()?;
            }
            1 => {
                self.bit()?;
                self.skip_ue(2)?;
                let n = self.ue()?;
                if n > 255 {
                    return None;
                }
                self.skip_ue(n)?
            }
            2 => {}
            _ => return None,
        }
        let mut refs = self.ue()?.max(1);
        self.bit()?;
        self.skip_ue(2)?;
        if !self.bit()? {
            self.bit()?;
        }
        self.bit()?;
        if self.bit()? {
            self.skip_ue(4)?;
        }
        let vui = self.bit()?;
        let mut restricted = false;
        if vui {
            self.skip_vui()?;
            restricted = self.bit()?;
        }
        if restricted {
            self.bit()?;
            self.skip_ue(4)?;
            let pos = self.pos;
            if self.ue()? == 0 {
                return None;
            }
            refs = refs.max(self.ue()?);
            self.data.truncate(pos);
        } else {
            self.data.truncate(self.pos - 1);
            if !vui {
                self.data.push(true);
                self.data.extend([false; 8]);
            }
            self.data.extend([true, true]);
            for n in [0, 0, 15, 15] {
                self.write_ue(n)
            }
        }
        self.write_ue(0);
        self.write_ue(refs);
        Some(self.finish())
    }
}
pub fn normalize_sps(nal: &[u8]) -> Cow<'_, [u8]> {
    if nal.len() < 4 || nal.len() > 65536 || nal[0] & 31 != 7 {
        return Cow::Borrowed(nal);
    }
    let mut bits = Bits {
        data: Vec::with_capacity(nal.len() * 8),
        pos: 0,
    };
    for (i, &b) in nal.iter().enumerate() {
        if i >= 2 && nal[i - 2..i] == [0, 0] && b == 3 {
            continue;
        }
        bits.data.extend((0..8).rev().map(|n| b & (1 << n) != 0));
    }
    bits.patch().map(Cow::Owned).unwrap_or(Cow::Borrowed(nal))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn real_sps_are_normalized_once() {
        for file in [
            "mac-high.h264",
            "mac.h264",
            "lime-key-128x128.h264",
            "resized.h264",
        ] {
            let bytes=std::fs::read(format!("{}/../../../../../../apps/mobile/modules/phone-display/tests/native/fixtures/{file}",env!("CARGO_MANIFEST_DIR"))).unwrap();
            let sps = units(&bytes)
                .unwrap()
                .into_iter()
                .find(|u| u[0] & 31 == 7)
                .unwrap();
            let fixed = normalize_sps(sps);
            assert_ne!(fixed, sps);
            assert_eq!(normalize_sps(&fixed), fixed);
            let mut sets = ParameterSets::default();
            sets.configure(&bytes);
            let (idr, encoded) = sets.access_unit(&[0, 0, 0, 2, 0x65, 12]).unwrap();
            assert!(idr);
            assert!(encoded.starts_with(&START));
            assert!(encoded.ends_with(&[0, 0, 0, 1, 0x65, 12]));
        }
        assert!(matches!(
            normalize_sps(&[0x67, 0x64, 0, 0x28]),
            Cow::Borrowed(_)
        ));
    }
}
