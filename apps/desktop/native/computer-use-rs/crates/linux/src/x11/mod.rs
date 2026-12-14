pub mod capture;
pub mod input;
mod picker;
mod takeover;

use crate::{
    apps::{self, Process},
    model::Features,
};
use driver_core::*;
use parking_lot::Mutex;
use std::{collections::HashMap, sync::Arc};
use x11rb::{
    connection::Connection,
    protocol::{
        Event, composite, damage, randr, res, shm,
        xproto::{self as x, ConnectionExt},
        xtest,
    },
    rust_connection::RustConnection,
};

x11rb::atom_manager! {
    pub Atoms: AtomCookies {
        _NET_CLIENT_LIST, _NET_CLIENT_LIST_STACKING, _NET_ACTIVE_WINDOW, _NET_WM_PID,
        _NET_WM_NAME, _NET_WM_STATE, _NET_WM_STATE_MODAL, _NET_WM_STATE_HIDDEN,
        WM_CLIENT_MACHINE, WM_DELETE_WINDOW, WM_PROTOCOLS,
    }
}

pub struct X {
    c: RustConnection,
    root: u32,
    atoms: Atoms,
    screen: usize,
}

impl X {
    fn connect() -> DriverResult<Self> {
        let (c, screen) = RustConnection::connect(None).map_err(DriverError::failed)?;
        let root = c.setup().roots[screen].root;
        let atoms = Atoms::new(&c)
            .map_err(DriverError::failed)?
            .reply()
            .map_err(DriverError::failed)?;
        Ok(Self {
            c,
            root,
            atoms,
            screen,
        })
    }
    fn prop(&self, id: u32, atom: impl Into<u32>) -> Option<x::GetPropertyReply> {
        self.c
            .get_property(false, id, atom.into(), x::AtomEnum::ANY, 0, 4096)
            .ok()?
            .reply()
            .ok()
    }
    fn numbers(&self, id: u32, atom: u32) -> Vec<u32> {
        self.prop(id, atom)
            .and_then(|p| Some(p.value32()?.collect()))
            .unwrap_or_default()
    }
    fn text(&self, id: u32, atom: impl Into<u32>) -> String {
        self.prop(id, atom)
            .map(|p| {
                String::from_utf8_lossy(&p.value)
                    .trim_end_matches('\0')
                    .to_string()
            })
            .unwrap_or_default()
    }
    fn active(&self) -> Option<u32> {
        self.numbers(self.root, self.atoms._NET_ACTIVE_WINDOW)
            .first()
            .copied()
            .filter(|w| *w > 1)
            .or_else(|| {
                self.c
                    .get_input_focus()
                    .ok()?
                    .reply()
                    .ok()
                    .map(|r| r.focus)
                    .filter(|w| *w > 1)
            })
    }
    fn frame(&self, id: u32) -> DriverResult<Rect> {
        let geom = self
            .c
            .get_geometry(id)
            .map_err(DriverError::failed)?
            .reply()
            .map_err(|_| DriverError::stale())?;
        let pos = self
            .c
            .translate_coordinates(id, self.root, 0, 0)
            .map_err(DriverError::failed)?
            .reply()
            .map_err(|_| DriverError::stale())?;
        Ok(Rect {
            x: pos.dst_x.into(),
            y: pos.dst_y.into(),
            width: geom.width.into(),
            height: geom.height.into(),
        })
    }
    fn monitors(&self) -> Vec<(String, Rect)> {
        if let Ok(cookie) = randr::get_monitors(&self.c, self.root, true)
            && let Ok(reply) = cookie.reply()
            && !reply.monitors.is_empty()
        {
            return reply
                .monitors
                .into_iter()
                .map(|m| {
                    let name = self
                        .c
                        .get_atom_name(m.name)
                        .ok()
                        .and_then(|c| c.reply().ok())
                        .map(|n| String::from_utf8_lossy(&n.name).into_owned())
                        .unwrap_or_else(|| m.name.to_string());
                    (
                        name,
                        Rect {
                            x: m.x.into(),
                            y: m.y.into(),
                            width: m.width.into(),
                            height: m.height.into(),
                        },
                    )
                })
                .collect();
        }
        self.frame(self.root)
            .map(|r| vec![("screen".into(), r)])
            .unwrap_or_default()
    }
    fn monitor(&self, name: &str) -> DriverResult<Rect> {
        self.monitors()
            .into_iter()
            .find(|m| m.0 == name)
            .map(|m| m.1)
            .ok_or_else(DriverError::stale)
    }
    fn pid(&self, id: u32) -> Option<u32> {
        let base = id & !self.c.setup().resource_id_mask;
        if base == 0 {
            return None;
        }
        let mask = res::ClientIdMask::LOCAL_CLIENT_PID;
        let ids = res::query_client_ids(&self.c, &[res::ClientIdSpec { client: base, mask }])
            .ok()?
            .reply()
            .ok()?
            .ids;
        let [owner] = ids.as_slice() else {
            return None;
        };
        let [pid] = owner.value.as_slice() else {
            return None;
        };
        (owner.spec.client == base
            && owner.spec.mask == mask
            && *pid > 0
            && *pid <= i32::MAX as u32)
            .then_some(*pid)
    }
    fn owner(&self, id: u32) -> Option<Process> {
        let pid = self.pid(id)?;
        let machine = self.text(id, self.atoms.WM_CLIENT_MACHINE);
        if !machine.is_empty() {
            let local = std::fs::read_to_string("/proc/sys/kernel/hostname").ok()?;
            if !machine
                .split('.')
                .next()?
                .eq_ignore_ascii_case(local.trim().split('.').next()?)
            {
                return None;
            }
        }
        if let Some(declared) = self.numbers(id, self.atoms._NET_WM_PID).first()
            && *declared != pid
        {
            return None;
        }
        Process::get(pid)
    }
    fn local(&self) -> bool {
        res::query_version(&self.c, 1, 2)
            .ok()
            .and_then(|c| c.reply().ok())
            .is_some_and(|r| (r.server_major, r.server_minor) >= (1, 2))
            && self.pid(self.c.setup().resource_id_base) == Some(std::process::id())
    }
}

