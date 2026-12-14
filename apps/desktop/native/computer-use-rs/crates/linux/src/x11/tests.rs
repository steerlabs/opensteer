//! Run with OPENSTEER_TEST_XVFB=1 xvfb-run -a cargo test -p driver-linux.
use super::*;
use crate::{input::Op, media::Capture};
use tokio::sync::watch;
use x11rb::wrapper::ConnectionExt as _;

#[test]
fn isolated_x_server() {
    if std::env::var_os("OPENSTEER_TEST_XVFB").is_none() {
        return;
    }
    let desktop = Desktop::probe().unwrap();
    assert!(
        desktop.ext.local
            && desktop.ext.composite
            && desktop.ext.damage
            && desktop.ext.shm
            && desktop.ext.xtest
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

    let (tx, status) = watch::channel(DesktopSessionStatus {
        graphical_session_id: "test".into(),
        session: DesktopSessionState::Interactive,
        input_epoch: 0,
    });
    let mut registry = SessionRegistry::new(status);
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
    let permit = registry
        .permit(1, "test", lease.lease_id, &key, &w.info.window_id)
        .unwrap();
    let send = || {
        desktop.deliver(
            &target,
            w.info.frame,
            vec![
                Op::Move(Point { x: 55., y: 55. }),
                Op::Button(Button::Left, true),
                Op::Key(xkeysym::key::Shift_L, true),
            ],
            &permit,
            Some("stream"),
            &CancellationToken::new(),
        )
    };
    send().unwrap();
    let pointer = || c.query_pointer(x.root).unwrap().reply().unwrap();
    let mask = x::KeyButMask::BUTTON1 | x::KeyButMask::SHIFT;
    assert!(pointer().mask.contains(mask));
    tx.send_modify(|s| {
        s.session = DesktopSessionState::Locked;
        s.input_epoch += 1;
    });
    assert_eq!(send().unwrap_err().code, ErrorCode::StoppedByUser);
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
}
