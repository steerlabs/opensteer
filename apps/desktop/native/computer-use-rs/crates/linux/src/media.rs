use base64::{Engine, engine::general_purpose::STANDARD};
use driver_core::*;
use std::sync::Arc;

#[derive(Clone)]
pub struct Image {
    pub size: Size,
    pub pixels: Arc<Vec<u8>>, // tightly packed BGRA or BGRx
}

impl Image {
    pub fn copy(size: Size, bytes: &[u8], stride: usize, rgb: bool) -> DriverResult<Self> {
        let row = size.width as usize * 4;
        let h = size.height as usize;
        if row == 0
            || h == 0
            || stride < row
            || size.width.max(size.height) > 16384
            || row * h > 256 * 1024 * 1024
            || stride
                .checked_mul(h - 1)
                .and_then(|v| v.checked_add(row))
                .is_none_or(|n| n > bytes.len())
        {
            return Err(DriverError::failed("Invalid capture buffer."));
        }
        let mut pixels = Vec::with_capacity(row * h);
        for line in bytes.chunks(stride).take(h) {
            pixels.extend_from_slice(&line[..row]);
        }
        if rgb {
            for p in pixels.chunks_exact_mut(4) {
                p.swap(0, 2);
            }
        }
        Ok(Self {
            size,
            pixels: pixels.into(),
        })
    }
    fn resize(&self, size: Size) -> Self {
        if self.size == size {
            return self.clone();
        }
        let mut out = Vec::with_capacity((size.width * size.height * 4) as usize);
        for y in 0..size.height {
            let row = y * self.size.height / size.height * self.size.width;
            for x in 0..size.width {
                let offset = 4 * (row + x * self.size.width / size.width) as usize;
                out.extend_from_slice(&self.pixels[offset..offset + 4]);
            }
        }
        Self {
            size,
            pixels: out.into(),
        }
    }
    fn jpeg(&self, limit: usize) -> DriverResult<Vec<u8>> {
        for quality in [83, 68, 52, 36, 20, 10] {
            let mut data = Vec::new();
            jpeg_encoder::Encoder::new(&mut data, quality)
                .encode(
                    &self.pixels,
                    self.size.width as u16,
                    self.size.height as u16,
                    jpeg_encoder::ColorType::Bgra,
                )
                .map_err(DriverError::failed)?;
            if data.len() <= limit {
                return Ok(data);
            }
        }
        Err(DriverError::failed(
            "The compressed image exceeds the media budget.",
        ))
    }
    pub fn screenshot(&self) -> DriverResult<Screenshot> {
        let size = self.size.fit(1440, 1_150_000);
        let data = self.resize(size).jpeg(450_000)?;
        Ok(Screenshot {
            base64: STANDARD.encode(data),
            width: size.width,
            height: size.height,
            mime: Mime::Jpeg,
        })
    }
}

#[cfg(target_os = "linux")]
pub use stream::*;
#[cfg(target_os = "linux")]
mod stream {
    use super::*;
    use crate::model::Surface;
    use driver_core::media::{Codec, Frame, MediaSink, Rate};
    use parking_lot::Mutex;
    use std::{
        thread,
        time::{Duration, Instant},
    };
    use tokio::sync::watch;

