use super::*;
use crate::input::{Held, Keymap, Op, unknown};
use std::time::{Duration, Instant};

#[derive(Default)]
pub struct Seat {
    held: Held,
    stream: Option<String>,
}
impl Seat {
    pub fn reset(&mut self, id: Option<&str>) -> DriverResult<()> {
        if id.is_some() && id != self.stream.as_deref() {
            return Ok(());
        }
        let mut releases = self.held.releases().peekable();
        if releases.peek().is_none() {
            return Ok(());
        }
        let x = X::connect()?;
        let mut result = Ok(());
        for op in releases {
            if send(&x, op).is_err() {
                result = Err(unknown());
            }
        }
        self.stream = None;
        result
    }
}
fn send(x: &X, op: Op) -> DriverResult<()> {
    let (kind, detail, px, py) = match op {
        Op::Move(p) => (x::MOTION_NOTIFY_EVENT, 0, p.x as i16, p.y as i16),
        Op::Key(k, down) => (
            if down {
                x::KEY_PRESS_EVENT
            } else {
                x::KEY_RELEASE_EVENT
            },
            k as u8,
            0,
            0,
        ),
        Op::Button(b, down) => (
            if down {
                x::BUTTON_PRESS_EVENT
            } else {
                x::BUTTON_RELEASE_EVENT
            },
            match b {
                Button::Left => 1,
                Button::Middle => 2,
                Button::Right => 3,
            },
            0,
            0,
        ),
        _ => return Err(DriverError::unsupported()),
    };
    fake(x, kind, detail, px, py)
}
fn fake(x: &X, kind: u8, detail: u8, px: i16, py: i16) -> DriverResult<()> {
    xtest::fake_input(&x.c, kind, detail, 0, x.root, px, py, 0)
        .map_err(|_| unknown())?
        .check()
        .map_err(|_| unknown())
}
fn focused(x: &X, id: u32) -> bool {
    if x.active() != Some(id) {
        return false;
    }
    let Some(mut current) =
        x.c.get_input_focus()
            .ok()
            .and_then(|v| v.reply().ok())
            .map(|r| r.focus)
    else {
        return false;
    };
    for _ in 0..32 {
        if current == id {
            return true;
        }
        if current <= 1 || current == x.root {
            return false;
        }
        let Some(parent) =
            x.c.query_tree(current)
                .ok()
                .and_then(|v| v.reply().ok())
                .map(|r| r.parent)
        else {
            return false;
        };
        current = parent;
    }
    false
}
// Follow the topmost child under the pointer through any WM decorations.
fn hit(x: &X, id: u32) -> bool {
    let mut current = x.root;
    for _ in 0..32 {
        if current == id {
            return true;
        }
        let Some(child) =
            x.c.query_pointer(current)
                .ok()
                .and_then(|v| v.reply().ok())
                .map(|r| r.child)
        else {
            return false;
        };
        if child == 0 {
            return false;
        }
        current = child;
    }
    false
}
fn keymap(x: &X) -> DriverResult<Keymap> {
    let setup = x.c.setup();
    let first = setup.min_keycode;
    let reply =
        x.c.get_keyboard_mapping(first, setup.max_keycode - first + 1)
            .map_err(DriverError::failed)?
            .reply()
            .map_err(DriverError::failed)?;
    let mut map = Keymap::default();
    for (i, level) in reply
        .keysyms
        .chunks(reply.keysyms_per_keycode.max(1) as usize)
        .enumerate()
    {
        for (j, sym) in level.iter().take(2).enumerate() {
            map.insert(*sym, u32::from(first) + i as u32, j == 1);
        }
    }
    Ok(map)
}

impl Desktop {
    pub fn deliver(
        &self,
        target: &CaptureTarget,
        rect: Rect,
        ops: Vec<Op>,
        permit: &InputPermit,
        stream: Option<&str>,
        cancel: &CancellationToken,
    ) -> DriverResult<()> {
        let check = || {
            if cancel.is_cancelled() {
                Err(DriverError::stopped())
            } else {
                permit.check()
            }
        };
        check()?;
        if !self.input_available() {
            return Err(DriverError::unsupported());
        }
        let x = X::connect()?;
        let mut seat = self.input.lock();
        check()?;
        let ops = keymap(&x)?.translate(&ops)?;
        let handle = match target {
            CaptureTarget::Display { display_id, .. } => {
                if x.monitor(display_id)? != rect {
                    return Err(DriverError::stale());
                }
                None
            }
            CaptureTarget::Window(w) => {
                let h = self.handle(w)?;
                h.verify(&x)?;
                if x.frame(h.xid)? != rect {
                    return Err(DriverError::stale());
                }
                check()?;
                if !focused(&x, h.xid) {
                    let event = x::ClientMessageEvent::new(
                        32,
                        h.xid,
                        x.atoms._NET_ACTIVE_WINDOW,
                        [2, 0, 0, 0, 0],
                    );
                    check()?;
                    x.c.send_event(
                        false,
                        x.root,
                        x::EventMask::SUBSTRUCTURE_REDIRECT | x::EventMask::SUBSTRUCTURE_NOTIFY,
                        event,
                    )
                    .map_err(DriverError::failed)?
                    .check()
                    .map_err(DriverError::failed)?;
                    let end = Instant::now() + Duration::from_millis(750);
                    while !focused(&x, h.xid) {
                        check()?;
                        if Instant::now() >= end {
                            return Err(DriverError::new(
                                ErrorCode::OwnerInControl,
                                "The window did not take focus.",
                            ));
                        }
                        std::thread::sleep(Duration::from_millis(12));
                    }
                }
                Some(h)
            }
        };
        check()?;
        if seat.stream.as_deref() != stream {
            seat.reset(None)?;
        }
        seat.stream = stream.map(str::to_owned);
        let mut sent = false;
        let result = (|| {
            for op in ops {
                check()?;
                if let Some(h) = &handle {
                    if !focused(&x, h.xid) || x.frame(h.xid)? != rect {
                        return Err(DriverError::stale());
                    }
                    if matches!(op, Op::Button(_, true) | Op::Scroll(..)) && !hit(&x, h.xid) {
                        return Err(DriverError::stale());
                    }
                }
                check()?;
                match op {
                    Op::Scroll(dx, dy) => {
                        for (n, button) in [
                            (dx, if dx < 0 { 6 } else { 7 }),
                            (dy, if dy < 0 { 4 } else { 5 }),
                        ] {
                            for _ in 0..n.unsigned_abs() {
                                check()?;
                                fake(&x, x::BUTTON_PRESS_EVENT, button, 0, 0)?;
                                sent = true;
                                // Always balance a sent press, even on takeover.
                                let allowed = check();
                                fake(&x, x::BUTTON_RELEASE_EVENT, button, 0, 0)?;
                                allowed?;
                            }
                        }
                    }
                    Op::Reset => seat.reset(None)?,
                    _ => {
                        seat.held.track(op);
                        send(&x, op)?;
                    }
                }
                sent = true;
            }
            check()
        })();
        if let Err(err) = result {
            let _ = seat.reset(None);
            return Err(if sent { unknown() } else { err });
        }
        Ok(())
    }
}
