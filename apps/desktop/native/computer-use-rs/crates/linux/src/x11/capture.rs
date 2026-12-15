use super::*;
use crate::media::{Capture, Image, Picture};
use std::time::{Duration, Instant};

struct Segment {
    id: u32,
    map: memmap2::MmapMut,
}
pub struct Grabber {
    x: X,
    window: Option<Handle>,
    display: Option<String>,
    damage: Option<u32>,
    pixmap: Option<u32>,
    shm: bool,
    segment: Option<Segment>,
    dirty: bool,
    mapped: bool,
    rect: Rect,
    revision: u64,
    check: Instant,
}

impl Grabber {
    pub fn open(desktop: &Desktop, target: &CaptureTarget) -> DriverResult<Self> {
        let x = X::connect()?;
        let ext = Extensions::probe(&x);
        let (window, display, rect, revision) = match target {
            CaptureTarget::Window(w) => {
                if !ext.composite || !ext.local {
                    return Err(DriverError::unsupported());
                }
                let h = desktop.handle(w)?;
                h.verify(&x)?;
                x.c.change_window_attributes(
                    h.xid,
                    &x::ChangeWindowAttributesAux::new().event_mask(x::EventMask::STRUCTURE_NOTIFY),
                )
                .map_err(DriverError::failed)?
                .check()
                .map_err(DriverError::failed)?;
                composite::redirect_window(&x.c, h.xid, composite::Redirect::AUTOMATIC)
                    .map_err(DriverError::failed)?
                    .check()
                    .map_err(DriverError::failed)?;
                let r = x.frame(h.xid)?;
                if r != w.info.frame {
                    return Err(DriverError::stale());
                }
                (Some(h), None, r, w.revision)
            }
            CaptureTarget::Display { display_id, .. } => {
                (None, Some(display_id.clone()), x.monitor(display_id)?, 1)
            }
        };
        let drawable = window.as_ref().map_or(x.root, |h| h.xid);
        let damage = ext
            .damage
            .then(|| {
                let id = x.c.generate_id().ok()?;
                damage::create(&x.c, id, drawable, damage::ReportLevel::NON_EMPTY)
                    .ok()?
                    .check()
                    .ok()?;
                Some(id)
            })
            .flatten();
        let mapped =
            x.c.get_window_attributes(drawable)
                .map_err(DriverError::failed)?
                .reply()
                .map_err(DriverError::failed)?
                .map_state
                == x::MapState::VIEWABLE;
        Ok(Self {
            x,
            window,
            display,
            rect,
            revision,
            damage,
            pixmap: None,
            shm: ext.shm,
            segment: None,
            dirty: true,
            mapped,
            check: Instant::now(),
        })
    }
    fn invalidate(&mut self) {
        self.dirty = true;
        self.revision += 1;
        if let Some(id) = self.pixmap.take() {
            let _ = self.x.c.free_pixmap(id);
        }
    }
    fn events(&mut self) -> DriverResult<()> {
        while let Some(e) = self.x.c.poll_for_event().map_err(DriverError::failed)? {
            match e {
                Event::DamageNotify(_) => self.dirty = true,
                Event::DestroyNotify(_) => return Err(DriverError::stale()),
                Event::UnmapNotify(_) => {
                    self.mapped = false;
                    self.invalidate();
                }
                Event::MapNotify(_) => {
                    self.mapped = true;
                    self.invalidate();
                }
                Event::ConfigureNotify(_) => self.invalidate(),
                _ => {}
            }
        }
        if self.check.elapsed() >= Duration::from_millis(250) {
            self.check = Instant::now();
            let r = if let Some(h) = &self.window {
                h.verify(&self.x)?;
                self.x.frame(h.xid)?
            } else {
                self.x
                    .monitor(self.display.as_deref().unwrap_or_default())?
            };
            if r != self.rect {
                self.invalidate();
                self.rect = r;
            }
        }
        Ok(())
    }
    fn segment(&mut self, len: usize) -> Option<u32> {
        if !self.shm {
            return None;
        }
        if let Some(seg) = &self.segment
            && seg.map.len() >= len
        {
            return Some(seg.id);
        }
        if let Some(seg) = self.segment.take() {
            let _ = shm::detach(&self.x.c, seg.id);
        }
        self.shm = false;
        let id = self.x.c.generate_id().ok()?;
        let reply = shm::create_segment(&self.x.c, id, len as u32, false)
            .ok()?
            .reply()
            .ok()?;
        let file = std::fs::File::from(reply.shm_fd);
        // SAFETY: exclusive per-connection segment. Read only after GetImage
        // replies, and copy out before issuing another write to this segment.
        let map = unsafe { memmap2::MmapOptions::new().len(len).map_mut(&file) }.ok()?;
        self.segment = Some(Segment { id, map });
        self.shm = true;
        Some(id)
    }
    fn read(&mut self, drawable: u32, x: i16, y: i16) -> DriverResult<Image> {
        let (w, h) = (self.rect.width as u16, self.rect.height as u16);
        let size = Size {
            width: w.into(),
            height: h.into(),
        };
        let stride = w as usize * 4;
        let len = stride * h as usize;
        if len == 0 || len > 256 * 1024 * 1024 || w.max(h) > 16384 {
            return Err(DriverError::unsupported());
        }
        let fmt = x::ImageFormat::Z_PIXMAP;
        if let Some(id) = self.segment(len) {
            if let Some(r) =
                shm::get_image(&self.x.c, drawable, x, y, w, h, u32::MAX, fmt.into(), id, 0)
                    .ok()
                    .and_then(|c| c.reply().ok())
                && r.size as usize == len
                && matches!(r.depth, 24 | 32)
                && let Some(seg) = &self.segment
            {
                return Image::copy(size, &seg.map[..len], stride, false);
            }
            self.shm = false;
        }
        let r = self
            .x
            .c
            .get_image(fmt, drawable, x, y, w, h, u32::MAX)
            .map_err(DriverError::failed)?
            .reply()
            .map_err(DriverError::failed)?;
        if !matches!(r.depth, 24 | 32) || r.data.len() != len {
            return Err(DriverError::unsupported());
        }
        Image::copy(size, &r.data, stride, false)
    }
}
impl Capture for Grabber {
    fn minimized(&self) -> bool {
        !self.mapped
    }
    fn next(&mut self, force: bool) -> DriverResult<Option<Picture>> {
        self.events()?;
        if !self.mapped || (!self.dirty && self.damage.is_some() && !force) {
            return Ok(None);
        }
        if let Some(damage) = self.damage {
            damage::subtract(&self.x.c, damage, 0u32, 0u32)
                .map_err(DriverError::failed)?
                .ignore_error();
        }
        // A window grant can only ever read its named pixmap. The root
        // drawable is used exclusively for an explicit monitor selection.
        let (drawable, x, y) = if let Some(h) = &self.window {
            if self.pixmap.is_none() {
                h.verify(&self.x)?;
                self.rect = self.x.frame(h.xid)?;
                let id = self.x.c.generate_id().map_err(DriverError::failed)?;
                composite::name_window_pixmap(&self.x.c, h.xid, id)
                    .map_err(DriverError::failed)?
                    .check()
                    .map_err(DriverError::failed)?;
                self.pixmap = Some(id);
            }
            (self.pixmap.ok_or_else(DriverError::stale)?, 0, 0)
        } else {
            (self.x.root, self.rect.x as i16, self.rect.y as i16)
        };
        let revision = self.revision;
        self.dirty = false;
        let image = self.read(drawable, x, y);
        self.events()?;
        if revision != self.revision {
            return Ok(None);
        }
        Ok(Some(Picture {
            image: image?,
            rect: self.rect,
            revision,
        }))
    }
}
// Disconnecting the private X connection releases the automatic redirect,
// named pixmap, damage object and any remaining server-side SHM segment.
