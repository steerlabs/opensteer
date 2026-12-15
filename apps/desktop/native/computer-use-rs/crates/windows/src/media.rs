use crate::{
    Com,
    capture::{Capture, Pixels, Surface},
    discovery::{Catalog, Stamp, bounds, monitors, revision},
    encoder::{Encoder, Profile},
    session,
};
use driver_core::{media::MediaSink, *};
use parking_lot::Mutex;
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};
use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

#[derive(Clone, Copy)]
struct Picture {
    epoch: u32,
    bounds: Rect,
    revision: u64,
}
struct Config {
    side: u16,
    fps: u16,
    bitrate: u32,
    active: bool,
    warm_until: Option<Instant>,
    picture: Option<Picture>,
}
#[derive(Clone)]
struct Stream {
    sink: MediaSink,
    config: Arc<Mutex<Config>>,
    surface: Surface,
}
#[derive(Default)]
pub struct Streams(Mutex<HashMap<String, Stream>>);
impl Streams {
    pub fn start(
        &self,
        catalog: &Catalog,
        target: CaptureTarget,
        p: DisplayStart,
        sink: MediaSink,
    ) -> DriverResult<()> {
        let surface = match target {
            CaptureTarget::Window(w) => Surface::Window(catalog.lookup(&w)?),
            CaptureTarget::Display { display_id, .. } => Surface::Monitor(
                monitors()
                    .into_iter()
                    .find(|m| m.0 == display_id)
                    .ok_or_else(DriverError::stale)?
                    .2,
            ),
        };
        let config = Config {
            side: p.max_long_side,
            fps: p.max_fps,
            bitrate: p.max_bitrate.flatten().unwrap_or(3000000),
            active: !p.sources.is_empty(),
            warm_until: None,
            picture: None,
        };
        let stream = Stream {
            sink,
            config: Arc::new(Mutex::new(config)),
            surface,
        };
        let worker = stream.clone();
        std::thread::Builder::new()
            .name("windows-capture".into())
            .spawn(move || {
                if let Err(e) = worker.run() {
                    let reason = if e.code == ErrorCode::StaleObservation {
                        StreamReason::WindowClosed
                    } else {
                        StreamReason::CaptureFailed
                    };
                    worker.sink.status(
                        StreamState::Failed,
                        Some(reason),
                        0,
                        Size {
                            width: 0,
                            height: 0,
                        },
                    );
                    worker.sink.stop();
                }
            })
            .map_err(DriverError::failed)?;
        self.0.lock().insert(p.stream_id, stream);
        Ok(())
    }
    fn get(&self, id: &str) -> DriverResult<Stream> {
        self.0
            .lock()
            .get(id)
            .filter(|s| !s.sink.is_stopped())
            .cloned()
            .ok_or_else(DriverError::stale)
    }
    pub fn demand(&self, p: &DisplayDemand) -> DriverResult<()> {
        let stream = self.get(&p.stream_id)?;
        let mut c = stream.config.lock();
        if let Some(side) = p.max_long_side {
            c.side = side
        }
        if let Some(rate) = p.max_bitrate {
            c.bitrate = rate.unwrap_or(3000000)
        }
        c.active = !p.sources.is_empty();
        c.warm_until = p
            .warm
            .as_ref()
            .map(|w| Instant::now() + Duration::from_millis(w.duration_ms.into()));
        stream.sink.refresh();
        Ok(())
    }
    pub fn refresh(&self, id: &str) -> DriverResult<()> {
        self.get(id)?.sink.refresh();
        Ok(())
    }
    pub fn stop(&self, id: &str) {
        if let Some(s) = self.0.lock().remove(id) {
            s.sink.stop()
        }
    }
    pub fn input(&self, id: &str, epoch: u64) -> DriverResult<(Stamp, Rect, Rect)> {
        let stream = self.get(id)?;
        let pic = stream
            .config
            .lock()
            .picture
            .ok_or_else(DriverError::stale)?;
        if u64::from(pic.epoch) != epoch
            || stream.surface.bounds()? != pic.bounds
            || stream.surface.minimized()
        {
            return Err(DriverError::stale());
        }
        match stream.surface {
            Surface::Window(stamp) => {
                if revision(stamp.hwnd(), pic.bounds) != pic.revision {
                    return Err(DriverError::stale());
                }
                Ok((stamp, pic.bounds, pic.bounds))
            }
            Surface::Monitor(_) => {
                let (stamp, _) = Stamp::read(unsafe { GetForegroundWindow() })?;
                let frame = bounds(stamp.hwnd())?;
                if !pic.bounds.contains(Point {
                    x: frame.x + frame.width / 2.,
                    y: frame.y + frame.height / 2.,
                }) {
                    return Err(DriverError::stale());
                }
                Ok((stamp, frame, pic.bounds))
            }
        }
    }
}
impl Stream {
    fn run(&self) -> DriverResult<()> {
        let _com = Com::enter()?;
        let mut capture = None;
        let mut encoder = Encoder::default();
        let mut latest: Option<Pixels> = None;
        let mut epoch = 0u32;
        let mut previous = None;
        let mut last_frame = None;
        let start = Instant::now();
        let mut changed = false;
        while !self.sink.is_stopped() {
            let rate = self.sink.rate();
            let (side, fps, bitrate, active, warm) = {
                let c = self.config.lock();
                let limit = |a: u16, b: u16| if b == 0 { a } else { a.min(b) };
                (
                    limit(c.side, rate.long_side).max(320),
                    limit(c.fps, rate.fps).max(1),
                    if rate.bitrate == 0 {
                        c.bitrate
                    } else {
                        c.bitrate.min(rate.bitrate.max(150000))
                    },
                    c.active,
                    c.warm_until.is_some_and(|t| t > Instant::now()),
                )
            };
            if !session::interactive() {
                self.sink.stop();
                break;
            }
            let rect = self.surface.bounds()?;
            let minimized = self.surface.minimized();
            let revision = match self.surface {
                Surface::Window(s) => revision(s.hwnd(), rect),
                Surface::Monitor(_) => 0,
            };
            if minimized || !active {
                if minimized || !warm {
                    capture = None
                }
                latest = None;
                previous = None;
                self.config.lock().picture = None;
                self.sink.status(
                    if warm && !minimized {
                        StreamState::Warming
                    } else {
                        StreamState::Protected
                    },
                    Some(if minimized {
                        StreamReason::Minimized
                    } else {
                        StreamReason::Paused
                    }),
                    epoch,
                    Size {
                        width: 0,
                        height: 0,
                    },
                );
                std::thread::sleep(Duration::from_millis(80));
                continue;
            }
            if capture.is_none() {
                capture = Some(Capture::open(self.surface).map_err(DriverError::failed)?);
                last_frame = Some(Instant::now());
                self.sink.refresh()
            }
            let interval = Duration::from_secs_f64(1. / f64::from(fps));
            if let Some(key) = self.sink.admit(interval) {
                // A stale texture must never acquire the new desktop coordinates.
                if previous.is_some_and(|(old, old_rev, _)| old != rect || old_rev != revision) {
                    latest = None;
                    previous = None;
                    last_frame = Some(Instant::now());
                    self.config.lock().picture = None;
                    self.sink.refresh();
                }
                if let Some(frame) = capture
                    .as_mut()
                    .unwrap()
                    .read()
                    .map_err(DriverError::failed)?
                {
                    latest = Some(frame);
                    changed = true;
                    last_frame = Some(Instant::now())
                }
                if let Some(raw) = latest.as_ref() {
                    let mut size = raw.size.fit(side.into(), u32::MAX);
                    size.width = (size.width & !1).max(2);
                    size.height = (size.height & !1).max(2);
                    let profile = Profile { size, fps, bitrate };
                    let update = previous != Some((rect, revision, profile));
                    if changed || key || update {
                        if update {
                            epoch = epoch.checked_add(1).ok_or_else(DriverError::stale)?;
                            previous = Some((rect, revision, profile));
                        }
                        let scaled;
                        let pixels = if size == raw.size {
                            raw
                        } else {
                            scaled = raw.scaled(size);
                            &scaled
                        };
                        let Some(frame) = encoder.encode(
                            pixels,
                            profile,
                            start.elapsed().as_micros() as u64,
                            epoch,
                            key || update,
                        )?
                        else {
                            changed = true;
                            std::thread::sleep(interval);
                            continue;
                        };
                        if self.sink.is_stopped() || !session::interactive() {
                            break;
                        }
                        if self.surface.bounds()? != rect || self.surface.minimized() {
                            self.sink.refresh();
                            latest = None;
                            continue;
                        }
                        self.config.lock().picture = Some(Picture {
                            epoch,
                            bounds: rect,
                            revision,
                        });
                        self.sink.status(StreamState::Live, None, epoch, size);
                        self.sink.publish(frame);
                        changed = false;
                    }
                } else if last_frame.is_some_and(|t| t.elapsed() > Duration::from_secs(5)) {
                    return Err(DriverError::failed("Capture timed out."));
                }
            }
            std::thread::sleep(Duration::from_millis(4));
        }
        self.sink.stop();
        Ok(())
    }
}
