use super::*;
use crate::input::{Held, Keymap, Op, resolve_mod_mask, unknown};
use std::time::{Duration, Instant};
use x11rb::protocol::xkb::{self, ConnectionExt as _};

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
struct TempKeymapGuard<'a> {
    x: &'a X,
    bound: Vec<u8>,
}
impl Drop for TempKeymapGuard<'_> {
    fn drop(&mut self) {
        if self.bound.is_empty() {
            return;
        }
        for &kc in &self.bound {
            let _ = self.x.c.change_keyboard_mapping(1, kc, 1, &[0]);
        }
        let _ = self.x.c.get_input_focus().ok().and_then(|c| c.reply().ok());
    }
}

fn modifier_map(x: &X) -> [Option<u32>; 8] {
    let mut mods = [None; 8];
    let Some(reply) = x.c.get_modifier_mapping().ok().and_then(|c| c.reply().ok()) else {
        return mods;
    };
    let per = usize::from(reply.keycodes_per_modifier());
    if per == 0 {
        return mods;
    }
    for (bit, slot) in mods.iter_mut().enumerate() {
        let start = bit * per;
        let end = (start + per).min(reply.keycodes.len());
        if let Some(&kc) = reply.keycodes[start..end].iter().find(|&&kc| kc != 0) {
            *slot = Some(u32::from(kc));
        }
    }
    mods
}

fn fill_xkb_keymap(x: &X, mod_codes: &[Option<u32>; 8], map: &mut Keymap) -> bool {
    let Some(ext) =
        x.c.xkb_use_extension(1, 0)
            .ok()
            .and_then(|c| c.reply().ok())
    else {
        return false;
    };
    if !ext.supported {
        return false;
    }
    let Some(state) =
        x.c.xkb_get_state(xkb::ID::USE_CORE_KBD.into())
            .ok()
            .and_then(|c| c.reply().ok())
    else {
        return false;
    };
    let active_group = usize::from(u8::from(state.locked_group));
    let Some(reply) =
        x.c.xkb_get_map(
            xkb::ID::USE_CORE_KBD.into(),
            xkb::MapPart::KEY_TYPES | xkb::MapPart::KEY_SYMS,
            xkb::MapPart::default(),
            0,
            0,
            0,
            0,
            0,
            0,
            0,
            0,
            xkb::VMod::default(),
            0,
            0,
            0,
            0,
            0,
            0,
        )
        .ok()
        .and_then(|c| c.reply().ok())
    else {
        return false;
    };
    let (Some(types_rtrn), Some(syms_rtrn)) = (reply.map.types_rtrn, reply.map.syms_rtrn) else {
        return false;
    };
    let type_mods: Vec<Vec<Option<Vec<u32>>>> = types_rtrn
        .iter()
        .map(|kt| {
            let mut levels: Vec<Option<Vec<u32>>> = vec![None; usize::from(kt.num_levels).max(1)];
            levels[0] = Some(Vec::new());
            for entry in &kt.map {
                if !entry.active {
                    continue;
                }
                let lvl = usize::from(entry.level);
                if lvl >= levels.len() {
                    continue;
                }
                let mask = u32::from(u16::from(entry.mods_mask));
                let Some(resolved) = resolve_mod_mask(mask, mod_codes) else {
                    continue;
                };
                if levels[lvl]
                    .as_ref()
                    .is_none_or(|existing| resolved.len() < existing.len())
                {
                    levels[lvl] = Some(resolved);
                }
            }
            levels
        })
        .collect();
    let mut inserted = false;
    for (offset, sym_map) in syms_rtrn.iter().enumerate() {
        let keycode = u32::from(reply.first_key_sym) + offset as u32;
        let n_groups = usize::from(sym_map.group_info & 0x0f);
        let width = usize::from(sym_map.width);
        if n_groups == 0 || width == 0 {
            continue;
        }
        let group = if active_group < n_groups {
            active_group
        } else {
            match (sym_map.group_info >> 6) & 0x03 {
                1 => n_groups - 1,
                2 => usize::from((sym_map.group_info >> 4) & 0x03).min(n_groups - 1),
                _ => active_group % n_groups,
            }
        };
        let type_idx = usize::from(sym_map.kt_index[group.min(3)]);
        let Some(levels) = type_mods.get(type_idx) else {
            continue;
        };
        let start = group * width;
        let end = (start + width).min(sym_map.syms.len());
        for (level, &sym) in sym_map.syms[start..end].iter().enumerate() {
            if sym == 0 {
                continue;
            }
            if let Some(Some(mods)) = levels.get(level) {
                map.insert(sym, keycode, mods.clone());
                inserted = true;
            }
        }
    }
    inserted
}

