//! Bind accessibility objects to the unique bus owner and the selected
//! toplevel. Indices refer to the observed object, never a fresh traversal.
use crate::{
    apps::{App, Process},
    input::unknown,
};
use atspi::{CoordType, Interface, ObjectRefOwned, State, proxy::accessible::AccessibleProxy};
use driver_core::*;
use parking_lot::Mutex;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    time::Duration,
};
use tokio::time::timeout;
use zbus::{Connection, Proxy, proxy::CacheProperties};

const ROOT: &str = "/org/a11y/atspi/accessible/root";
const REGISTRY: &str = "org.a11y.atspi.Registry";
type Object = ObjectRefOwned;
fn stale<T>(_: T) -> DriverError {
    DriverError::stale()
}

async fn bus() -> zbus::Result<Connection> {
    let session = Connection::session().await?;
    let address: String = Proxy::new(&session, "org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus")
        .await?
        .call("GetAddress", &())
        .await?;
    zbus::connection::Builder::address(address.as_str())?
        .build()
        .await
}
async fn roots(bus: &Connection) -> zbus::Result<Vec<Object>> {
    AccessibleProxy::builder(bus)
        .destination(REGISTRY)?
        .path(ROOT)?
        .cache_properties(CacheProperties::No)
        .build()
        .await?
        .get_children()
        .await
}
pub async fn probe() -> bool {
    matches!(
        timeout(Duration::from_millis(1200), async {
            roots(&bus().await?).await
        })
        .await,
        Ok(Ok(_))
    )
}
async fn accessible<'a>(bus: &'a Connection, obj: &'a Object) -> DriverResult<AccessibleProxy<'a>> {
    AccessibleProxy::builder(bus)
        .destination(obj.name_as_str().ok_or_else(DriverError::stale)?)
        .map_err(stale)?
        .path(obj.path_as_str())
        .map_err(stale)?
        .cache_properties(CacheProperties::No)
        .build()
        .await
        .map_err(stale)
}
async fn interface<'a>(
    bus: &'a Connection,
    obj: &'a Object,
    name: &str,
) -> DriverResult<Proxy<'a>> {
    zbus::proxy::Builder::<Proxy>::new(bus)
        .destination(obj.name_as_str().ok_or_else(DriverError::stale)?)
        .map_err(stale)?
        .path(obj.path_as_str())
        .map_err(stale)?
        .interface(format!("org.a11y.atspi.{name}"))
        .map_err(stale)?
        .cache_properties(CacheProperties::No)
        .build()
        .await
        .map_err(stale)
}
async fn bounds(bus: &Connection, obj: &Object) -> Option<Rect> {
    let (x, y, w, h): (i32, i32, i32, i32) = interface(bus, obj, "Component")
        .await
        .ok()?
        .call("GetExtents", &(CoordType::Screen,))
        .await
        .ok()?;
    (w > 0 && h > 0 && x.unsigned_abs() <= 1_000_000 && y.unsigned_abs() <= 1_000_000).then_some(
        Rect {
            x: x.into(),
            y: y.into(),
            width: w.into(),
            height: h.into(),
        },
    )
}
async fn pid(bus: &Connection, obj: &Object) -> Option<u32> {
    zbus::fdo::DBusProxy::new(bus)
        .await
        .ok()?
        .get_connection_unix_process_id(obj.name()?.clone().into())
        .await
        .ok()
}
async fn tops(bus: &Connection, wanted: Option<u32>) -> DriverResult<Vec<(u32, Object)>> {
    let mut out = vec![];
    for app in roots(bus)
        .await
        .map_err(DriverError::failed)?
        .into_iter()
        .take(256)
    {
        let Some(pid) = pid(bus, &app).await else {
            continue;
        };
        if wanted.is_some_and(|p| p != pid) {
            continue;
        }
        let Ok(a) = accessible(bus, &app).await else {
            continue;
        };
        let Ok(Ok(children)) = timeout(Duration::from_millis(160), a.get_children()).await else {
            continue;
        };
        for child in children.into_iter().take(64) {
            if child.name() == app.name() {
                out.push((pid, child));
            }
        }
    }
    Ok(out)
}