#[derive(Clone, Copy, Default)]
pub struct Extensions {
    pub composite: bool,
    pub damage: bool,
    pub shm: bool,
    pub xtest: bool,
    pub local: bool,
}
impl Extensions {
    fn probe(x: &X) -> Self {
        let c = &x.c;
        Self {
            composite: composite::query_version(c, 0, 4)
                .ok()
                .and_then(|v| v.reply().ok())
                .is_some_and(|v| (v.major_version, v.minor_version) >= (0, 2)),
            damage: damage::query_version(c, 1, 1)
                .ok()
                .and_then(|v| v.reply().ok())
                .is_some(),
            shm: shm::query_version(c)
                .ok()
                .and_then(|v| v.reply().ok())
                .is_some_and(|v| (v.major_version, v.minor_version) >= (1, 2)),
            xtest: xtest::get_version(c, 2, 2)
                .ok()
                .and_then(|v| v.reply().ok())
                .is_some(),
            local: x.local(),
        }
    }
}

#[derive(Clone)]
pub struct Handle {
    pub xid: u32,
    pub owner: Process,
    win: NativeWindow,
}
impl Handle {
    fn verify(&self, x: &X) -> DriverResult<()> {
        if x.owner(self.xid).as_ref() != Some(&self.owner) {
            return Err(DriverError::stale());
        }
        Ok(())
    }
}
struct Catalog {
    x: X,
    windows: HashMap<u32, Handle>,
}
pub struct Desktop {
    catalog: Mutex<Catalog>,
    pub ext: Extensions,
    pub input: Mutex<input::Seat>,
    takeover: Option<tokio::task::JoinHandle<()>>,
}
impl Drop for Desktop {
    fn drop(&mut self) {
        if let Some(task) = &self.takeover {
            task.abort();
        }
    }
}
impl Desktop {
    pub fn probe(tx: tokio::sync::watch::Sender<DesktopSessionStatus>) -> DriverResult<Arc<Self>> {
        let x = X::connect()?;
        let ext = Extensions::probe(&x);
        Ok(Arc::new(Self {
            catalog: Mutex::new(Catalog {
                x,
                windows: HashMap::new(),
            }),
            ext,
            input: Mutex::default(),
            takeover: if ext.xtest {
                takeover::start(tx).ok()
            } else {
                None
            },
        }))
    }
    pub fn input_available(&self) -> bool {
        self.takeover
            .as_ref()
            .is_some_and(|task| !task.is_finished())
    }
    pub fn features(&self) -> Features {
        Features {
            display: true,
            window: self.ext.composite && self.ext.local,
            input: self.input_available(),
            ..Default::default()
        }
    }
    pub fn list(
        &self,
        app: Option<&DesktopAppIdentity>,
        opt: &WindowOptions,
    ) -> DriverResult<Vec<NativeWindow>> {
        let mut catalog = self.catalog.lock();
        let Catalog { x, windows } = &mut *catalog;
        if !self.ext.local {
            return Err(DriverError::unsupported());
        }
        while let Some(event) = x.c.poll_for_event().map_err(DriverError::failed)? {
            match event {
                Event::DestroyNotify(e) => {
                    windows.remove(&e.window);
                }
                Event::MapNotify(e) => {
                    if let Some(h) = windows.get_mut(&e.window) {
                        h.win.revision += 1;
                    }
                }
                Event::ConfigureNotify(e) => {
                    if let Some(h) = windows.get_mut(&e.window) {
                        h.win.revision += 1;
                    }
                }
                _ => {}
            }
        }
        let mut ids = x.numbers(x.root, x.atoms._NET_CLIENT_LIST_STACKING);
        if ids.is_empty() {
            ids = x.numbers(x.root, x.atoms._NET_CLIENT_LIST);
        }
        if ids.is_empty() {
            ids =
                x.c.query_tree(x.root)
                    .map_err(DriverError::failed)?
                    .reply()
                    .map_err(DriverError::failed)?
                    .children;
        }
        windows.retain(|id, _| ids.contains(id));
        let active = x.active();
        let mut apps = None;
        let mut out = Vec::new();
        for xid in ids.into_iter().rev() {
            if let Some(id) = &opt.window_id
                && windows
                    .get(&xid)
                    .is_none_or(|h| h.win.info.window_id != *id)
            {
                continue;
            }
            let Some(owner) = x.owner(xid) else {
                continue;
            };
            let Ok(frame) = x.frame(xid) else {
                continue;
            };
            let Some(attr) =
                x.c.get_window_attributes(xid)
                    .ok()
                    .and_then(|v| v.reply().ok())
            else {
                continue;
            };
            if attr.override_redirect || attr.class == x::WindowClass::INPUT_ONLY {
                continue;
            }
            let mut title = x.text(xid, x.atoms._NET_WM_NAME);
            if title.is_empty() {
                title = x.text(xid, x::AtomEnum::WM_NAME);
            }
            let title = title.chars().take(512).collect();
            let state = x.numbers(xid, x.atoms._NET_WM_STATE);
            let on_screen = attr.map_state == x::MapState::VIEWABLE;
            let minimized = !on_screen || state.contains(&x.atoms._NET_WM_STATE_HIDDEN);
            let modal = state.contains(&x.atoms._NET_WM_STATE_MODAL);
            let (window_id, identity, revision) = if let Some(h) =
                windows.get(&xid).filter(|h| h.owner == owner)
            {
                (
                    h.win.info.window_id.clone(),
                    h.win.identity.clone(),
                    h.win.revision
                        + u64::from(frame != h.win.info.frame || on_screen != h.win.info.on_screen),
                )
            } else {
                let class = x.text(xid, x::AtomEnum::WM_CLASS);
                let identity = owner.identity(
                    apps.get_or_insert_with(apps::scan),
                    class.rsplit('\0').next().unwrap_or_default(),
                );
                if !identity.valid() {
                    continue;
                }
                x.c.change_window_attributes(
                    xid,
                    &x::ChangeWindowAttributesAux::new().event_mask(x::EventMask::STRUCTURE_NOTIFY),
                )
                .map_err(DriverError::failed)?
                .ignore_error();
                (format!("win_{}", Uuid::new_v4()), identity, 1)
            };
            let info = WindowInfo {
                r#ref: window_id.clone(),
                window_id,
                title,
                frame,
                minimized,
                on_screen,
                focused: active == Some(xid),
                main: !modal,
                modal,
                current: false,
            };
            let win = NativeWindow {
                identity,
                info,
                revision,
            };
            windows.insert(
                xid,
                Handle {
                    xid,
                    owner,
                    win: win.clone(),
                },
            );
            if app.is_none_or(|a| a == &win.identity)
                && opt
                    .window_id
                    .as_ref()
                    .is_none_or(|id| id == &win.info.window_id)
            {
                out.push(win);
            }
        }
        x.c.flush().map_err(DriverError::failed)?;
        Ok(out)
    }
    pub fn handle(&self, w: &NativeWindow) -> DriverResult<Handle> {
        self.catalog
            .lock()
            .windows
            .values()
            .find(|h| {
                h.win.info.window_id == w.info.window_id
                    && h.win.identity == w.identity
                    && h.win.revision == w.revision
            })
            .cloned()
            .ok_or_else(DriverError::stale)
    }
    pub async fn pick(
        self: &Arc<Self>,
        mut status: tokio::sync::watch::Receiver<DesktopSessionStatus>,
    ) -> DriverResult<CaptureTarget> {
        if status.borrow_and_update().session != DesktopSessionState::Interactive {
            return Err(DriverError::stopped());
        }
        let desktop = self.clone();
        let (tx, rx) = tokio::sync::oneshot::channel();
        std::thread::spawn(move || {
            let result = picker::pick(&desktop, || tx.is_closed());
            let _ = tx.send(result);
        });
        tokio::select! {
            _=status.changed()=>Err(DriverError::stopped()),
            r=rx=>r.map_err(DriverError::failed)?
        }
    }
}

#[cfg(test)]
mod tests;