pub(super) fn keymap(x: &X) -> DriverResult<(Keymap, Vec<u8>)> {
    let setup = x.c.setup();
    let first = setup.min_keycode;
    let reply =
        x.c.get_keyboard_mapping(first, setup.max_keycode - first + 1)
            .map_err(DriverError::failed)?
            .reply()
            .map_err(DriverError::failed)?;
    let per = reply.keysyms_per_keycode.max(1) as usize;
    let mod_codes = modifier_map(x);
    let mut map = Keymap::default();
    let xkb_ok = fill_xkb_keymap(x, &mod_codes, &mut map);

    let mut unused = Vec::new();
    let mut mode_switch = None;
    let mut level3_shift = None;
    for (i, level) in reply.keysyms.chunks(per).enumerate() {
        let kc = first.saturating_add(i as u8);
        if level.iter().all(|&s| s == 0) {
            if kc >= 8 {
                unused.push(kc);
            }
            continue;
        }
        if mode_switch.is_none() && level.contains(&xkeysym::key::Mode_switch) {
            mode_switch = Some(u32::from(kc));
        }
        if level3_shift.is_none() && level.contains(&xkeysym::key::ISO_Level3_Shift) {
            level3_shift = Some(u32::from(kc));
        }
    }
    unused.reverse();

    if !xkb_ok {
        let shift = mod_codes[0];
        for (i, level) in reply.keysyms.chunks(per).enumerate() {
            let code = u32::from(first) + i as u32;
            for (j, &sym) in level.iter().enumerate() {
                if sym == 0 {
                    continue;
                }
                let mods = match j {
                    0 => Some(Vec::new()),
                    1 => shift.map(|s| vec![s]),
                    2 => mode_switch.map(|m| vec![m]),
                    3 => shift.zip(mode_switch).map(|(s, m)| vec![s, m]),
                    4 => level3_shift.map(|l| vec![l]),
                    5 => shift.zip(level3_shift).map(|(s, l)| vec![s, l]),
                    _ => None,
                };
                if let Some(mods) = mods {
                    map.insert(sym, code, mods);
                }
            }
        }
    }
    Ok((map, unused))
}

fn bind_unmapped<'a>(
    x: &'a X,
    ops: &[Op],
    map: &mut Keymap,
    unused: &[u8],
) -> DriverResult<TempKeymapGuard<'a>> {
    let mut missing = Vec::new();
    for &op in ops {
        if let Op::Key(sym, _) = op
            && sym != 0
            && !map.contains(sym)
            && !missing.contains(&sym)
        {
            missing.push(sym);
        }
    }
    if missing.is_empty() {
        return Ok(TempKeymapGuard {
            x,
            bound: Vec::new(),
        });
    }
    if missing.len() > unused.len() {
        return Err(DriverError::unsupported());
    }
    let mut guard = TempKeymapGuard {
        x,
        bound: Vec::with_capacity(missing.len()),
    };
    for (sym, &kc) in missing.into_iter().zip(unused.iter()) {
        x.c.change_keyboard_mapping(1, kc, 1, &[sym])
            .map_err(DriverError::failed)?
            .check()
            .map_err(DriverError::failed)?;
        guard.bound.push(kc);
        map.insert(sym, u32::from(kc), Vec::new());
    }
    x.c.get_input_focus()
        .map_err(DriverError::failed)?
        .reply()
        .map_err(DriverError::failed)?;
    Ok(guard)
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
        let (mut map, unused) = keymap(&x)?;
        let _temp_keymap = bind_unmapped(&x, &ops, &mut map, &unused)?;
        let ops = map.translate(&ops)?;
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
