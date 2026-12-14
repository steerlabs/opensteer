//! One media attachment carries one stream. Records are self-delimiting and
//! little-endian after the length-prefixed display.attach response.
use crate::{DisplayState, Size, StreamReason, StreamState};
use parking_lot::Mutex;
use std::{
    collections::VecDeque,
    io,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::{Notify, watch};
use tokio_util::sync::CancellationToken;

pub const VERSION: u8 = 1;
pub const FRAME_HEADER: usize = 40;
const MAX_BYTES: usize = 1 << 20;
const MAX_AGE: Duration = Duration::from_millis(500);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Codec {
    H264 = 1,
    Jpeg = 2,
}
#[derive(Debug)]
pub struct Frame {
    pub codec: Codec,
    pub key: bool,
    pub size: Size,
    pub epoch: u32,
    pub pts_micros: u64,
    pub payload: Vec<u8>,
}
fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid media wire v1 record")
}
fn word(b: &[u8], i: usize) -> u32 {
    u32::from_le_bytes(b[i..i + 4].try_into().unwrap())
}
fn short(b: &[u8], i: usize) -> u16 {
    u16::from_le_bytes(b[i..i + 2].try_into().unwrap())
}
fn valid_size(size: Size) -> bool {
    (1..=16384).contains(&size.width) && (1..=16384).contains(&size.height)
}
impl Frame {
    pub fn encode(&self, stream: u32, sequence: u32, key_sequence: u32) -> io::Result<Vec<u8>> {
        if stream == 0
            || self.pts_micros > crate::MAX_SAFE
            || key_sequence > sequence
            || !valid_size(self.size)
            || !(1..=4 * MAX_BYTES).contains(&self.payload.len())
        {
            return Err(invalid());
        }
        let mut out = Vec::with_capacity(FRAME_HEADER + self.payload.len());
        out.extend([VERSION, 1, u8::from(self.key), self.codec as u8]);
        for n in [
            stream,
            self.epoch,
            sequence,
            key_sequence,
            self.payload.len() as u32,
        ] {
            out.extend(n.to_le_bytes())
        }
        out.extend(self.pts_micros.to_le_bytes());
        out.extend((self.size.width as u16).to_le_bytes());
        out.extend((self.size.height as u16).to_le_bytes());
        out.extend([0; 4]);
        out.extend_from_slice(&self.payload);
        Ok(out)
    }
}
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Rate {
    pub long_side: u16,
    pub bitrate: u32,
    pub fps: u16,
}
#[derive(Debug, PartialEq, Eq)]
pub enum Feedback {
    Ack(u32, u32),
    Key(u32),
    Rate(Rate),
}
impl Feedback {
    pub fn decode(bytes: &[u8], stream: u32) -> io::Result<Self> {
        if bytes.len() < 12 || bytes[0] != VERSION || stream == 0 || word(bytes, 4) != stream {
            return Err(invalid());
        }
        match (bytes[1], bytes.len(), short(bytes, 2)) {
            (2, 16, 0) => Ok(Self::Ack(word(bytes, 8), word(bytes, 12))),
            (3, 12, 0) => Ok(Self::Key(word(bytes, 8))),
            (4, 16, long_side) if short(bytes, 14) == 0 => Ok(Self::Rate(Rate {
                long_side,
                bitrate: word(bytes, 8),
                fps: short(bytes, 12),
            })),
            _ => Err(invalid()),
        }
    }
}
pub fn poster(
    stream: u32,
    epoch: u32,
    size: Size,
    mime: u8,
    payload: &[u8],
) -> io::Result<Vec<u8>> {
    if !valid_size(size)
        || stream == 0
        || !matches!(mime, 1 | 2)
        || !(1..=512 * 1024).contains(&payload.len())
    {
        return Err(invalid());
    }
    let mut out = Vec::with_capacity(20 + payload.len());
    out.extend([VERSION, 5, mime, 0]);
    out.extend(stream.to_le_bytes());
    out.extend(epoch.to_le_bytes());
    out.extend((size.width as u16).to_le_bytes());
    out.extend((size.height as u16).to_le_bytes());
    out.extend((payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
    Ok(out)
}
pub fn control(kind: u8, stream: u32, body: &serde_json::Value) -> io::Result<Vec<u8>> {
    let bytes = serde_json::to_vec(body)?;
    if !matches!(kind, 10..=14 | 16) || bytes.len() > 16384 {
        return Err(invalid());
    }
    let mut out = vec![VERSION, kind, 0, 0];
    out.extend(stream.to_le_bytes());
    out.extend((bytes.len() as u32).to_le_bytes());
    out.extend(bytes);
    Ok(out)
}
#[derive(Default)]
pub struct VideoCredit {
    outstanding: VecDeque<(u32, u32, usize, Instant)>,
    sequence: u32,
    key: Option<u32>,
    epoch: u32,
    last: Option<Instant>,
}
impl VideoCredit {
    pub fn ready(&self, now: Instant, interval: Duration) -> bool {
        self.outstanding.len() < 3
            && self
                .outstanding
                .front()
                .is_none_or(|v| now.duration_since(v.3) < MAX_AGE)
            && self.last.is_none_or(|t| now.duration_since(t) >= interval)
    }
    pub fn lost(&mut self) {
        self.key = None
    }
    pub fn needs_key(&self) -> bool {
        self.key.is_none()
    }
    pub fn acknowledge(&mut self, epoch: u32, sequence: u32) -> bool {
        if self
            .outstanding
            .front()
            .is_some_and(|v| (v.0, v.1) == (epoch, sequence))
        {
            self.outstanding.pop_front();
            true
        } else {
            false
        }
    }
    fn reserve(&mut self, now: Instant, f: &Frame) -> Option<(u32, u32)> {
        let size = f.payload.len() + FRAME_HEADER;
        if !self.ready(now, Duration::ZERO)
            || self.outstanding.iter().map(|v| v.2).sum::<usize>() + size > MAX_BYTES
        {
            self.lost();
            return None;
        }
        if self.epoch != f.epoch {
            self.lost();
            self.epoch = f.epoch
        }
        let seq = self.sequence.checked_add(1)?;
        if f.key {
            self.key = Some(seq)
        }
        let key = self.key?;
        self.sequence = seq;
        self.last = Some(now);
        self.outstanding.push_back((f.epoch, seq, size, now));
        Some((seq, key))
    }
}
#[derive(Default)]
struct Mailbox {
    latest: Option<Frame>,
    credit: VideoCredit,
    rate: Rate,
    attached: bool,
}
struct Inner {
    mailbox: Mutex<Mailbox>,
    ready: Notify,
    stop: CancellationToken,
    state: watch::Sender<DisplayState>,
}
#[derive(Clone)]
pub struct MediaSink(Arc<Inner>);
impl MediaSink {
    pub fn new(stream_id: String) -> Self {
        let (state, _) = watch::channel(DisplayState {
            stream_id,
            state: StreamState::Starting,
            reason: None,
            generation: 0,
            width: 0,
            height: 0,
        });
        Self(Arc::new(Inner {
            mailbox: Mutex::default(),
            ready: Notify::new(),
            stop: CancellationToken::new(),
            state,
        }))
    }
    pub fn attach(&self) {
        let mut b = self.0.mailbox.lock();
        b.attached = true;
        b.credit.lost()
    }
    pub fn state(&self) -> watch::Receiver<DisplayState> {
        self.0.state.subscribe()
    }
    pub fn status(
        &self,
        state: StreamState,
        reason: Option<StreamReason>,
        generation: u32,
        size: Size,
    ) {
        self.0.state.send_if_modified(|old| {
            let next = DisplayState {
                stream_id: old.stream_id.clone(),
                state,
                reason,
                generation,
                width: size.width,
                height: size.height,
            };
            if *old == next {
                return false;
            }
            *old = next;
            true
        });
    }
    pub fn stop(&self) {
        self.0.stop.cancel();
        self.0.mailbox.lock().latest = None;
    }
    pub async fn stopped(&self) {
        self.0.stop.cancelled().await
    }
    pub fn is_stopped(&self) -> bool {
        self.0.stop.is_cancelled()
    }
    pub fn feedback(&self, msg: Feedback) {
        let mut b = self.0.mailbox.lock();
        match msg {
            Feedback::Ack(e, n) => {
                b.credit.acknowledge(e, n);
            }
            Feedback::Key(e) if e == b.credit.epoch => b.credit.lost(),
            Feedback::Rate(r) => b.rate = r,
            _ => {}
        }
    }
    pub fn refresh(&self) {
        let mut b = self.0.mailbox.lock();
        b.latest = None;
        b.credit.lost()
    }
    pub(crate) fn stalled(&self) -> bool {
        self.0
            .mailbox
            .lock()
            .credit
            .outstanding
            .front()
            .is_some_and(|v| v.3.elapsed() >= Duration::from_secs(10))
    }
    pub fn rate(&self) -> Rate {
        self.0.mailbox.lock().rate
    }
    /// Check credit before encoding. Keep the newest raw picture while blocked.
    pub fn admit(&self, interval: Duration) -> Option<bool> {
        let b = self.0.mailbox.lock();
        (b.attached
            && !self.is_stopped()
            && b.latest.is_none()
            && b.credit.ready(Instant::now(), interval))
        .then(|| b.credit.needs_key())
    }
    pub fn publish(&self, frame: Frame) {
        let mut b = self.0.mailbox.lock();
        if self.is_stopped() {
            return;
        }
        if b.latest.take().is_some() {
            b.credit.lost()
        }
        if frame.payload.len() + FRAME_HEADER > MAX_BYTES || (!frame.key && b.credit.needs_key()) {
            b.credit.lost();
            return;
        }
        b.latest = Some(frame);
        self.0.ready.notify_one();
    }
    pub async fn next(&self) -> io::Result<Option<Vec<u8>>> {
        loop {
            tokio::select! {
                biased;
                _ = self.stopped() => return Ok(None),
                _ = self.0.ready.notified() => {}
            }
            let item = {
                let mut b = self.0.mailbox.lock();
                b.latest
                    .take()
                    .and_then(|f| b.credit.reserve(Instant::now(), &f).map(|(n, k)| (f, n, k)))
            };
            if let Some((frame, n, k)) = item {
                return frame.encode(1, n, k).map(Some);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample() -> Frame {
        Frame {
            codec: Codec::H264,
            epoch: 3,
            pts_micros: 0x100020003,
            key: true,
            size: Size {
                width: 1920,
                height: 1080,
            },
            payload: vec![0, 0, 0, 1, 0x65, 0x88],
        }
    }
    #[test]
    fn binary_vectors() {
        let v: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../../../../packages/media/fixtures/wire-vectors.json"
        ))
        .unwrap();
        let bytes = |key: &str| hex::decode(v[key].as_str().unwrap()).unwrap();
        let stream = 0x01020304;
        assert_eq!(sample().encode(stream, 10, 10).unwrap(), bytes("frameHex"));
        let jpeg = Frame {
            codec: Codec::Jpeg,
            epoch: 131073,
            size: Size {
                width: 1082,
                height: 2342,
            },
            payload: vec![255, 216, 255, 217],
            ..sample()
        };
        assert_eq!(jpeg.encode(stream, 7, 7).unwrap(), bytes("jpegFrameHex"));
        assert_eq!(
            poster(
                stream,
                3,
                Size {
                    width: 640,
                    height: 360
                },
                1,
                &jpeg.payload
            )
            .unwrap(),
            bytes("posterHex")
        );
        for (name, msg) in [
            ("ackHex", Feedback::Ack(3, 10)),
            ("keyReqHex", Feedback::Key(3)),
            (
                "rateHex",
                Feedback::Rate(Rate {
                    long_side: 1920,
                    bitrate: 4000000,
                    fps: 30,
                }),
            ),
        ] {
            let mut b = bytes(name);
            assert_eq!(Feedback::decode(&b, stream).unwrap(), msg);
            b[0] = 2;
            assert!(Feedback::decode(&b, stream).is_err());
        }
        for name in [
            "configHex",
            "jpegConfigHex",
            "openHex",
            "subscribeHex",
            "displaySubscribeHex",
            "stateHex",
            "protectedStateHex",
            "closeHex",
        ] {
            let b = bytes(name);
            let body = serde_json::from_slice(&b[12..]).unwrap();
            assert_eq!(control(b[1], word(&b, 4), &body).unwrap(), b)
        }
    }
    #[test]
    fn bounded_credit() {
        let mut c = VideoCredit::default();
        let t = Instant::now();
        let mut f = sample();
        for i in 1..=3 {
            assert_eq!(c.reserve(t, &f), Some((i, 1)));
            f.key = false;
        }
        assert!(c.reserve(t, &f).is_none());
        assert!(c.needs_key());
        assert!(!c.acknowledge(3, 2));
        assert!(c.acknowledge(3, 1));
        assert!(!c.ready(t + MAX_AGE, Duration::ZERO));
        assert!(c.reserve(t, &f).is_none());
        f.key = true;
        assert_eq!(c.reserve(t, &f), Some((4, 4)));
        f.payload.resize(MAX_BYTES, 0);
        assert!(c.reserve(t, &f).is_none());
    }
    #[tokio::test]
    async fn replacement_requires_key() {
        let s = MediaSink::new("stream".into());
        s.attach();
        s.publish(sample());
        s.publish(Frame {
            key: false,
            ..sample()
        });
        assert_eq!(s.admit(Duration::ZERO), Some(true));
        s.publish(sample());
        let f = s.next().await.unwrap().unwrap();
        assert_eq!(word(&f, 12), 1);
        s.stop();
        assert!(s.next().await.unwrap().is_none())
    }
}

/// BT.601 studio range, with one interleaved UV pair per 2x2 luma block.
pub fn nv12(bgra: &[u8], size: Size) -> io::Result<Vec<u8>> {
    let w = size.width as usize;
    let h = size.height as usize;
    if !valid_size(size) || !w.is_multiple_of(2) || !h.is_multiple_of(2) || bgra.len() != w * h * 4
    {
        return Err(invalid());
    }
    let mut data = vec![0; w * h * 3 / 2];
    let (luma, uv) = data.split_at_mut(w * h);
    for y in (0..h).step_by(2) {
        for x in (0..w).step_by(2) {
            let at = y * w + x;
            let (mut rs, mut gs, mut bs) = (0, 0, 0);
            for i in [at, at + 1, at + w, at + w + 1] {
                let (b, g, r) = (
                    i32::from(bgra[4 * i]),
                    i32::from(bgra[4 * i + 1]),
                    i32::from(bgra[4 * i + 2]),
                );
                rs += r;
                gs += g;
                bs += b;
                luma[i] = (((66 * r + 129 * g + 25 * b + 128) >> 8) + 16) as u8;
            }
            let i = y / 2 * w + x;
            uv[i] = (((-38 * rs - 74 * gs + 112 * bs + 512) >> 10) + 128) as u8;
            uv[i + 1] = (((112 * rs - 94 * gs - 18 * bs + 512) >> 10) + 128) as u8;
        }
    }
    Ok(data)
}
#[test]
fn nv12_studio_range() {
    let size = Size {
        width: 2,
        height: 2,
    };
    assert_eq!(nv12(&[0; 16], size).unwrap(), [16, 16, 16, 16, 128, 128]);
    assert_eq!(
        nv12(&[255; 16], size).unwrap(),
        [235, 235, 235, 235, 128, 128]
    );
    assert!(nv12(&[0; 12], size).is_err());
}
