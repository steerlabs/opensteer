//! Owner views carry no XID. Require a local selection, with no implicit
//! default to the focused window or the entire desktop.
use super::*;
use x11rb::wrapper::ConnectionExt as _;

pub(super) fn pick(desktop: &Desktop, cancelled: impl Fn() -> bool) -> DriverResult<CaptureTarget> {
    let x = X::connect()?;
    let c = &x.c;
    let screen = &c.setup().roots[x.screen];
    let mut rows = Vec::new();
    if desktop.features().window {
        for w in desktop
            .list(None, &WindowOptions::default())?
            .into_iter()
            .filter(|w| w.info.on_screen)
            .take(64)
        {
            rows.push((
                format!("Window    {}  -  {}", w.identity.name(), w.info.title),
                CaptureTarget::Window(Box::new(w)),
            ));
        }
    }
    for (display_id, r) in x.monitors() {
        rows.push((
            format!("Display   {}  ({} x {})", display_id, r.width, r.height),
            CaptureTarget::Display {
                display_id,
                window_id: format!("win_{}", Uuid::new_v4()),
            },
        ));
    }
    let fail = DriverError::failed;
    let id = c.generate_id().map_err(DriverError::failed)?;
    let gc = c.generate_id().map_err(DriverError::failed)?;
    let visible = rows
        .len()
        .min(usize::from(screen.height_in_pixels.saturating_sub(160) / 26).max(1));
    let width = screen.width_in_pixels.min(620);
    let height = 26 * (visible as u16 + 2);
    c.create_window(
        0,
        id,
        x.root,
        40,
        40,
        width,
        height,
        1,
        x::WindowClass::INPUT_OUTPUT,
        0,
        &x::CreateWindowAux::new()
            .background_pixel(screen.white_pixel)
            .event_mask(
                x::EventMask::EXPOSURE
                    | x::EventMask::BUTTON_PRESS
                    | x::EventMask::KEY_PRESS
                    | x::EventMask::STRUCTURE_NOTIFY,
            ),
    )
    .map_err(fail)?
    .check()
    .map_err(DriverError::failed)?;
    c.change_property8(
        x::PropMode::REPLACE,
        id,
        x::AtomEnum::WM_NAME,
        x::AtomEnum::STRING,
        b"Opensteer - Choose what to share",
    )
    .map_err(fail)?;
    c.change_property32(
        x::PropMode::REPLACE,
        id,
        x.atoms.WM_PROTOCOLS,
        x::AtomEnum::ATOM,
        &[x.atoms.WM_DELETE_WINDOW],
    )
    .map_err(fail)?;
    c.create_gc(
        gc,
        id,
        &x::CreateGCAux::new()
            .foreground(screen.black_pixel)
            .background(screen.white_pixel),
    )
    .map_err(fail)?;
    c.map_window(id).map_err(fail)?;
    let mut top = 0usize;
    let mut redraw = true;
    while !cancelled() {
        if redraw {
            c.clear_area(false, id, 0, 0, 0, 0).map_err(fail)?;
            c.image_text8(
                id,
                gc,
                12,
                18,
                b"Choose what to share with Opensteer    (scroll for more)",
            )
            .map_err(fail)?;
            for (i, (name, _)) in rows.iter().skip(top).take(visible).enumerate() {
                let label: Vec<_> = name
                    .chars()
                    .take(94)
                    .map(|v| {
                        if v.is_ascii_graphic() || v == ' ' {
                            v as u8
                        } else {
                            b'?'
                        }
                    })
                    .collect();
                c.image_text8(id, gc, 12, 44 + i as i16 * 26, &label)
                    .map_err(fail)?;
            }
            c.image_text8(id, gc, 12, height as i16 - 8, b"Cancel")
                .map_err(fail)?;
            c.flush().map_err(fail)?;
            redraw = false;
        }
        match c.poll_for_event().map_err(fail)? {
            Some(Event::Expose(_)) => redraw = true,
            Some(Event::ButtonPress(b)) if b.response_type & 128 == 0 => match b.detail {
                1 if b.event_y >= 26 => {
                    let i = b.event_y as usize / 26 - 1;
                    if i >= visible {
                        break;
                    }
                    return Ok(rows.swap_remove(top + i).1);
                }
                4 | 5 => {
                    top = if b.detail == 4 {
                        top.saturating_sub(1)
                    } else {
                        (top + 1).min(rows.len() - visible)
                    };
                    redraw = true;
                }
                _ => {}
            },
            Some(Event::ClientMessage(_) | Event::DestroyNotify(_) | Event::KeyPress(_)) => break,
            _ => std::thread::sleep(std::time::Duration::from_millis(16)),
        }
    }
    Err(DriverError::stopped())
}
