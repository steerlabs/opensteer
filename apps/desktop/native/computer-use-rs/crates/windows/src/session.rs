use crate::discovery::Catalog;
use driver_core::{DesktopSessionState as State, DesktopSessionStatus};
use std::{cell::OnceCell, io, sync::Arc};
use tokio::sync::watch;
use windows::{
    Win32::{
        Foundation::*,
        System::{LibraryLoader::GetModuleHandleW, RemoteDesktop::*, StationsAndDesktops::*},
        UI::{Accessibility::*, WindowsAndMessaging::*},
    },
    core::{PWSTR, w},
};

struct Monitor {
    status: watch::Sender<DesktopSessionStatus>,
    catalog: Arc<Catalog>,
}
thread_local! {static MONITOR:OnceCell<Monitor>=const{OnceCell::new()};}
fn signal(state: Option<State>) {
    MONITOR.with(|m| {
        if let Some(m) = m.get() {
            m.status.send_if_modified(|s| {
                if let Some(state) = state {
                    if s.session == state {
                        return false;
                    }
                    s.session = state;
                }
                s.input_epoch = s.input_epoch.wrapping_add(1);
                true
            });
        }
    });
}
pub fn interactive() -> bool {
    unsafe {
        let Ok(desktop) = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS)
        else {
            return false;
        };
        let mut buf = [0u16; 128];
        let ok = GetUserObjectInformationW(
            HANDLE(desktop.0),
            UOI_NAME,
            Some(buf.as_mut_ptr().cast()),
            size_of_val(&buf) as u32,
            None,
        );
        let _ = CloseDesktop(desktop);
        ok.is_ok() && crate::wide_string(&buf).eq_ignore_ascii_case("Default")
    }
}
fn active(id: u32) -> bool {
    unsafe {
        let mut buf = PWSTR::null();
        let mut len = 0;
        if WTSQuerySessionInformationW(None, id, WTSConnectState, &mut buf, &mut len).is_err() {
            return false;
        }
        let result = len as usize >= size_of::<WTS_CONNECTSTATE_CLASS>()
            && *buf.0.cast::<WTS_CONNECTSTATE_CLASS>() == WTSActive;
        WTSFreeMemory(buf.0.cast());
        result
    }
}
fn desktop() -> State {
    if interactive() {
        State::Interactive
    } else {
        State::SecureDesktop
    }
}
unsafe extern "system" fn procedure(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match msg {
        WM_WTSSESSION_CHANGE => match w.0 as u32 {
            WTS_SESSION_LOCK => signal(Some(State::Locked)),
            WTS_SESSION_UNLOCK | WTS_CONSOLE_CONNECT | WTS_REMOTE_CONNECT | WTS_SESSION_LOGON => {
                signal(Some(desktop()))
            }
            WTS_SESSION_LOGOFF | WTS_CONSOLE_DISCONNECT | WTS_REMOTE_DISCONNECT => {
                signal(Some(State::Inactive))
            }
            _ => {}
        },
        WM_TIMER => {
            let poll = MONITOR.with(|m| {
                m.get().is_some_and(|m| {
                    matches!(
                        m.status.borrow().session,
                        State::Interactive | State::SecureDesktop
                    )
                })
            });
            if poll {
                signal(Some(desktop()))
            }
        }
        WM_DESTROY => unsafe { PostQuitMessage(0) },
        _ => {}
    }
    unsafe { DefWindowProcW(hwnd, msg, w, l) }
}
// Only inspect the injected flag. No key values or pointer positions are recorded.
unsafe extern "system" fn keyboard(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    unsafe {
        if code >= 0
            && !(*(l.0 as *const KBDLLHOOKSTRUCT))
                .flags
                .contains(LLKHF_INJECTED)
        {
            signal(None)
        }
        CallNextHookEx(None, code, w, l)
    }
}
unsafe extern "system" fn mouse(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    unsafe {
        if code >= 0 && (*(l.0 as *const MSLLHOOKSTRUCT)).flags & LLMHF_INJECTED == 0 {
            signal(None)
        }
        CallNextHookEx(None, code, w, l)
    }
}
unsafe extern "system" fn destroyed(
    _: HWINEVENTHOOK,
    _: u32,
    hwnd: HWND,
    object: i32,
    _: i32,
    _: u32,
    _: u32,
) {
    if object == OBJID_WINDOW.0 {
        MONITOR.with(|m| {
            if let Some(m) = m.get() {
                m.catalog.forget(hwnd)
            }
        })
    }
}
pub fn start(catalog: Arc<Catalog>) -> io::Result<watch::Receiver<DesktopSessionStatus>> {
    let (ready, wait) = std::sync::mpsc::sync_channel(1);
    std::thread::Builder::new()
        .name("desktop-session".into())
        .spawn(move || {
            let result = run(catalog, &ready);
            if let Err(e) = result {
                let _ = ready.send(Err(io::Error::other(e)));
            }
            signal(Some(State::Inactive));
        })?;
    wait.recv().map_err(io::Error::other)?
}
fn run(
    catalog: Arc<Catalog>,
    ready: &std::sync::mpsc::SyncSender<io::Result<watch::Receiver<DesktopSessionStatus>>>,
) -> windows::core::Result<()> {
    unsafe {
        let mut id = 0;
        ProcessIdToSessionId(std::process::id(), &mut id)?;
        let (status, rx) = watch::channel(DesktopSessionStatus {
            graphical_session_id: format!("windows:{id}"),
            session: if active(id) {
                desktop()
            } else {
                State::Inactive
            },
            input_epoch: 0,
        });
        MONITOR.with(|c| {
            let _ = c.set(Monitor { status, catalog });
        });
        let instance = HINSTANCE(GetModuleHandleW(None)?.0);
        let class = w!("OpensteerComputerUseMonitor");
        let wc = WNDCLASSW {
            hInstance: instance,
            lpszClassName: class,
            lpfnWndProc: Some(procedure),
            ..Default::default()
        };
        if RegisterClassW(&wc) == 0 {
            return Err(windows::core::Error::from_thread());
        }
        let hwnd = CreateWindowExW(
            WS_EX_TOOLWINDOW,
            class,
            w!(""),
            WS_POPUP,
            0,
            0,
            0,
            0,
            None,
            None,
            Some(instance),
            None,
        )?;
        WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION)?;
        let keys = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard), Some(instance), 0)?;
        let pointer = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse), Some(instance), 0)?;
        let events = SetWinEventHook(
            EVENT_OBJECT_DESTROY,
            EVENT_OBJECT_DESTROY,
            None,
            Some(destroyed),
            0,
            0,
            WINEVENT_OUTOFCONTEXT,
        );
        if events.is_invalid() || SetTimer(Some(hwnd), 1, 100, None) == 0 {
            return Err(windows::core::Error::from_thread());
        }
        let _ = ready.send(Ok(rx));
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        let _ = UnhookWinEvent(events);
        let _ = UnhookWindowsHookEx(keys);
        let _ = UnhookWindowsHookEx(pointer);
        let _ = WTSUnRegisterSessionNotification(hwnd);
        Ok(())
    }
}
