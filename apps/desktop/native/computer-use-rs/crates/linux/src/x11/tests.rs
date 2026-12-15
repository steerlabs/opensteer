//! Run with OPENSTEER_TEST_XVFB=1 xvfb-run -a cargo test -p driver-linux.
use super::*;
use crate::{input::Op, media::Capture};
use std::{io::IoSlice, time::Duration};
use tokio::sync::watch;
use x11rb::{
    connection::RequestConnection, protocol::xinput as xi, wrapper::ConnectionExt as _,
    x11_utils::Serialize,
};

// Device-specific XI events go through Xvfb's mouse and keyboard slaves.
// Core XTEST events always come from the separate Virtual core XTEST pair.
fn device_input(x: &X, kind: u8) {
    let c = &x.c;
    let base = c
        .extension_information(xi::X11_EXTENSION_NAME)
        .unwrap()
        .unwrap()
        .first_event;
    xi::xi_query_version(c, 2, 1).unwrap().reply().unwrap();
    let devices = xi::xi_query_device(c, xi::Device::ALL)
        .unwrap()
        .reply()
        .unwrap();
    let (name, detail) = match kind {
        xi::DEVICE_KEY_PRESS_EVENT => (b"Xvfb keyboard".as_slice(), 38),
        xi::DEVICE_BUTTON_PRESS_EVENT => (b"Xvfb mouse".as_slice(), 3),
        xi::DEVICE_MOTION_NOTIFY_EVENT => (b"Xvfb mouse".as_slice(), 1),
        _ => unreachable!(),
    };
    let deviceid = devices
        .infos
        .iter()
        .find(|d| d.name == name)
        .unwrap()
        .deviceid as u8;
    if kind == xi::DEVICE_MOTION_NOTIFY_EVENT {
        // Device motion requires a trailing XI valuator event. The x11rb
        // convenience function only serializes the fixed-size XTEST request.
        let opcode = c
            .extension_information(xtest::X11_EXTENSION_NAME)
            .unwrap()
            .unwrap()
            .major_opcode;
        let request = xtest::FakeInputRequest {
            type_: base + kind,
            detail,
            deviceid,
            root: x.root,
            ..Default::default()
        };
        let ([header], fds) = request.serialize(opcode);
        let mut bytes = header.into_owned();
        xi::DeviceValuatorEvent {
            response_type: base + xi::DEVICE_VALUATOR_EVENT,
            device_id: deviceid,
            num_valuators: 2,
            valuators: [3, 5, 0, 0, 0, 0],
            ..Default::default()
        }
        .serialize_into(&mut bytes);
        let words = (bytes.len() / 4) as u16;
        bytes[2..4].copy_from_slice(&words.to_ne_bytes());
        c.send_request_without_reply(&[IoSlice::new(&bytes)], fds)
            .unwrap()
            .check()
            .unwrap();
    } else {
        for event in [kind, kind + 1] {
            // press, release
            xtest::fake_input(c, base + event, detail, 0, x.root, 0, 0, deviceid)
                .unwrap()
                .check()
                .unwrap();
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn isolated_x_server() {
    if std::env::var_os("OPENSTEER_TEST_XVFB").is_none() {
        return;
    }
    let (tx, mut status) = watch::channel(DesktopSessionStatus {
        graphical_session_id: "test".into(),
        session: DesktopSessionState::Interactive,
        input_epoch: 0,
    });
    let desktop = Desktop::probe(tx.clone()).unwrap();
    assert!(
        desktop.ext.local
            && desktop.ext.composite
            && desktop.ext.damage
            && desktop.ext.shm
            && desktop.features().input
    );
    let x = X::connect().unwrap();
    let c = &x.c;
    let make = |color| {
        let w = c.generate_id().unwrap();
        c.create_window(
            0,
            w,
            x.root,
            10,
            10,
            200,
            100,
            0,
            x::WindowClass::INPUT_OUTPUT,
            0,
            &x::CreateWindowAux::new().background_pixel(color),
        )
        .unwrap()
        .check()
        .unwrap();
        c.change_property32(
            x::PropMode::REPLACE,
            w,
            x.atoms._NET_WM_PID,
            x::AtomEnum::CARDINAL,
            &[std::process::id()],
        )
        .unwrap();
        c.map_window(w).unwrap().check().unwrap();
        w
    };
    let id = make(0xff0000);
    c.set_input_focus(x::InputFocus::PARENT, id, 0u32)
        .unwrap()
        .check()
        .unwrap();
    let get = || {
        desktop
            .list(None, &WindowOptions::default())
            .unwrap()
            .into_iter()
            .find(|w| w.info.focused)
            .unwrap()
    };
    let w = get();
    assert_eq!(w.info.window_id, get().info.window_id);
    let target = CaptureTarget::Window(Box::new(w.clone()));
    let mut capture = capture::Grabber::open(&desktop, &target).unwrap();
    let first = capture.next(true).unwrap().unwrap();
    assert_eq!(&first.image.pixels[..3], &[0, 0, 255]);
    let cover = make(0x0000ff);
    let covered = capture.next(true).unwrap().unwrap();
    assert_eq!(&covered.image.pixels[..3], &[0, 0, 255]);
    c.destroy_window(cover).unwrap().check().unwrap();

    let mut registry = SessionRegistry::new(status.clone());
    registry
        .open(
            1,
            Open {
                session_id: "test".into(),
                run_id: None,
                thread_title: None,
            },
        )
        .unwrap();
    let key = w.identity.key();
    let mut acquire = || {
        let lease = registry
            .acquire(
                1,
                SeatAcquire {
                    session_id: "test".into(),
                    run_id: None,
                    ttl_ms: 10000,
                    consent: ConsentRequest {
                        scope: SeatScope::Window,
                        app_key: Some(key.clone()),
                        window_id: Some(w.info.window_id.clone()),
                    },
                },
            )
            .unwrap();
        registry
            .permit(1, "test", lease.lease_id, &key, &w.info.window_id)
            .unwrap()
    };
    let send = |permit: &InputPermit| {
        desktop.deliver(
            &target,
            w.info.frame,
            vec![
                Op::Move(Point { x: 55., y: 55. }),
                Op::Button(Button::Left, true),
                Op::Key(xkeysym::key::Shift_L, true),
            ],
            permit,
            Some("stream"),
            &CancellationToken::new(),
        )
    };
    let pointer = || c.query_pointer(x.root).unwrap().reply().unwrap();
    let mask = x::KeyButMask::BUTTON1 | x::KeyButMask::SHIFT;
    for (epoch, kind) in [
        (1, xi::DEVICE_MOTION_NOTIFY_EVENT),
        (2, xi::DEVICE_BUTTON_PRESS_EVENT),
        (3, xi::DEVICE_KEY_PRESS_EVENT),
    ] {
        let permit = acquire();
        send(&permit).unwrap();
        assert!(pointer().mask.contains(mask));
        // Give the worker time to consume all three XTEST events. The next
        // raw event on the same connection also fences them in server order.
        assert!(
            tokio::time::timeout(Duration::from_millis(40), status.changed())
                .await
                .is_err()
        );
        assert_eq!(status.borrow().input_epoch, epoch - 1);
        permit.check().unwrap();
        device_input(&x, kind);
        tokio::time::timeout(Duration::from_secs(1), status.changed())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(status.borrow().input_epoch, epoch);
        assert_eq!(permit.check().unwrap_err().code, ErrorCode::StoppedByUser);
        assert_eq!(send(&permit).unwrap_err().code, ErrorCode::StoppedByUser);
        desktop.input.lock().reset(None).unwrap();
        assert!(!pointer().mask.intersects(mask));
    }
    let permit = acquire();
    send(&permit).unwrap();
    tx.send_modify(|s| {
        s.session = DesktopSessionState::Locked;
        s.input_epoch += 1;
    });
    assert_eq!(send(&permit).unwrap_err().code, ErrorCode::StoppedByUser);
    desktop.input.lock().reset(None).unwrap();
    assert!(!pointer().mask.intersects(mask));
    c.configure_window(id, &x::ConfigureWindowAux::new().width(240u32))
        .unwrap()
        .check()
        .unwrap();
    let resized = capture.next(false).unwrap().unwrap();
    assert_eq!(resized.image.size.width, 240);
    assert_ne!(first.revision, resized.revision);
    c.unmap_window(id).unwrap().check().unwrap();
    assert!(capture.next(true).unwrap().is_none());
    c.map_window(id).unwrap().check().unwrap();
    assert!(capture.next(true).unwrap().is_some());
    c.change_property32(
        x::PropMode::REPLACE,
        id,
        x.atoms._NET_WM_PID,
        x::AtomEnum::CARDINAL,
        &[1],
    )
    .unwrap()
    .check()
    .unwrap();
    assert!(
        desktop
            .list(None, &WindowOptions::default())
            .unwrap()
            .is_empty()
    );
    tx.send_modify(|s| {
        s.session = DesktopSessionState::Interactive;
    });
    assert_altgr_and_unmapped_unicode(&desktop, &x, status);
}

fn assert_altgr_and_unmapped_unicode(
    desktop: &Desktop,
    x: &X,
    status: watch::Receiver<DesktopSessionStatus>,
) {
    let c = &x.c;
    let id = c.generate_id().unwrap();
    c.create_window(
        0,
        id,
        x.root,
        20,
        20,
        200,
        100,
        0,
        x::WindowClass::INPUT_OUTPUT,
        0,
        &x::CreateWindowAux::new()
            .background_pixel(0x202020)
            .event_mask(x::EventMask::KEY_PRESS | x::EventMask::KEY_RELEASE),
    )
    .unwrap()
    .check()
    .unwrap();
    c.change_property32(
        x::PropMode::REPLACE,
        id,
        x.atoms._NET_WM_PID,
        x::AtomEnum::CARDINAL,
        &[std::process::id()],
    )
    .unwrap();
    c.map_window(id).unwrap().check().unwrap();
    c.set_input_focus(x::InputFocus::PARENT, id, 0u32)
        .unwrap()
        .check()
        .unwrap();

    let w = desktop
        .list(None, &WindowOptions::default())
        .unwrap()
        .into_iter()
        .find(|w| w.info.focused)
        .unwrap();
    let target = CaptureTarget::Window(Box::new(w.clone()));
    let key = w.identity.key();
    let mut registry = SessionRegistry::new(status);
    registry
        .open(
            1,
            Open {
                session_id: "altgr".into(),
                run_id: None,
                thread_title: None,
            },
        )
        .unwrap();
    let lease = registry
        .acquire(
            1,
            SeatAcquire {
                session_id: "altgr".into(),
                run_id: None,
                ttl_ms: 10000,
                consent: ConsentRequest {
                    scope: SeatScope::Window,
                    app_key: Some(key.clone()),
                    window_id: Some(w.info.window_id.clone()),
                },
            },
        )
        .unwrap();
    let permit = registry
        .permit(1, "altgr", lease.lease_id, &key, &w.info.window_id)
        .unwrap();

    let geom = Geometry {
        coordinate_space: CoordinateSpace::Pixels,
        origin: Point {
            x: w.info.frame.x,
            y: w.info.frame.y,
        },
        scale: 1.,
        screenshot: Size {
            width: w.info.frame.width as u32,
            height: w.info.frame.height as u32,
        },
        display_id: None,
        os_scale: None,
    };
    let type_ops = |s: &str| {
        crate::input::action(
            &Action::Type {
                text: Text::Plain(s.into()),
                target: None,
            },
            &geom,
            w.info.frame,
            None,
        )
        .unwrap()
    };

    // If setxkbmap is available, switch to German (de) where '@' lives on AltGr+Q
    // and verify the active XKB map resolves '@' with a non-empty AltGr modifier list.
    let switched_de = std::process::Command::new("setxkbmap")
        .arg("de")
        .status()
        .is_ok_and(|s| s.success());
    if switched_de {
        let (map, _) = input::keymap(x).unwrap();
        let at_binding = map.0.get(&xkeysym::key::at).expect("German '@' binding");
        assert!(
            !at_binding.mods.is_empty(),
            "German '@' must require AltGr modifier"
        );
        desktop
            .deliver(
                &target,
                w.info.frame,
                type_ops("user@example.com"),
                &permit,
                None,
                &CancellationToken::new(),
            )
            .unwrap();
        let _ = c.get_input_focus().unwrap().reply();
        let mut saw_at_with_mod = false;
        while let Ok(Some(ev)) = c.poll_for_event() {
            if let x11rb::protocol::Event::KeyPress(kp) = ev
                && u32::from(kp.detail) == at_binding.code
                && u16::from(kp.state) != 0
            {
                saw_at_with_mod = true;
            }
        }
        assert!(
            saw_at_with_mod,
            "German '@' keypress must arrive with AltGr modifier state"
        );
        let _ = std::process::Command::new("setxkbmap").arg("us").status();
    }

    // Characters absent from the active layout ('é', '€') must succeed via the temporary
    // keycode fallback and leave no borrowed keycodes mapped afterward.
    let (_, unused_before) = input::keymap(x).unwrap();
    assert!(!unused_before.is_empty());
    desktop
        .deliver(
            &target,
            w.info.frame,
            type_ops("café€"),
            &permit,
            None,
            &CancellationToken::new(),
        )
        .unwrap();
    let (_, unused_after) = input::keymap(x).unwrap();
    assert_eq!(unused_after, unused_before);
    c.destroy_window(id).unwrap().check().unwrap();
}
