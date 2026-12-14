mod eis;
mod pipewire;
mod portal;
use crate::{
    input::Op,
    media::Capture,
    model::{Features, PortalState, Region},
};
use driver_core::*;
use parking_lot::Mutex;
pub use portal::probe;
use std::sync::Arc;
use tokio::sync::watch;

pub fn remedy(code: PermissionRemedyCode, requestable: bool) -> PermissionRemedy {
    use PermissionRemedyCode::*;
    let (blocks, detail) = match code {
        LinuxAtspiDisabled => (
            vec![Block::Tree],
            "Wayland requires AT-SPI to list app windows and read their accessibility trees. Enable desktop accessibility and start the AT-SPI2 registry on your session bus.",
        ),
        LinuxPortalScreencast => (
            vec![Block::Capture],
            "Choose a window or monitor in the desktop screen sharing dialog.",
        ),
        LinuxPortalRemoteDesktop if requestable => (
            vec![Block::Input],
            "Allow keyboard and pointer control in the desktop remote control dialog.",
        ),
        LinuxPortalRemoteDesktop => (
            vec![Block::Input],
            "This session is view-only. Remote control needs a RemoteDesktop v2 portal with keyboard, pointer and EIS support.",
        ),
        _ => (
            vec![Block::Capture, Block::Input],
            "Start PipeWire and a desktop portal with ScreenCast support in your graphical session.",
        ),
    };
    PermissionRemedy {
        code,
        blocks,
        requestable,
        detail: detail.into(),
        settings_uri: None,
    }
}
struct Grant {
    target: CaptureTarget,
    frames: pipewire::Frames,
    input: Option<eis::Input>,
    stop: CancellationToken,
    region: Region,
}
impl Drop for Grant {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}
#[derive(Default)]
pub struct Desktop {
    grant: Mutex<Option<Arc<Grant>>>,
    // Application-scoped tokens are single-use and never written to disk.
    tokens: Mutex<[Option<String>; 2]>,
    prompts: tokio::sync::Mutex<()>,
}
impl Desktop {
    fn current(&self) -> Option<Arc<Grant>> {
        self.grant
            .lock()
            .as_ref()
            .filter(|g| !g.stop.is_cancelled())
            .cloned()
    }
    fn state(f: Features, grant: Option<&Grant>) -> PortalState {
        PortalState::from_grant(
            f,
            grant.is_some(),
            grant.and_then(|g| g.input.as_ref()?.rect()).is_some(),
        )
    }
    pub fn remedies(&self, f: Features) -> Vec<PermissionRemedy> {
        use PermissionRemedyCode::*;
        let state = Self::state(f, self.current().as_deref());
        let mut out = match state {
            PortalState::Unavailable => vec![remedy(LinuxPortalUnavailable, false)],
            PortalState::Picker => vec![
                remedy(LinuxPortalScreencast, true),
                remedy(LinuxPortalRemoteDesktop, f.input),
            ],
            PortalState::View => vec![remedy(LinuxPortalRemoteDesktop, f.input)],
            PortalState::Control => vec![],
        };
        if !f.tree {
            out.push(remedy(LinuxAtspiDisabled, false));
        }
        out
    }
    pub async fn request(
        &self,
        features: Features,
        control: bool,
        mut status: watch::Receiver<DesktopSessionStatus>,
        input_status: watch::Sender<DesktopSessionStatus>,
    ) -> DriverResult<CaptureTarget> {
        let _prompt = self.prompts.lock().await;
        if status.borrow_and_update().session != DesktopSessionState::Interactive {
            return Err(DriverError::stopped());
        }
        if let Some(g) = self.current()
            && Self::state(features, Some(&g)).reusable(control)
        {
            return Ok(g.target.clone());
        }
        if !features.window && !features.display {
            return Err(DriverError::permission(remedy(
                PermissionRemedyCode::LinuxPortalUnavailable,
                false,
            )));
        }
        if control && !features.input {
            return Err(DriverError::permission(remedy(
                PermissionRemedyCode::LinuxPortalRemoteDesktop,
                false,
            )));
        }
        let slot = usize::from(control);
        let restore = self.tokens.lock()[slot].take();
        let watch = status.clone();
        let (grant, token) = tokio::select! {
            _=status.changed()=>return Err(DriverError::stopped()),
            result=portal::open(features,control,restore,watch,input_status)=>result?,
        };
        self.tokens.lock()[slot] = token;
        let target = grant.target.clone();
        *self.grant.lock() = Some(Arc::new(grant));
        Ok(target)
    }
    pub fn capture(&self, target: &CaptureTarget) -> DriverResult<Box<dyn Capture>> {
        let g = self.current().ok_or_else(|| {
            DriverError::permission(remedy(PermissionRemedyCode::LinuxPortalScreencast, true))
        })?;
        if target.window_id() != g.target.window_id() {
            return Err(DriverError::new(
                ErrorCode::AppNotAllowed,
                "The portal cannot verify that this stream belongs to the bound app window.",
            ));
        }
        Ok(Box::new(pipewire::Reader(g.frames.clone(), g.stop.clone())))
    }
    pub fn check_window(&self, w: &NativeWindow) -> DriverResult<()> {
        let g = self.current().ok_or_else(|| {
            DriverError::permission(remedy(PermissionRemedyCode::LinuxPortalRemoteDesktop, true))
        })?;
        if g.input.as_ref().and_then(eis::Input::rect).is_none() {
            return Err(DriverError::permission(remedy(
                PermissionRemedyCode::LinuxPortalRemoteDesktop,
                true,
            )));
        }
        let r = g.region.rect;
        let f = w.info.frame;
        if !w.info.focused
            || !w.info.on_screen
            || !r.contains(Point { x: f.x, y: f.y })
            || f.x + f.width > r.x + r.width
            || f.y + f.height > r.y + r.height
        {
            return Err(DriverError::new(
                ErrorCode::OwnerInControl,
                "Focus the target window on the shared monitor.",
            ));
        }
        Ok(())
    }
    pub async fn deliver(
        &self,
        target: &CaptureTarget,
        rect: Rect,
        mut ops: Vec<Op>,
        permit: &InputPermit,
        stream: Option<String>,
    ) -> DriverResult<()> {
        let missing = || {
            DriverError::permission(remedy(PermissionRemedyCode::LinuxPortalRemoteDesktop, true))
        };
        let g = self.current().ok_or_else(missing)?;
        let input = g.input.as_ref().ok_or_else(missing)?;
        let area = input.rect().ok_or_else(missing)?;
        let source = match target {
            CaptureTarget::Window(w) => {
                self.check_window(w)?;
                g.region.rect
            }
            CaptureTarget::Display { .. } if target.window_id() == g.target.window_id() => {
                if g.frames.borrow().as_ref().is_none_or(|p| p.rect != rect) {
                    return Err(DriverError::stale());
                }
                rect
            }
            _ => return Err(DriverError::stale()),
        };
        for op in &mut ops {
            if let Op::Move(point) = op {
                *point = crate::model::point(
                    area,
                    (point.x - source.x) / source.width,
                    (point.y - source.y) / source.height,
                )?;
            }
        }
        permit.check()?;
        input.submit(ops, Some(permit.clone()), stream).await
    }
    pub async fn reset(&self, id: Option<&str>) -> DriverResult<()> {
        if let Some(g) = self.current()
            && let Some(input) = &g.input
        {
            input.submit(vec![], None, id.map(str::to_owned)).await?;
        }
        Ok(())
    }
}
