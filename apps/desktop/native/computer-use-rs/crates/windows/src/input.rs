use crate::{
    discovery::{self, Stamp},
    session,
};
use driver_core::*;
use windows::Win32::{
    Foundation::POINT,
    UI::{Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
};

fn partial() -> DriverError {
    DriverError::new(
        ErrorCode::OutcomeUnknown,
        "Only part of the input was confirmed.",
    )
}
fn mouse(flags: MOUSE_EVENT_FLAGS, data: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dwFlags: flags,
                mouseData: data as u32,
                ..Default::default()
            },
        },
    }
}
fn motion(p: Point) -> DriverResult<INPUT> {
    let desktop = unsafe {
        Rect {
            x: GetSystemMetrics(SM_XVIRTUALSCREEN) as f64,
            y: GetSystemMetrics(SM_YVIRTUALSCREEN) as f64,
            width: GetSystemMetrics(SM_CXVIRTUALSCREEN) as f64,
            height: GetSystemMetrics(SM_CYVIRTUALSCREEN) as f64,
        }
    };
    let (dx, dy) = desktop.absolute(p)?;
    let mut event = mouse(
        MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
        0,
    );
    event.Anonymous.mi.dx = dx;
    event.Anonymous.mi.dy = dy;
    Ok(event)
}
fn button(b: Button, down: bool) -> INPUT {
    mouse(
        match (b, down) {
            (Button::Left, true) => MOUSEEVENTF_LEFTDOWN,
            (Button::Left, false) => MOUSEEVENTF_LEFTUP,
            (Button::Right, true) => MOUSEEVENTF_RIGHTDOWN,
            (Button::Right, false) => MOUSEEVENTF_RIGHTUP,
            (Button::Middle, true) => MOUSEEVENTF_MIDDLEDOWN,
            (Button::Middle, false) => MOUSEEVENTF_MIDDLEUP,
        },
        0,
    )
}
fn key(vk: VIRTUAL_KEY, down: bool) -> INPUT {
    let mut dw_flags = if down {
        KEYBD_EVENT_FLAGS(0)
    } else {
        KEYEVENTF_KEYUP
    };
    if matches!(
        vk,
        VK_LEFT
            | VK_RIGHT
            | VK_UP
            | VK_DOWN
            | VK_HOME
            | VK_END
            | VK_DELETE
            | VK_INSERT
            | VK_NEXT
            | VK_PRIOR
            | VK_LWIN
            | VK_RWIN
    ) {
        dw_flags |= KEYEVENTF_EXTENDEDKEY
    }
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                dwFlags: dw_flags,
                ..Default::default()
            },
        },
    }
}
fn unicode(s: &str) -> Vec<INPUT> {
    s.encode_utf16()
        .flat_map(|unit| {
            [KEYEVENTF_UNICODE, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP].map(|flags| INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wScan: unit,
                        dwFlags: flags,
                        ..Default::default()
                    },
                },
            })
        })
        .collect()
}
fn vkey(key: &str) -> DriverResult<VIRTUAL_KEY> {
    let name = key.to_ascii_uppercase();
    Ok(match name.as_str() {
        "CTRL" | "CONTROL" | "PRIMARY" => VK_CONTROL,
        "ALT" => VK_MENU,
        "SHIFT" => VK_SHIFT,
        "WIN" | "WINDOWS" | "META" => VK_LWIN,
        "LEFT" | "ARROWLEFT" => VK_LEFT,
        "RIGHT" | "ARROWRIGHT" => VK_RIGHT,
        "UP" | "ARROWUP" => VK_UP,
        "DOWN" | "ARROWDOWN" => VK_DOWN,
        "ENTER" | "RETURN" => VK_RETURN,
        "ESC" | "ESCAPE" => VK_ESCAPE,
        "TAB" => VK_TAB,
        "BACKSPACE" => VK_BACK,
        "SPACE" | " " => VK_SPACE,
        "INSERT" => VK_INSERT,
        "DELETE" | "DEL" => VK_DELETE,
        "HOME" => VK_HOME,
        "END" => VK_END,
        "PAGEDOWN" => VK_NEXT,
        "PAGEUP" => VK_PRIOR,
        "," => VK_OEM_COMMA,
        "." => VK_OEM_PERIOD,
        "-" => VK_OEM_MINUS,
        "=" | "+" => VK_OEM_PLUS,
        "/" => VK_OEM_2,
        s if s.len() == 1 && s.as_bytes()[0].is_ascii_alphanumeric() => {
            VIRTUAL_KEY(u16::from(s.as_bytes()[0]))
        }
        s if s.starts_with('F') => VIRTUAL_KEY(
            VK_F1.0
                + s[1..]
                    .parse::<u16>()
                    .ok()
                    .filter(|n| (1..=24).contains(n))
                    .ok_or_else(DriverError::unsupported)?
                - 1,
        ),
        _ => return Err(DriverError::unsupported()),
    })
}
fn chord(s: &str) -> DriverResult<Vec<INPUT>> {
    let keys = s
        .split('+')
        .map(|k| vkey(k.trim()))
        .collect::<DriverResult<Vec<_>>>()?;
    Ok(keys
        .iter()
        .map(|k| key(*k, true))
        .chain(keys.iter().rev().map(|k| key(*k, false)))
        .collect())
}
fn modifier(m: &Modifier) -> VIRTUAL_KEY {
    match m {
        Modifier::Alt => VK_MENU,
        Modifier::Control | Modifier::Primary => VK_CONTROL,
        Modifier::Meta => VK_LWIN,
        Modifier::Shift => VK_SHIFT,
    }
}