#[derive(Default)]
pub struct Access {
    snapshots: Mutex<VecDeque<Snapshot>>,
    windows: Mutex<HashMap<String, (NativeWindow, Process, Object)>>,
}
struct Snapshot {
    id: String,
    window: String,
    revision: u64,
    pid: u32,
    root: Object,
    nodes: Vec<Node>,
}
#[derive(Clone)]
struct Node {
    obj: Object,
    name: String,
    role: String,
    rect: Option<Rect>,
}
#[derive(Default)]
pub struct Tree {
    pub text: String,
    pub count: usize,
    pub truncated: bool,
}

impl Access {
    // Wayland deliberately does not expose a global XID list. Only return
    // accessible applications whose bus peer owns the installed executable.
    pub async fn windows(
        &self,
        apps: &[App],
        filter: Option<&DesktopAppIdentity>,
        opt: WindowOptions,
    ) -> DriverResult<Vec<NativeWindow>> {
        timeout(Duration::from_secs(2), async {
            let bus = bus().await.map_err(DriverError::failed)?;
            let mut result = vec![];
            for (pid, obj) in tops(&bus, None).await? {
                let Some(process) = Process::get(pid) else {
                    continue;
                };
                let identity = process.identity(apps, "");
                if !identity.valid() || filter.is_some_and(|a| *a != identity) {
                    continue;
                }
                let Ok(proxy) = accessible(&bus, &obj).await else {
                    continue;
                };
                let (Ok(title), Ok(state), Some(frame)) =
                    tokio::join!(proxy.name(), proxy.get_state(), bounds(&bus, &obj))
                else {
                    continue;
                };
                let key = format!(
                    "{}:{}",
                    obj.name_as_str().unwrap_or_default(),
                    obj.path_as_str()
                );
                let mut windows = self.windows.lock();
                let (window_id, revision) = windows
                    .get(&key)
                    .filter(|(_, p, _)| *p == process)
                    .map(|(w, _, _)| {
                        (
                            w.info.window_id.clone(),
                            w.revision + u64::from(w.info.frame != frame),
                        )
                    })
                    .unwrap_or_else(|| (format!("win_{}", Uuid::new_v4()), 1));
                let info = WindowInfo {
                    r#ref: window_id.clone(),
                    window_id,
                    title: title.chars().take(512).collect(),
                    minimized: state.contains(State::Iconified),
                    on_screen: state.contains(State::Showing),
                    focused: state.contains(State::Active),
                    main: true,
                    modal: state.contains(State::Modal),
                    current: false,
                    frame,
                };
                let win = NativeWindow {
                    identity,
                    info,
                    revision,
                };
                if windows.len() >= 512 && !windows.contains_key(&key) {
                    windows.clear();
                }
                windows.insert(key, (win.clone(), process, obj));
                if opt
                    .window_id
                    .as_ref()
                    .is_none_or(|s| s == &win.info.window_id)
                {
                    result.push(win);
                }
            }
            Ok(result)
        })
        .await
        .map_err(|_| DriverError::failed("Accessibility enumeration timed out."))?
    }
    pub async fn walk(
        &self,
        w: &NativeWindow,
        pid: Option<u32>,
        id: String,
        g: &Geometry,
        mut budget: WalkBudget,
    ) -> DriverResult<Tree> {
        let mut tree = Tree::default();
        let stop = budget.stop.clone();
        let remaining = budget.remaining();
        let mut snapshot = None;
        let work = async {
            let bus = bus().await.ok()?;
            let (pid, root) = if let Some(p) = pid {
                let mut candidates = Vec::new();
                for (_, obj) in tops(&bus, Some(p)).await.ok()? {
                    let proxy = accessible(&bus, &obj).await.ok()?;
                    if proxy
                        .name()
                        .await
                        .ok()?
                        .chars()
                        .take(512)
                        .eq(w.info.title.chars())
                    {
                        candidates.push(obj);
                    }
                }
                if candidates.len() != 1 {
                    return None;
                }
                (p, candidates.pop()?)
            } else {
                let windows = self.windows.lock();
                let (_, p, obj) = windows
                    .values()
                    .find(|(v, _, _)| v.info.window_id == w.info.window_id)?;
                (p.pid, obj.clone())
            };
            let mut stack = vec![(root.clone(), 0usize)];
            let mut visited = HashSet::new();
            let snap = snapshot.insert(Snapshot {
                id,
                window: w.info.window_id.clone(),
                revision: w.revision,
                pid,
                root: root.clone(),
                nodes: vec![],
            });
            while let Some((obj, depth)) = stack.pop() {
                if budget.exhausted() {
                    tree.truncated = true;
                    break;
                }
                if obj.name() != root.name() || !visited.insert(obj.path_as_str().to_string()) {
                    continue;
                }
                let Ok(proxy) = accessible(&bus, &obj).await else {
                    continue;
                };
                let Ok((Ok(name), Ok(role), Ok(state), children, rect)) =
                    timeout(Duration::from_millis(220), async {
                        tokio::join!(
                            proxy.name(),
                            proxy.get_role_name(),
                            proxy.get_state(),
                            proxy.get_children(),
                            bounds(&bus, &obj)
                        )
                    })
                    .await
                else {
                    tree.truncated = true;
                    continue;
                };
                if state.contains(State::Defunct) {
                    continue;
                }
                let name: String = name.chars().take(256).collect();
                let role: String = role.chars().take(64).collect();
                let frame = rect
                    .map(|r| {
                        let p = g.pixel(Point { x: r.x, y: r.y });
                        format!(
                            " [{:.0},{:.0},{:.0},{:.0}]",
                            p.x,
                            p.y,
                            r.width / g.scale,
                            r.height / g.scale
                        )
                    })
                    .unwrap_or_default();
                let flags = if state.contains(State::Focused) {
                    " focused"
                } else if state.contains(State::Selected) {
                    " selected"
                } else {
                    ""
                };
                let line = format!(
                    "{}[{}] {} {:?}{}{}\n",
                    "  ".repeat(depth.min(12)),
                    tree.count,
                    role,
                    name,
                    flags,
                    frame
                );
                if tree.text.len() + line.len() + 16 > MAX_TREE_BYTES || !budget.admit(&line) {
                    tree.truncated = true;
                    break;
                }
                tree.text.push_str(&line);
                snap.nodes.push(Node {
                    obj,
                    name,
                    role,
                    rect,
                });
                tree.count += 1;
                if let Ok(children) = children {
                    let available = MAX_ELEMENTS.saturating_sub(tree.count + stack.len());
                    tree.truncated |= children.len() > available;
                    stack.extend(
                        children
                            .into_iter()
                            .take(available)
                            .rev()
                            .map(|c| (c, depth + 1)),
                    );
                }
            }
            Some(())
        };
        tokio::select! {
            biased;
            _=stop.cancelled()=>return Err(DriverError::stopped()),
            result=timeout(remaining,work)=>if result.is_err(){tree.truncated=true;}
        }
        if tree.truncated {
            tree.text.push_str("[truncated]\n");
        }
        if let Some(snap) = snapshot {
            let mut snapshots = self.snapshots.lock();
            if snapshots.len() >= 64 {
                snapshots.pop_front();
            }
            snapshots.push_back(snap);
        }
        Ok(tree)
    }
    pub async fn perform(
        &self,
        w: &NativeWindow,
        e: Element<'_>,
        action: &Action,
        permit: &InputPermit,
    ) -> DriverResult<Option<Point>> {
        permit.check()?;
        let (node, owner, root) = {
            let snapshots = self.snapshots.lock();
            let s = snapshots
                .iter()
                .find(|s| {
                    s.id == e.snapshot && s.window == w.info.window_id && s.revision == w.revision
                })
                .ok_or_else(DriverError::stale)?;
            (
                s.nodes
                    .get(e.index)
                    .cloned()
                    .ok_or_else(DriverError::stale)?,
                s.pid,
                s.root.clone(),
            )
        };
        let bus = bus().await.map_err(stale)?;
        if pid(&bus, &node.obj).await != Some(owner) {
            return Err(DriverError::stale());
        }
        let p = accessible(&bus, &node.obj).await?;
        if !p
            .name()
            .await
            .map_err(stale)?
            .chars()
            .take(256)
            .eq(node.name.chars())
            || p.get_role_name().await.map_err(stale)? != node.role
        {
            return Err(DriverError::stale());
        }
        let mut ancestor = node.obj.clone();
        for _ in 0..64 {
            if ancestor == root {
                break;
            }
            ancestor = accessible(&bus, &ancestor)
                .await?
                .parent()
                .await
                .map_err(stale)?;
            if ancestor.name() != root.name() {
                return Err(DriverError::stale());
            }
        }
        if ancestor != root {
            return Err(DriverError::stale());
        }
        let interfaces = p.get_interfaces().await.map_err(stale)?;
        let proxy = |name| interface(&bus, &node.obj, name);
        let delivered = match action {
            Action::Click {
                button: Button::Left,
                count: 1,
                ..
            } if interfaces.contains(Interface::Action) => {
                let a = proxy("Action").await?;
                let n: i32 = a.get_property("NActions").await.map_err(stale)?;
                if n < 1 {
                    return physical(&bus, &node).await;
                }
                permit.check()?;
                a.call("DoAction", &(0i32,)).await
            }
            Action::Click {
                button: Button::Left,
                count: 1,
                ..
            } if p
                .get_state()
                .await
                .map_err(stale)?
                .contains(State::Selectable) =>
            {
                let parent = p.parent().await.map_err(stale)?;
                if parent.name() != root.name()
                    || !accessible(&bus, &parent)
                        .await?
                        .get_interfaces()
                        .await
                        .map_err(stale)?
                        .contains(Interface::Selection)
                {
                    return physical(&bus, &node).await;
                }
                let parent = interface(&bus, &parent, "Selection").await?;
                let index = p.get_index_in_parent().await.map_err(stale)?;
                let selection = parent;
                permit.check()?;
                selection.call("SelectChild", &(index,)).await
            }
            Action::Click {
                button: Button::Left,
                count: 1,
                ..
            } if interfaces.contains(Interface::Component)
                && interfaces.contains(Interface::EditableText) =>
            {
                let component = proxy("Component").await?;
                permit.check()?;
                component.call("GrabFocus", &()).await
            }
            Action::SetValue { value, .. } if interfaces.contains(Interface::EditableText) => {
                let edit = proxy("EditableText").await?;
                permit.check()?;
                edit.call("SetTextContents", &(value,)).await
            }
            Action::SetValue { value, .. } if interfaces.contains(Interface::Value) => {
                let v = value
                    .parse::<f64>()
                    .ok()
                    .filter(|v| v.is_finite())
                    .ok_or_else(DriverError::unsupported)?;
                let value = proxy("Value").await?;
                permit.check()?;
                value
                    .set_property("CurrentValue", v)
                    .await
                    .map_err(|_| unknown())?;
                return Ok(None);
            }
            Action::Type {
                text: Text::Plain(s),
                ..
            } if interfaces.contains(Interface::EditableText) => {
                let edit = proxy("EditableText").await?;
                let offset: i32 = proxy("Text")
                    .await?
                    .get_property("CaretOffset")
                    .await
                    .map_err(stale)?;
                if offset < 0 {
                    return physical(&bus, &node).await;
                }
                permit.check()?;
                edit.call("InsertText", &(offset, s, s.chars().count() as i32))
                    .await
            }
            _ => return physical(&bus, &node).await,
        };
        match delivered {
            Ok(true) => Ok(None),
            Ok(false) => Err(DriverError::failed(
                "The accessible control declined the action.",
            )),
            Err(_) => Err(unknown()),
        }
    }
}

async fn physical(bus: &Connection, node: &Node) -> DriverResult<Option<Point>> {
    let r = bounds(bus, &node.obj)
        .await
        .ok_or_else(DriverError::unsupported)?;
    if Some(r) != node.rect {
        return Err(DriverError::stale());
    }
    Ok(Some(Point {
        x: r.x + r.width / 2.,
        y: r.y + r.height / 2.,
    }))
}