    #[derive(Clone)]
    pub struct Picture {
        pub image: Image,
        pub rect: Rect,
        pub revision: u64,
    }
    pub trait Capture: Send + 'static {
        fn next(&mut self, force: bool) -> DriverResult<Option<Picture>>;
        fn minimized(&self) -> bool {
            false
        }
    }
    #[derive(Clone, Copy, PartialEq)]
    struct Demand {
        active: bool,
        warm: Option<Instant>,
        bitrate: u32,
        side: u16,
        fps: u16,
    }
    impl Demand {
        fn rate(self, feedback: Rate) -> Rate {
            let limit = |max: u16, wanted: u16| if wanted == 0 { max } else { wanted.min(max) };
            Rate {
                long_side: limit(self.side, feedback.long_side).max(2),
                fps: limit(self.fps, feedback.fps).max(1),
                bitrate: if feedback.bitrate == 0 {
                    self.bitrate
                } else {
                    feedback.bitrate.min(self.bitrate).max(150000)
                },
            }
        }
    }
    pub struct LiveStream {
        pub sink: MediaSink,
        pub target: CaptureTarget,
        demand: Mutex<Demand>,
        live: Mutex<Option<(u32, Rect, u64)>>,
    }
    impl LiveStream {
        pub fn start(
            target: CaptureTarget,
            params: DisplayStart,
            sink: MediaSink,
            source: Box<dyn Capture>,
            status: watch::Receiver<DesktopSessionStatus>,
        ) -> DriverResult<Arc<Self>> {
            let stream = Arc::new(Self {
                target,
                sink,
                demand: Mutex::new(Demand {
                    active: !params.sources.is_empty(),
                    warm: None,
                    bitrate: params.max_bitrate.flatten().unwrap_or(4_000_000),
                    side: params.max_long_side,
                    fps: params.max_fps,
                }),
                live: Mutex::new(None),
            });
            let worker = stream.clone();
            thread::Builder::new()
                .name("linux-media".into())
                .spawn(move || {
                    if let Err(reason) = worker.run(source, status) {
                        let s = worker.sink.state().borrow().clone();
                        worker.sink.status(
                            StreamState::Failed,
                            Some(reason),
                            s.generation,
                            Size {
                                width: s.width,
                                height: s.height,
                            },
                        );
                    }
                    worker.sink.stop();
                })
                .map_err(DriverError::failed)?;
            Ok(stream)
        }
        pub fn demand(&self, p: &DisplayDemand) {
            let mut d = self.demand.lock();
            d.active = !p.sources.is_empty();
            d.warm = p
                .warm
                .as_ref()
                .map(|w| Instant::now() + Duration::from_millis(w.duration_ms.into()));
            if let Some(side) = p.max_long_side {
                d.side = side;
            }
            if let Some(bitrate) = p.max_bitrate {
                d.bitrate = bitrate.unwrap_or(4_000_000);
            }
            self.sink.refresh();
        }
        pub fn live(&self, generation: u64) -> DriverResult<(Rect, u64)> {
            let (n, r, revision) = self.live.lock().ok_or_else(DriverError::stale)?;
            if self.sink.is_stopped() || !self.demand.lock().active || generation != u64::from(n) {
                return Err(DriverError::stale());
            }
            Ok((r, revision))
        }
        fn run(
            &self,
            mut capture: Box<dyn Capture>,
            status: watch::Receiver<DesktopSessionStatus>,
        ) -> Result<(), StreamReason> {
            let start = Instant::now();
            let session = status.borrow().clone();
            let allowed = || {
                session.session == DesktopSessionState::Interactive
                    && *status.borrow() == session
                    && !self.sink.is_stopped()
            };
            let mut surface = Surface::default();
            let mut encoder = Encoder::default();
            let mut last_rate = Rate::default();
            let mut last_size = Size {
                width: 0,
                height: 0,
            };
            let mut waiting = Instant::now();
            while allowed() {
                let d = *self.demand.lock();
                if !d.active {
                    self.sink.status(
                        StreamState::Warming,
                        Some(StreamReason::Paused),
                        surface.generation,
                        last_size,
                    );
                    if d.warm.is_none_or(|t| Instant::now() >= t) {
                        encoder = Encoder::default();
                        last_rate = Rate::default();
                    }
                    waiting = Instant::now();
                    thread::sleep(Duration::from_millis(40));
                    continue;
                }
                let rate = d.rate(self.sink.rate());
                let interval = Duration::from_secs_f64(1. / f64::from(rate.fps));
                let Some(key) = self.sink.admit(interval) else {
                    waiting = Instant::now();
                    thread::sleep(Duration::from_millis(8));
                    continue;
                };
                let force = key || rate != last_rate;
                let Some(pic) = capture.next(force).map_err(|e| match e.code {
                    ErrorCode::StaleObservation => StreamReason::WindowClosed,
                    ErrorCode::PermissionRequired => StreamReason::PermissionRequired,
                    _ => StreamReason::CaptureFailed,
                })?
                else {
                    if capture.minimized() {
                        *self.live.lock() = None;
                        self.sink.status(
                            StreamState::Warming,
                            Some(StreamReason::Minimized),
                            surface.generation,
                            last_size,
                        );
                        waiting = Instant::now();
                    }
                    if force && waiting.elapsed() > Duration::from_secs(8) {
                        return Err(StreamReason::CaptureTimeout);
                    }
                    if !force {
                        waiting = Instant::now();
                    }
                    thread::sleep(Duration::from_millis(12));
                    continue;
                };
                waiting = Instant::now();
                let mut size = pic.image.size.fit(rate.long_side.into(), 1920 * 1920);
                size.width = (size.width & !1).max(1);
                size.height = (size.height & !1).max(1);
                let changed = surface.update(pic.rect, size, pic.revision);
                let image = pic.image.resize(size);
                if rate != last_rate || changed {
                    encoder = Encoder::new(rate, size);
                    last_rate = rate;
                    last_size = size;
                }
                let Some((codec, key, payload)) = encoder
                    .encode(&image, force || changed)
                    .map_err(|_| StreamReason::EncoderFailed)?
                else {
                    // A skipped delta is not a broken reference chain. Ask
                    // for the newest picture again even on a static desktop.
                    self.sink.refresh();
                    thread::sleep(interval);
                    continue;
                };
                if !allowed() || *self.demand.lock() != d {
                    continue;
                }
                *self.live.lock() = Some((surface.generation, pic.rect, pic.revision));
                self.sink
                    .status(StreamState::Live, None, surface.generation, size);
                self.sink.publish(Frame {
                    codec,
                    key,
                    size,
                    epoch: surface.generation,
                    pts_micros: start.elapsed().as_micros() as u64,
                    payload,
                });
            }
            Ok(())
        }
    }
    #[derive(Default)]
    struct Encoder {
        #[cfg(feature = "native-media")]
        h264: Option<(openh264::encoder::Encoder, driver_core::h264::ParameterSets)>,
    }
    impl Encoder {
        fn new(_rate: Rate, _size: Size) -> Self {
            #[cfg(feature = "native-media")]
            if _size.width >= 16 && _size.height >= 16 {
                use openh264::{OpenH264API, encoder::*};
                let config = EncoderConfig::new()
                    .bitrate(BitRate::from_bps(_rate.bitrate))
                    .max_frame_rate(FrameRate::from_hz(_rate.fps.into()))
                    .rate_control_mode(RateControlMode::Bitrate)
                    .skip_frames(true)
                    .intra_frame_period(IntraFramePeriod::from_num_frames(
                        u32::from(_rate.fps) * 3,
                    ));
                if let Ok(e) = Encoder::with_api_config(OpenH264API::from_source(), config) {
                    return Self {
                        h264: Some((e, Default::default())),
                    };
                }
            }
            Self::default()
        }
        fn encode(
            &mut self,
            image: &Image,
            _key: bool,
        ) -> DriverResult<Option<(Codec, bool, Vec<u8>)>> {
            #[cfg(feature = "native-media")]
            if let Some((enc, sets)) = &mut self.h264 {
                use openh264::formats::{BgraSliceU8, YUVBuffer};
                let bgra = BgraSliceU8::new(
                    &image.pixels,
                    (image.size.width as usize, image.size.height as usize),
                );
                let yuv = YUVBuffer::from_rgb8_source(bgra);
                if _key {
                    enc.force_intra_frame();
                }
                if let Ok(bits) = enc.encode(&yuv) {
                    if matches!(bits.frame_type(), openh264::encoder::FrameType::Skip) {
                        return Ok(None);
                    }
                    if let Some((idr, bytes)) = sets.access_unit(&bits.to_vec())
                        && (idr || !_key)
                        && bytes.len() < 1_048_536
                    {
                        return Ok(Some((Codec::H264, idr, bytes)));
                    }
                }
                self.h264 = None;
            }
            // MediaSink exposes Frame records only. A JPEG key picture is
            // independently decodable, including when used as the first poster.
            Ok(Some((Codec::Jpeg, true, image.jpeg(512 * 1024)?)))
        }
    }
    #[tokio::test]
    async fn credit_and_lock_bound_the_capture_worker() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::time::{sleep, timeout};
        struct TestSource(Arc<AtomicUsize>);
        impl Capture for TestSource {
            fn next(&mut self, _: bool) -> DriverResult<Option<Picture>> {
                self.0.fetch_add(1, Ordering::SeqCst);
                Ok(Some(Picture {
                    image: Image::copy(
                        Size {
                            width: 8,
                            height: 8,
                        },
                        &[0; 256],
                        32,
                        false,
                    )?,
                    rect: Rect {
                        x: 0.,
                        y: 0.,
                        width: 8.,
                        height: 8.,
                    },
                    revision: 1,
                }))
            }
        }
        let count = Arc::new(AtomicUsize::new(0));
        let (tx, status) = watch::channel(DesktopSessionStatus {
            graphical_session_id: "test".into(),
            session: DesktopSessionState::Interactive,
            input_epoch: 0,
        });
        let sink = MediaSink::new("test".into());
        let stream = LiveStream::start(
            CaptureTarget::Display {
                display_id: "test".into(),
                window_id: "test".into(),
            },
            DisplayStart {
                stream_id: "test".into(),
                target: NativeTarget {
                    kind: TargetKind::NativeDisplay,
                    platform: Some(Platform::Linux),
                    binding_id: Uuid::new_v4(),
                    editing_version: None,
                },
                sources: vec![Source::OwnerView {
                    view_id: "view".into(),
                    generation: 1,
                }],
                max_long_side: 320,
                max_fps: 60,
                max_bitrate: None,
            },
            sink.clone(),
            Box::new(TestSource(count.clone())),
            status,
        )
        .unwrap();
        sleep(Duration::from_millis(30)).await;
        assert_eq!(count.load(Ordering::SeqCst), 0);
        sink.attach();
        for _ in 0..3 {
            let record = timeout(Duration::from_secs(2), sink.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            assert_eq!(&record[..4], &[1, 1, 1, Codec::Jpeg as u8]);
        }
        sleep(Duration::from_millis(60)).await;
        assert_eq!(count.load(Ordering::SeqCst), 3);
        assert!(stream.live(1).is_ok() && stream.live(2).is_err());
        tx.send_modify(|s| {
            s.session = DesktopSessionState::Locked;
            s.input_epoch += 1;
        });
        timeout(Duration::from_secs(2), sink.stopped())
            .await
            .unwrap();
        assert!(stream.live(1).is_err());
    }

    #[cfg(all(test, feature = "native-media"))]
    #[test]
    fn software_idr_and_refresh() {
        let size = Size {
            width: 128,
            height: 96,
        };
        let img = Image::copy(size, &vec![75; 128 * 96 * 4], 128 * 4, false).unwrap();
        let mut encoder = Encoder::new(
            Rate {
                long_side: 320,
                bitrate: 500000,
                fps: 25,
            },
            size,
        );
        for force in [true, false, true] {
            let (codec, key, bytes) = encoder.encode(&img, force).unwrap().unwrap();
            assert_eq!(codec, Codec::H264);
            if force {
                assert!(key && bytes.starts_with(&[0, 0, 0, 1, 0x67]));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_jpeg_and_padded_rgb_rows() {
        let size = Size {
            width: 1,
            height: 2,
        };
        let img = Image::copy(size, &[1, 2, 3, 0, 7, 7, 4, 5, 6, 0], 6, true).unwrap();
        assert_eq!(&*img.pixels, &[3, 2, 1, 0, 6, 5, 4, 0]);
        assert!(Image::copy(size, &[0; 9], 6, true).is_err());
        let size = Size {
            width: 1600,
            height: 1000,
        };
        let img = Image::copy(size, &vec![60; 1600 * 1000 * 4], 6400, false).unwrap();
        let s = img.screenshot().unwrap();
        assert!(s.width <= 1440 && s.width * s.height <= 1_150_000 && s.base64.len() <= 600000);
        assert!(STANDARD.decode(s.base64).unwrap().starts_with(&[255, 216]));
    }
}
