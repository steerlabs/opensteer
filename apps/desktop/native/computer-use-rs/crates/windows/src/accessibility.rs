//! UIA interfaces never cross apartments. A timed-out provider cannot block
//! the IPC loop, Stop, capture shutdown or held-input cleanup.
use crate::{Com, discovery::Stamp, session};
use driver_core::*;
use std::{collections::VecDeque, sync::mpsc, time::Duration};
use tokio::sync::oneshot;
use windows::{
    Win32::{System::Com::*, UI::Accessibility::*},
    core::{BSTR, Interface},
};

pub struct Tree {
    pub text: String,
    pub count: usize,
    pub truncated: bool,
}
struct Saved {
    stamp: Stamp,
    id: String,
    elements: Vec<IUIAutomationElement>,
}
struct Worker {
    uia: IUIAutomation,
    cache: IUIAutomationCacheRequest,
    walker: IUIAutomationTreeWalker,
    saved: VecDeque<Saved>,
}
type Job = Box<dyn FnOnce(&mut Worker) + Send>;
pub struct Accessibility(mpsc::SyncSender<Job>);
impl Accessibility {
    pub fn new() -> std::io::Result<Self> {
        let (tx, rx) = mpsc::sync_channel::<Job>(8);
        let (ready, wait) = mpsc::sync_channel(1);
        std::thread::Builder::new()
            .name("windows-uia".into())
            .spawn(move || {
                let Ok(_com) = Com::enter() else { return };
                match Worker::new() {
                    Ok(mut worker) => {
                        let _ = ready.send(Ok(()));
                        while let Ok(job) = rx.recv() {
                            job(&mut worker)
                        }
                    }
                    Err(e) => {
                        let _ = ready.send(Err(std::io::Error::other(e)));
                    }
                }
            })?;
        wait.recv_timeout(Duration::from_secs(5))
            .map_err(std::io::Error::other)??;
        Ok(Self(tx))
    }
    async fn execute<T: Send + 'static>(
        &self,
        timeout: Duration,
        f: impl FnOnce(&mut Worker) -> DriverResult<T> + Send + 'static,
    ) -> DriverResult<T> {
        let (tx, rx) = oneshot::channel();
        self.0
            .try_send(Box::new(move |w| {
                if !tx.is_closed() {
                    let _ = tx.send(f(w));
                }
            }))
            .map_err(|_| DriverError::new(ErrorCode::Busy, "Accessibility is busy."))?;
        tokio::time::timeout(timeout, rx)
            .await
            .map_err(|_| {
                DriverError::new(
                    ErrorCode::OutcomeUnknown,
                    "The app did not confirm the operation.",
                )
            })?
            .map_err(DriverError::failed)?
    }
    pub async fn tree(
        &self,
        stamp: Stamp,
        geometry: Geometry,
        snapshot: String,
        budget: WalkBudget,
    ) -> DriverResult<Tree> {
        let stop = budget.stop.clone();
        let timeout = budget.remaining() + Duration::from_millis(100);
        let walk = self.execute(timeout, move |w| w.walk(stamp, &geometry, snapshot, budget));
        tokio::select! {
            _ = stop.cancelled() => Err(DriverError::stopped()),
            result = walk => match result {
                Err(e) if e.code == ErrorCode::OutcomeUnknown =>
                    Ok(Tree { text: String::new(), count: 0, truncated: true }),
                other => other,
            }
        }
    }
    pub async fn action(
        &self,
        stamp: Stamp,
        element: Element<'_>,
        action: &Action,
        permit: &InputPermit,
    ) -> DriverResult<Option<Point>> {
        let id = element.snapshot.to_owned();
        let index = element.index;
        let action = action.clone();
        let permit = permit.clone();
        self.execute(Duration::from_secs(2), move |w| {
            let e = w
                .saved
                .iter()
                .find(|s| s.id == id && s.stamp == stamp)
                .and_then(|s| s.elements.get(index))
                .ok_or_else(DriverError::stale)?;
            perform(stamp, e, &action, &permit)
        })
        .await
    }
}
impl Worker {
    fn new() -> windows::core::Result<Self> {
        unsafe {
            let uia: IUIAutomation = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)?;
            let limits: IUIAutomation2 = uia.cast()?;
            limits.SetConnectionTimeout(500)?;
            limits.SetTransactionTimeout(500)?;
            let cache = uia.CreateCacheRequest()?;
            cache.SetTreeScope(TreeScope_Element)?;
            for prop in [
                UIA_NamePropertyId,
                UIA_LocalizedControlTypePropertyId,
                UIA_BoundingRectanglePropertyId,
                UIA_HasKeyboardFocusPropertyId,
                UIA_IsPasswordPropertyId,
                UIA_IsEnabledPropertyId,
                UIA_IsOffscreenPropertyId,
            ] {
                cache.AddProperty(prop)?
            }
            let walker = uia.ControlViewWalker()?;
            Ok(Self {
                uia,
                cache,
                walker,
                saved: VecDeque::new(),
            })
        }
    }
    fn walk(
        &mut self,
        stamp: Stamp,
        g: &Geometry,
        id: String,
        mut budget: WalkBudget,
    ) -> DriverResult<Tree> {
        stamp.check(false)?;
        let root = unsafe {
            self.uia
                .ElementFromHandleBuildCache(stamp.hwnd(), &self.cache)
        }
        .map_err(DriverError::failed)?;
        let mut text = String::new();
        let mut elements = vec![];
        let mut stack = vec![(root, 0usize)];
        let mut truncated = false;
        while let Some((element, depth)) = stack.pop() {
            if budget.exhausted() {
                truncated = true;
                break;
            }
            let index = elements.len();
            let line = describe(&element, g, index, depth);
            if !budget.admit(&line) {
                truncated = true;
                break;
            }
            text.push_str(&line);
            unsafe {
                if depth != 0
                    && !budget.exhausted()
                    && let Ok(next) = self
                        .walker
                        .GetNextSiblingElementBuildCache(&element, &self.cache)
                {
                    stack.push((next, depth))
                }
                if !budget.exhausted()
                    && let Ok(child) = self
                        .walker
                        .GetFirstChildElementBuildCache(&element, &self.cache)
                {
                    stack.push((child, depth + 1))
                }
            }
            elements.push(element);
            if budget.exhausted() {
                truncated = true;
                break;
            }
        }
        if truncated && text.len() + 12 <= MAX_TREE_BYTES {
            text.push_str("[truncated]\n")
        }
        let count = elements.len();
        self.saved.retain(|s| s.stamp != stamp);
        if self.saved.len() >= 16 {
            self.saved.pop_front();
        }
        self.saved.push_back(Saved {
            stamp,
            id,
            elements,
        });
        Ok(Tree {
            text,
            count,
            truncated,
        })
    }
}
fn describe(e: &IUIAutomationElement, g: &Geometry, index: usize, depth: usize) -> String {
    unsafe {
        let role = e
            .CachedLocalizedControlType()
            .unwrap_or_default()
            .to_string();
        let focused = e.CachedHasKeyboardFocus().is_ok_and(|b| b.as_bool());
        let private = e.CachedIsPassword().map_or(true, |b| b.as_bool());
        let mut name = if private {
            String::new()
        } else {
            e.CachedName().unwrap_or_default().to_string()
        };
        if !private
            && focused
            && name.is_empty()
            && let Ok(pattern) =
                e.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
            && let Ok(s) = pattern.DocumentRange().and_then(|r| r.GetText(512))
        {
            name = s.to_string()
        }
        let r = e.CachedBoundingRectangle().unwrap_or_default();
        let p = g.pixel(Point {
            x: r.left as f64,
            y: r.top as f64,
        });
        let flags = [
            (focused, " focused"),
            (private, " protected"),
            (e.CachedIsEnabled().is_ok_and(|v| !v.as_bool()), " disabled"),
            (
                e.CachedIsOffscreen().is_ok_and(|v| v.as_bool()),
                " offscreen",
            ),
        ]
        .into_iter()
        .filter(|v| v.0)
        .map(|v| v.1)
        .collect::<String>();
        let name = name.chars().take(512).collect::<String>();
        format!(
            "{}[{index}] {} {name:?} ({:.0},{:.0} {:.0}×{:.0}){flags}\n",
            "  ".repeat(depth.min(16)),
            role.replace(['\r', '\n'], " "),
            p.x,
            p.y,
            (r.right as f64 - r.left as f64) / g.scale,
            (r.bottom as f64 - r.top as f64) / g.scale
        )
    }
}
fn perform(
    stamp: Stamp,
    e: &IUIAutomationElement,
    a: &Action,
    permit: &InputPermit,
) -> DriverResult<Option<Point>> {
    let guard = || {
        permit.check()?;
        stamp.check(true)?;
        if !session::interactive() {
            return Err(DriverError::stopped());
        }
        Ok(())
    };
    let delivered = |r: windows::core::Result<()>| {
        r.map_err(|_| {
            DriverError::new(
                ErrorCode::OutcomeUnknown,
                "The app did not confirm the action.",
            )
        })
    };
    guard()?;
    unsafe {
        if e.CurrentProcessId().map_err(|_| DriverError::stale())? as u32 != stamp.pid {
            return Err(DriverError::stale());
        }
        match a {
            Action::Click {
                button: Button::Left,
                count: 1,
                ..
            } => {
                if let Ok(p) =
                    e.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                {
                    guard()?;
                    delivered(p.Invoke())?;
                    return Ok(None);
                }
                if let Ok(p) =
                    e.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
                {
                    guard()?;
                    delivered(p.Toggle())?;
                    return Ok(None);
                }
                if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                    UIA_SelectionItemPatternId,
                ) {
                    guard()?;
                    delivered(p.Select())?;
                    return Ok(None);
                }
                if let Ok(p) = e.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                    UIA_ExpandCollapsePatternId,
                ) {
                    let collapsed = p
                        .CurrentExpandCollapseState()
                        .map_err(DriverError::failed)?
                        == ExpandCollapseState_Collapsed;
                    guard()?;
                    delivered(if collapsed { p.Expand() } else { p.Collapse() })?;
                    return Ok(None);
                }
            }
            Action::SetValue { value, .. } => {
                if e.CurrentIsPassword().map_or(true, |v| v.as_bool()) {
                    return Err(DriverError::unsupported());
                }
                if let Ok(p) =
                    e.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                {
                    guard()?;
                    delivered(p.SetValue(&BSTR::from(value.as_str())))?;
                    return Ok(None);
                }
                if let Ok(p) =
                    e.GetCurrentPatternAs::<IUIAutomationRangeValuePattern>(UIA_RangeValuePatternId)
                {
                    let n = value
                        .parse::<f64>()
                        .ok()
                        .filter(|n| n.is_finite())
                        .ok_or_else(|| DriverError::failed("Expected a numeric value."))?;
                    guard()?;
                    delivered(p.SetValue(n))?;
                    return Ok(None);
                }
                return Err(DriverError::unsupported());
            }
            Action::Scroll {
                amount, direction, ..
            } => {
                if let Ok(p) =
                    e.GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)
                {
                    let step = if matches!(direction, Direction::Up | Direction::Left) {
                        ScrollAmount_SmallDecrement
                    } else {
                        ScrollAmount_SmallIncrement
                    };
                    let (x, y) = if matches!(direction, Direction::Left | Direction::Right) {
                        (step, ScrollAmount_NoAmount)
                    } else {
                        (ScrollAmount_NoAmount, step)
                    };
                    for i in 0..*amount {
                        guard().map_err(|e| {
                            if i == 0 {
                                e
                            } else {
                                DriverError::new(
                                    ErrorCode::OutcomeUnknown,
                                    "The app confirmed only part of the scroll.",
                                )
                            }
                        })?;
                        delivered(p.Scroll(x, y))?
                    }
                    return Ok(None);
                }
            }
            Action::Type {
                text: Text::Login { .. },
                ..
            } => return Err(DriverError::unsupported()),
            _ => {}
        }
        if e.CurrentIsOffscreen().is_ok_and(|v| v.as_bool())
            && let Ok(p) =
                e.GetCurrentPatternAs::<IUIAutomationScrollItemPattern>(UIA_ScrollItemPatternId)
        {
            guard()?;
            delivered(p.ScrollIntoView())?
        }
        let r = e
            .CurrentBoundingRectangle()
            .map_err(|_| DriverError::stale())?;
        if r.right <= r.left || r.bottom <= r.top {
            return Err(DriverError::stale());
        }
        Ok(Some(Point {
            x: (r.left as f64 + r.right as f64) * 0.5,
            y: (r.top as f64 + r.bottom as f64) * 0.5,
        }))
    }
}
