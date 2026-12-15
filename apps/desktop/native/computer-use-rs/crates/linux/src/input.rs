//! Translate a whole request before delivering any event. The native sink
//! rechecks the permit between transitions and owns all pressed keys.
use driver_core::*;
use std::collections::HashMap;
use xkeysym::{Keysym, key};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Op {
    Move(Point),
    Button(Button, bool),
    Key(u32, bool),
    Scroll(i32, i32),
    Reset,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KeyBinding {
    pub code: u32,
    pub mods: Vec<u32>,
}

/// Resolve an 8-bit X11/XKB real modifier mask (Shift=0, Lock=1, Control=2, Mod1=3..Mod5=7)
/// into the physical modifier keycodes needed to produce it. Refuses Lock/Control masks so
/// character typing never toggles CapsLock or triggers Ctrl shortcuts.
pub fn resolve_mod_mask(mask: u32, mod_codes: &[Option<u32>; 8]) -> Option<Vec<u32>> {
    if mask & !0xff != 0 {
        return None;
    }
    // Never synthesize CapsLock (bit 1) or Control (bit 2) for character levels.
    if mask & ((1 << 1) | (1 << 2)) != 0 {
        return None;
    }
    let mut mods = Vec::new();
    for (bit, slot) in mod_codes.iter().enumerate() {
        if mask & (1 << bit) != 0 {
            let code = (*slot)?;
            if !mods.contains(&code) {
                mods.push(code);
            }
        }
    }
    Some(mods)
}

#[derive(Default)]
pub struct Keymap(pub HashMap<u32, KeyBinding>);
impl Keymap {
    pub fn insert(&mut self, sym: u32, code: u32, mods: Vec<u32>) {
        if sym != 0 && self.0.get(&sym).is_none_or(|v| mods.len() < v.mods.len()) {
            self.0.insert(sym, KeyBinding { code, mods });
        }
    }
    pub fn contains(&self, sym: u32) -> bool {
        self.0.contains_key(&sym)
    }
    pub fn translate(&self, ops: &[Op]) -> DriverResult<Vec<Op>> {
        let mut out = Vec::new();
        let mut held_mods = HashMap::<u32, usize>::new();
        for &op in ops {
            if let Op::Key(sym, down) = op {
                let binding = self.0.get(&sym).ok_or_else(DriverError::unsupported)?;
                if down {
                    for &m in &binding.mods {
                        if m != binding.code && held_mods.get(&m).copied().unwrap_or(0) == 0 {
                            out.push(Op::Key(m, true));
                        }
                    }
                    out.push(Op::Key(binding.code, true));
                    if binding.mods.is_empty() {
                        *held_mods.entry(binding.code).or_default() += 1;
                    }
                } else {
                    if binding.mods.is_empty()
                        && let Some(count) = held_mods.get_mut(&binding.code)
                    {
                        *count = count.saturating_sub(1);
                    }
                    out.push(Op::Key(binding.code, false));
                    for &m in binding.mods.iter().rev() {
                        if m != binding.code && held_mods.get(&m).copied().unwrap_or(0) == 0 {
                            out.push(Op::Key(m, false));
                        }
                    }
                }
            } else {
                out.push(op);
            }
        }
        Ok(out)
    }
}

#[derive(Default)]
pub struct Held(Vec<Op>);
impl Held {
    pub fn track(&mut self, op: Op) {
        let (release, pressed) = match op {
            Op::Key(k, down) => (Op::Key(k, false), down),
            Op::Button(b, down) => (Op::Button(b, false), down),
            _ => return,
        };
        self.0.retain(|r| *r != release);
        if pressed {
            self.0.push(release);
        }
    }
    pub fn releases(&mut self) -> impl Iterator<Item = Op> + use<> {
        std::mem::take(&mut self.0).into_iter().rev()
    }
}
pub fn unknown() -> DriverError {
    DriverError::new(
        ErrorCode::OutcomeUnknown,
        "Input may have been delivered. Observe again before continuing.",
    )
}
fn sym(name: &str) -> DriverResult<u32> {
    if name.chars().count() == 1 {
        return Ok(match name {
            "\r" | "\n" => key::Return,
            "\t" => key::Tab,
            _ => Keysym::from_char(name.chars().next().unwrap()).raw(),
        });
    }
    let lower = name.to_ascii_lowercase();
    Ok(match lower.as_str() {
        "control" | "ctrl" | "primary" | "controlleft" => key::Control_L,
        "controlright" => key::Control_R,
        "alt" | "option" | "altleft" => key::Alt_L,
        "altright" => key::Alt_R,
        "shift" | "shiftleft" => key::Shift_L,
        "shiftright" => key::Shift_R,
        "meta" | "super" | "win" | "metaleft" => key::Super_L,
        "metaright" => key::Super_R,
        "esc" | "escape" => key::Escape,
        "tab" => key::Tab,
        "backspace" => key::BackSpace,
        "delete" | "del" => key::Delete,
        "enter" | "return" => key::Return,
        "space" => key::space,
        "home" => key::Home,
        "end" => key::End,
        "left" | "arrowleft" => key::Left,
        "right" | "arrowright" => key::Right,
        "up" | "arrowup" => key::Up,
        "down" | "arrowdown" => key::Down,
        "pageup" => key::Page_Up,
        "pagedown" => key::Page_Down,
        "insert" => key::Insert,
        _ if let Some(n) = lower
            .strip_prefix('f')
            .and_then(|s| s.parse::<u32>().ok())
            .filter(|n| (1..=24).contains(n)) =>
        {
            key::F1 + n - 1
        }
        _ => return Err(DriverError::unsupported()),
    })
}
fn text(ops: &mut Vec<Op>, s: &str) -> DriverResult<()> {
    for c in s.chars() {
        let k = sym(&c.to_string())?;
        ops.extend([Op::Key(k, true), Op::Key(k, false)]);
    }
    Ok(())
}
pub fn action(
    a: &Action,
    g: &Geometry,
    bounds: Rect,
    element: Option<Point>,
) -> DriverResult<Vec<Op>> {
    let mut ops = Vec::new();
    if let Some(t) = a.target() {
        let p = match t {
            Target::Pixel { x, y } => g.desktop(Point {
                x: x.into(),
                y: y.into(),
            }),
            Target::Element { .. } => element.ok_or_else(DriverError::unsupported)?,
        };
        if !bounds.contains(p) {
            return Err(DriverError::stale());
        }
        ops.push(Op::Move(p));
    }
    match a {
        Action::Click { button, count, .. } => {
            for _ in 0..*count {
                ops.extend([Op::Button(*button, true), Op::Button(*button, false)]);
            }
        }
        Action::Type {
            text: Text::Plain(s),
            target,
        } => {
            if target.is_some() {
                ops.extend([
                    Op::Button(Button::Left, true),
                    Op::Button(Button::Left, false),
                ]);
            }
            text(&mut ops, s)?;
        }
        Action::Key { keys } => {
            let keys = keys
                .split('+')
                .map(|k| {
                    // In a shortcut the letter names the physical key. Shift
                    // is an explicit modifier, unlike a typed uppercase letter.
                    let k = k.trim();
                    if keys.contains('+') && k.len() == 1 {
                        sym(&k.to_ascii_lowercase())
                    } else {
                        sym(k)
                    }
                })
                .collect::<DriverResult<Vec<_>>>()?;
            ops.extend(keys.iter().map(|&k| Op::Key(k, true)));
            ops.extend(keys.iter().rev().map(|&k| Op::Key(k, false)));
        }
        Action::Scroll {
            amount, direction, ..
        } => {
            let n = i32::from(*amount);
            ops.push(match direction {
                Direction::Up => Op::Scroll(0, -n),
                Direction::Down => Op::Scroll(0, n),
                Direction::Left => Op::Scroll(-n, 0),
                Direction::Right => Op::Scroll(n, 0),
            });
        }
        _ => return Err(DriverError::unsupported()),
    }
    Ok(ops)
}
fn modifiers(keys: &[Modifier]) -> Vec<u32> {
    let mut out = vec![];
    for key in keys {
        let sym = match key {
            Modifier::Control | Modifier::Primary => key::Control_L,
            Modifier::Alt => key::Alt_L,
            Modifier::Shift => key::Shift_L,
            Modifier::Meta => key::Super_L,
        };
        if !out.contains(&sym) {
            out.push(sym);
        }
    }
    out
}
pub fn events(events: &[InputEvent], rect: Rect) -> DriverResult<Vec<Op>> {
    let mut ops = vec![];
    for event in events {
        match event {
            InputEvent::Mouse { phase, x, y, .. } | InputEvent::Pointer { phase, x, y, .. } => {
                if *phase == Phase::Cancel {
                    ops.push(Op::Reset);
                    continue;
                }
                let (button, mods) = match event {
                    InputEvent::Mouse {
                        button,
                        modifiers: keys,
                        ..
                    } => (*button, modifiers(keys)),
                    _ => (Some(Button::Left), Vec::new()),
                };
                if *phase == Phase::Down {
                    ops.extend(mods.iter().map(|&m| Op::Key(m, true)));
                }
                ops.push(Op::Move(crate::model::point(rect, *x, *y)?));
                if let Some(b) = button
                    && *phase != Phase::Move
                {
                    ops.push(Op::Button(b, *phase == Phase::Down));
                }
                if *phase == Phase::Up {
                    ops.extend(mods.iter().rev().map(|&m| Op::Key(m, false)));
                }
            }
            InputEvent::Scroll { x, y, dx, dy } => {
                let ticks = |n: f64| {
                    (n * 10.).round().abs().max(1.) as i32
                        * if n == 0. { 0 } else { n.signum() as i32 }
                };
                ops.push(Op::Move(crate::model::point(rect, *x, *y)?));
                ops.push(Op::Scroll(ticks(*dx), ticks(*dy)));
            }
            InputEvent::Key {
                action,
                key,
                code,
                modifiers: keys,
                ..
            } => {
                let k = sym(key).or_else(|_| sym(code))?;
                let down = *action == KeyAction::Down;
                let mods = modifiers(keys);
                if down {
                    ops.extend(mods.iter().filter(|&&m| m != k).map(|&m| Op::Key(m, true)));
                }
                ops.push(Op::Key(k, down));
                if !down {
                    ops.extend(
                        mods.iter()
                            .rev()
                            .filter(|&&m| m != k)
                            .map(|&m| Op::Key(m, false)),
                    );
                }
            }
            InputEvent::Text {
                insert,
                delete_backward,
                submit,
            } => {
                for _ in 0..delete_backward.unwrap_or(0) {
                    ops.extend([
                        Op::Key(key::BackSpace, true),
                        Op::Key(key::BackSpace, false),
                    ]);
                }
                if let Some(s) = insert {
                    text(&mut ops, s)?;
                }
                if *submit == Some(true) {
                    text(&mut ops, "\n")?;
                }
            }
            InputEvent::Paste {
                text: Some(s),
                items: None,
                ..
            } => text(&mut ops, s)?,
            _ => return Err(DriverError::unsupported()),
        }
    }
    Ok(ops)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shortcut_and_drag_reset() {
        let rect = Rect {
            x: 5.,
            y: 20.,
            width: 400.,
            height: 200.,
        };
        let geometry = Geometry {
            origin: Point { x: 5., y: 20. },
            scale: 2.,
            screenshot: Size {
                width: 200,
                height: 100,
            },
            coordinate_space: CoordinateSpace::Pixels,
            display_id: None,
            os_scale: None,
        };
        let chord = action(
            &Action::Key {
                keys: "Ctrl+A".into(),
            },
            &geometry,
            rect,
            None,
        )
        .unwrap();
        assert_eq!(
            chord,
            [
                Op::Key(key::Control_L, true),
                Op::Key(key::a, true),
                Op::Key(key::a, false),
                Op::Key(key::Control_L, false)
            ]
        );
        let click = action(
            &Action::Click {
                button: Button::Left,
                count: 1,
                target: Target::Pixel { x: 80, y: 40 },
            },
            &geometry,
            rect,
            None,
        )
        .unwrap();
        assert_eq!(click[0], Op::Move(Point { x: 165., y: 100. }));
        let mut held = Held::default();
        for op in events(
            &[InputEvent::Mouse {
                phase: Phase::Down,
                button: Some(Button::Left),
                x: 0.1,
                y: 0.4,
                modifiers: vec![Modifier::Shift],
                click_count: None,
            }],
            rect,
        )
        .unwrap()
        {
            held.track(op);
        }
        assert_eq!(
            held.releases().collect::<Vec<_>>(),
            [
                Op::Button(Button::Left, false),
                Op::Key(key::Shift_L, false)
            ]
        );
        assert_eq!(held.releases().count(), 0);
    }

    #[test]
    fn keymap_translates_altgr_and_multi_modifier_levels() {
        // Simulate German layout: Q (24) has 'q' (level 0), 'Q' (Shift 50), '@' (AltGr 108),
        // and 'Ω' (Shift 50 + AltGr 108).
        let mut map = Keymap::default();
        map.insert(key::Shift_L, 50, vec![]);
        map.insert(key::ISO_Level3_Shift, 108, vec![]);
        map.insert(key::q, 24, vec![]);
        map.insert(key::Q, 24, vec![50]);
        map.insert(key::at, 24, vec![108]);
        map.insert(Keysym::from_char('Ω').raw(), 24, vec![50, 108]);
        // Inserting the same keysym with more modifiers never displaces a simpler binding.
        map.insert(key::at, 99, vec![50, 108]);

        let mut ops = Vec::new();
        text(&mut ops, "q@Ω").unwrap();
        assert_eq!(
            map.translate(&ops).unwrap(),
            vec![
                Op::Key(24, true),
                Op::Key(24, false),
                Op::Key(108, true),
                Op::Key(24, true),
                Op::Key(24, false),
                Op::Key(108, false),
                Op::Key(50, true),
                Op::Key(108, true),
                Op::Key(24, true),
                Op::Key(24, false),
                Op::Key(108, false),
                Op::Key(50, false),
            ]
        );
        // Split-batch Down / Up for AltGr key balances AltGr across RPC boundaries.
        assert_eq!(
            map.translate(&[Op::Key(key::at, true)]).unwrap(),
            vec![Op::Key(108, true), Op::Key(24, true)]
        );
        assert_eq!(
            map.translate(&[Op::Key(key::at, false)]).unwrap(),
            vec![Op::Key(24, false), Op::Key(108, false)]
        );
        // Resolve mod mask skips CapsLock/Control and maps Shift + Mod5 cleanly.
        let mut mod_codes = [None; 8];
        mod_codes[0] = Some(50);
        mod_codes[1] = Some(66);
        mod_codes[7] = Some(108);
        assert_eq!(resolve_mod_mask(0x81, &mod_codes), Some(vec![50, 108]));
        assert_eq!(resolve_mod_mask(0x02, &mod_codes), None);
    }
}