#[derive(Default)]
pub struct Input {
    buttons: Vec<Button>,
    keys: Vec<VIRTUAL_KEY>,
    stream: Option<String>,
}
impl Input {
    fn track(&mut self, event: &INPUT) {
        unsafe {
            if event.r#type == INPUT_MOUSE {
                let flags = event.Anonymous.mi.dwFlags;
                for b in [Button::Left, Button::Right, Button::Middle] {
                    if flags == button(b, true).Anonymous.mi.dwFlags && !self.buttons.contains(&b) {
                        self.buttons.push(b)
                    }
                    if flags == button(b, false).Anonymous.mi.dwFlags {
                        self.buttons.retain(|v| *v != b)
                    }
                }
            } else {
                let k = event.Anonymous.ki;
                if k.dwFlags.contains(KEYEVENTF_UNICODE) {
                    return;
                }
                if k.dwFlags.contains(KEYEVENTF_KEYUP) {
                    self.keys.retain(|v| *v != k.wVk)
                } else if !self.keys.contains(&k.wVk) {
                    self.keys.push(k.wVk)
                }
            }
        }
    }
    pub fn reset(&mut self, stream: Option<&str>) -> DriverResult<()> {
        if stream.is_some() && self.stream.as_deref() != stream {
            return Ok(());
        }
        let releases = self
            .buttons
            .iter()
            .map(|b| button(*b, false))
            .chain(self.keys.iter().rev().map(|k| key(*k, false)))
            .collect::<Vec<_>>();
        if !releases.is_empty() {
            self.send(&releases)?
        }
        self.stream = None;
        Ok(())
    }
    fn send(&mut self, batch: &[INPUT]) -> DriverResult<()> {
        if batch.is_empty() {
            return Ok(());
        }
        let n = unsafe { SendInput(batch, size_of::<INPUT>() as i32) } as usize;
        for event in &batch[..n] {
            self.track(event)
        }
        if n != batch.len() {
            return Err(DriverError::new(
                ErrorCode::OutcomeUnknown,
                "Windows did not confirm every input event.",
            ));
        }
        Ok(())
    }
    fn deliver(
        &mut self,
        stamp: Stamp,
        frame: Rect,
        permit: &InputPermit,
        point: Option<Point>,
        batch: &[INPUT],
    ) -> DriverResult<()> {
        let check_target = || {
            permit.check()?;
            stamp.check(true)?;
            if !session::interactive() {
                return Err(DriverError::stopped());
            }
            unsafe {
                if GetForegroundWindow() != stamp.hwnd()
                    || IsIconic(stamp.hwnd()).as_bool()
                    || discovery::bounds(stamp.hwnd())? != frame
                {
                    return Err(DriverError::stale());
                }
                if let Some(p) = point {
                    let hit = WindowFromPoint(POINT {
                        x: p.x.floor() as i32,
                        y: p.y.floor() as i32,
                    });
                    if !frame.contains(p) || GetAncestor(hit, GA_ROOT) != stamp.hwnd() {
                        return Err(DriverError::stale());
                    }
                }
            }
            permit.check()
        };
        for (index, chunk) in batch.chunks(256).enumerate() {
            if let Err(e) = check_target() {
                return Err(if index == 0 { e } else { partial() });
            }
            self.send(chunk)?;
        }
        Ok(())
    }
    pub fn action(
        &mut self,
        stamp: Stamp,
        w: &NativeWindow,
        p: Option<Point>,
        a: &Action,
        permit: &InputPermit,
    ) -> DriverResult<()> {
        if !self.keys.is_empty() || !self.buttons.is_empty() {
            return Err(DriverError::new(
                ErrorCode::Busy,
                "A viewer is holding input.",
            ));
        }
        let frame = w.info.frame;
        if discovery::revision(stamp.hwnd(), discovery::bounds(stamp.hwnd())?) != w.revision {
            return Err(DriverError::stale());
        }
        stamp.check(true)?;
        permit.check()?;
        if !session::interactive() {
            return Err(DriverError::stopped());
        }
        unsafe {
            if GetForegroundWindow() != stamp.hwnd() {
                let _ = SetForegroundWindow(stamp.hwnd());
            }
        }
        let mut focused = false;
        let mut batch = vec![];
        if let Some(point) = p {
            batch.push(motion(point)?)
        }
        match a {
            Action::Click {
                button: b, count, ..
            } if p.is_some() => {
                for _ in 0..*count {
                    batch.extend([button(*b, true), button(*b, false)])
                }
            }
            Action::Type {
                text: Text::Plain(text),
                target,
            } if target.is_none() || p.is_some() => {
                if p.is_some() {
                    batch.extend([button(Button::Left, true), button(Button::Left, false)]);
                    self.deliver(stamp, frame, permit, p, &batch)?;
                    focused = true;
                }
                batch = unicode(text)
            }
            Action::Key { keys } => batch = chord(keys)?,
            Action::Scroll {
                direction, amount, ..
            } if p.is_some() => {
                let axis = if matches!(direction, Direction::Left | Direction::Right) {
                    MOUSEEVENTF_HWHEEL
                } else {
                    MOUSEEVENTF_WHEEL
                };
                let sign = if matches!(direction, Direction::Down | Direction::Left) {
                    -1
                } else {
                    1
                };
                batch.push(mouse(axis, sign * i32::from(*amount) * 120))
            }
            _ => return Err(DriverError::unsupported()),
        }
        self.deliver(stamp, frame, permit, p, &batch)
            .map_err(|e| if focused { partial() } else { e })
    }
    pub fn display(
        &mut self,
        stamp: Stamp,
        frame: Rect,
        surface: Rect,
        p: &DisplayInput,
        permit: &InputPermit,
    ) -> DriverResult<()> {
        if self.stream.as_ref().is_some_and(|s| s != &p.stream_id) {
            return Err(DriverError::new(
                ErrorCode::Busy,
                "Another viewer holds this gesture.",
            ));
        }
        let at = |x: f64, y: f64| Point {
            x: surface.x + x * (surface.width - 1.),
            y: surface.y + y * (surface.height - 1.),
        };
        self.stream = Some(p.stream_id.clone());
        for event in &p.events {
            let mut point = None;
            let mut batch = vec![];
            match event {
                InputEvent::Pointer { x, y, phase, .. } | InputEvent::Mouse { x, y, phase, .. } => {
                    if *phase == Phase::Cancel {
                        self.reset(None)?;
                        continue;
                    }
                    let pos = at(*x, *y);
                    point = Some(pos);
                    let (b, mods) = match event {
                        InputEvent::Mouse {
                            button, modifiers, ..
                        } => (*button, modifiers.as_slice()),
                        _ => (Some(Button::Left), &[][..]),
                    };
                    let mods = mods
                        .iter()
                        .map(modifier)
                        .filter(|k| !self.keys.contains(k))
                        .collect::<Vec<_>>();
                    batch.extend(mods.iter().map(|k| key(*k, true)));
                    batch.push(motion(pos)?);
                    if let Some(b) = b
                        && *phase != Phase::Move
                    {
                        batch.push(button(b, *phase == Phase::Down))
                    }
                    batch.extend(mods.iter().rev().map(|k| key(*k, false)));
                }
                InputEvent::Scroll { x, y, dx, dy } => {
                    let pos = at(*x, *y);
                    point = Some(pos);
                    batch.push(motion(pos)?);
                    if *dy != 0. {
                        batch.push(mouse(MOUSEEVENTF_WHEEL, (-dy * 1200.).round() as i32))
                    }
                    if *dx != 0. {
                        batch.push(mouse(MOUSEEVENTF_HWHEEL, (dx * 1200.).round() as i32))
                    }
                }
                InputEvent::Text {
                    insert: Some(s), ..
                } => batch = unicode(s),
                InputEvent::Text {
                    delete_backward: Some(n),
                    ..
                } => {
                    for _ in 0..*n {
                        batch.extend([key(VK_BACK, true), key(VK_BACK, false)])
                    }
                }
                InputEvent::Text {
                    submit: Some(true), ..
                } => batch = chord("enter")?,
                InputEvent::Key { action, key: k, .. } => {
                    batch.push(key(vkey(k)?, *action == KeyAction::Down))
                }
                _ => return Err(DriverError::unsupported()),
            }
            self.deliver(stamp, frame, permit, point, &batch)?;
        }
        if self.keys.is_empty() && self.buttons.is_empty() {
            self.stream = None
        }
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn chords_and_utf16() {
        assert_eq!(chord("ctrl+shift+F12").unwrap().len(), 6);
        assert!(chord("F25").is_err());
        assert_eq!(unicode("😀").len(), 4)
    }
}
