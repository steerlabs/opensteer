//! reis' event converter is thread-local. Keep it and the negotiated devices
//! on one executor and acknowledge a batch only after ei_connection.sync.
use crate::{
    input::{Held, Keymap, Op, unknown},
    model::Region,
    session,
};
use driver_core::*;
use futures_util::StreamExt;
use reis::{
    PendingRequestResult, ei,
    event::{Device, DeviceCapability as Cap, EiEvent, EiEventConverter},
};
use std::{
    os::{fd::OwnedFd, unix::fs::FileExt},
    time::Duration,
};
use tokio::sync::{mpsc, oneshot, watch};

// Portal closure and EIS loss can arrive in either order. Revoke once per
// transition out of control, even if devices resume before the next RPC.
#[derive(Clone)]
pub(super) struct Control {
    ready: watch::Sender<Option<Rect>>,
    status: watch::Sender<DesktopSessionStatus>,
}
impl Control {
    pub(super) fn new(status: watch::Sender<DesktopSessionStatus>) -> Self {
        Self {
            ready: watch::channel(None).0,
            status,
        }
    }
    pub(super) fn update(&self, rect: Option<Rect>) {
        if self.ready.send_replace(rect).is_some() && rect.is_none() {
            session::yield_input(&self.status);
        }
    }
}

struct Request {
    stream: Option<String>,
    ops: Vec<Op>,
    permit: Option<InputPermit>,
    reply: oneshot::Sender<DriverResult<()>>,
}
pub struct Input {
    commands: mpsc::Sender<Request>,
    ready: watch::Receiver<Option<Rect>>,
}
impl Input {
    pub(super) async fn open(
        fd: OwnedFd,
        region: Region,
        stop: CancellationToken,
        control: Control,
    ) -> Option<Self> {
        let (commands, rx) = mpsc::channel(8);
        let mut ready = control.ready.subscribe();
        std::thread::Builder::new()
            .name("portal-eis".into())
            .spawn(move || {
                if let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    let _ = rt.block_on(run(fd, region, stop, rx, &control));
                    control.update(None);
                }
            })
            .ok()?;
        tokio::select! {
            _ = commands.closed() => return None,
            result = tokio::time::timeout(Duration::from_secs(3), ready.wait_for(Option::is_some)) => {
                result.ok()?.ok()?;
            }
        }
        Some(Self { commands, ready })
    }
    pub fn rect(&self) -> Option<Rect> {
        if self.commands.is_closed() {
            None
        } else {
            *self.ready.borrow()
        }
    }
    pub async fn submit(
        &self,
        ops: Vec<Op>,
        permit: Option<InputPermit>,
        stream: Option<String>,
    ) -> DriverResult<()> {
        let (reply, rx) = oneshot::channel();
        self.commands
            .try_send(Request {
                ops,
                permit,
                reply,
                stream,
            })
            .map_err(|_| DriverError::new(ErrorCode::Busy, "The input device is busy."))?;
        tokio::time::timeout(Duration::from_secs(2), rx)
            .await
            .map_err(|_| unknown())?
            .map_err(|_| unknown())?
    }
}

fn keymap(device: &Device) -> Option<Keymap> {
    use xkbcommon::xkb;
    let keymap = device.keymap()?;
    if keymap.size > 4 * 1024 * 1024 {
        return None;
    }
    let file = std::fs::File::from(keymap.fd.try_clone().ok()?);
    let mut data = vec![0; keymap.size as usize];
    file.read_exact_at(&mut data, 0).ok()?;
    if data.last() == Some(&0) {
        data.pop();
    }
    let xkb = xkb::Keymap::new_from_string(
        &xkb::Context::new(0),
        String::from_utf8(data).ok()?,
        xkb::KEYMAP_FORMAT_TEXT_V1,
        0,
    )?;
    let min_kc = xkb.min_keycode().raw().max(8);
    let max_kc = xkb.max_keycode().raw().min(1024);
    let mut mod_codes = [None::<u32>; 8];
    for code in min_kc..=max_kc {
        let kc = xkb::Keycode::new(code);
        let syms = xkb.key_get_syms_by_level(kc, 0, 0);
        if syms.is_empty() {
            continue;
        }
        let mut state = xkb::State::new(&xkb);
        state.update_key(kc, xkb::KeyDirection::Down);
        let effective = state.serialize_mods(xkb::STATE_MODS_EFFECTIVE);
        if effective != 0 && effective.is_power_of_two() {
            let bit = effective.trailing_zeros() as usize;
            if bit < mod_codes.len() && mod_codes[bit].is_none() {
                mod_codes[bit] = Some(code - 8);
            }
        }
    }
    let mut map = Keymap::default();
    let mut masks = [0u32; 8];
    for code in min_kc..=max_kc {
        let kc = xkb::Keycode::new(code);
        let levels = xkb.num_levels_for_key(kc, 0);
        for level in 0..levels {
            let syms = xkb.key_get_syms_by_level(kc, 0, level);
            if syms.is_empty() {
                continue;
            }
            let n = xkb.key_get_mods_for_level(kc, 0, level, &mut masks);
            let Some(mods) = masks[..n]
                .iter()
                .filter_map(|&mask| crate::input::resolve_mod_mask(mask, &mod_codes))
                .min_by_key(|v| v.len())
            else {
                continue;
            };
            for sym in syms {
                map.insert(sym.raw(), code - 8, mods.clone());
            }
        }
    }
    Some(map)
}
struct Devices {
    stream: Option<String>,
    region: Region,
    live: Vec<Device>,
    emulating: Vec<Device>,
    map: Option<Keymap>,
    held: Held,
    last: u64,
    seq: u32,
}
impl Devices {
    fn device(&self, cap: Cap) -> Option<&Device> {
        self.live.iter().find(|d| d.has_capability(cap))
    }
    fn mapped(&self, d: &Device) -> Option<Rect> {
        d.regions().iter().find_map(|r| {
            let region = Region {
                id: r.mapping_id.clone(),
                rect: Rect {
                    x: r.x.into(),
                    y: r.y.into(),
                    width: r.width.into(),
                    height: r.height.into(),
                },
            };
            (r.width > 0 && r.height > 0 && self.region.matches(&region)).then_some(region.rect)
        })
    }
    fn rect(&self) -> Option<Rect> {
        self.device(Cap::Keyboard)?;
        self.map.as_ref()?;
        self.device(Cap::Button)?;
        self.device(Cap::Scroll)?;
        self.mapped(self.device(Cap::PointerAbsolute)?)
    }
    fn send(&mut self, op: Op, serial: u32) -> DriverResult<()> {
        use ei::{button::ButtonState as B, keyboard::KeyState as K};
        let cap = match op {
            Op::Key(..) => Cap::Keyboard,
            Op::Move(_) => Cap::PointerAbsolute,
            Op::Scroll(..) => Cap::Scroll,
            Op::Button(..) => Cap::Button,
            Op::Reset => return self.reset(serial),
        };
        let d = self.device(cap).ok_or_else(DriverError::stopped)?.clone();
        if !self.emulating.contains(&d) {
            self.seq = self.seq.wrapping_add(1);
            d.device().start_emulating(serial, self.seq);
            self.emulating.push(d.clone());
        }
        match op {
            Op::Key(k, down) => d
                .interface::<ei::Keyboard>()
                .ok_or_else(DriverError::stopped)?
                .key(k, if down { K::Press } else { K::Released }),
            Op::Button(b, down) => d
                .interface::<ei::Button>()
                .ok_or_else(DriverError::stopped)?
                .button(
                    match b {
                        Button::Left => 272,
                        Button::Middle => 274,
                        Button::Right => 273,
                    },
                    if down { B::Press } else { B::Released },
                ),
            Op::Move(p) => {
                if !self.mapped(&d).is_some_and(|r| r.contains(p)) {
                    return Err(DriverError::stale());
                }
                d.interface::<ei::PointerAbsolute>()
                    .ok_or_else(DriverError::stopped)?
                    .motion_absolute(p.x as f32, p.y as f32);
            }
            Op::Scroll(dx, dy) => d
                .interface::<ei::Scroll>()
                .ok_or_else(DriverError::stopped)?
                .scroll_discrete(dx * 120, dy * 120),
            Op::Reset => unreachable!(),
        }
        self.held.track(op);
        let t = rustix::time::clock_gettime(rustix::time::ClockId::Monotonic);
        self.last = (self.last + 1).max(t.tv_sec as u64 * 1_000_000 + t.tv_nsec as u64 / 1000);
        d.device().frame(serial, self.last);
        Ok(())
    }
    fn reset(&mut self, serial: u32) -> DriverResult<()> {
        let mut result = Ok(());
        for op in self.held.releases() {
            if self.send(op, serial).is_err() {
                result = Err(unknown());
            }
        }
        for d in self.emulating.drain(..) {
            d.device().stop_emulating(serial);
        }
        self.stream = None;
        result
    }
    fn batch(
        &mut self,
        req: &Request,
        conn: &reis::event::Connection,
        stop: &CancellationToken,
    ) -> DriverResult<()> {
        let serial = conn.serial();
        let Some(permit) = &req.permit else {
            if req.stream.is_some() && req.stream != self.stream {
                return Ok(());
            }
            return self.reset(serial);
        };
        if self.stream != req.stream {
            self.reset(serial)?;
            self.stream = req.stream.clone();
        }
        let ops = self
            .map
            .as_ref()
            .ok_or_else(DriverError::stopped)?
            .translate(&req.ops)?;
        for (index, op) in ops.into_iter().enumerate() {
            if req.reply.is_closed()
                || stop.is_cancelled()
                || permit.check().is_err()
                || self.rect().is_none()
            {
                let _ = self.reset(serial);
                return Err(if index == 0 {
                    DriverError::stopped()
                } else {
                    unknown()
                });
            }
            if self.send(op, serial).is_err() || conn.flush().is_err() {
                let _ = self.reset(serial);
                return Err(unknown());
            }
        }
        Ok(())
    }
}
async fn run(
    fd: OwnedFd,
    region: Region,
    stop: CancellationToken,
    mut rx: mpsc::Receiver<Request>,
    control: &Control,
) -> Result<(), Box<dyn std::error::Error>> {
    let ctx = ei::Context::new(fd.into())?;
    let mut events = reis::tokio::EiEventStream::new(ctx.clone())?;
    let handshake = tokio::time::timeout(
        Duration::from_secs(3),
        reis::tokio::ei_handshake(&mut events, "Opensteer", ei::handshake::ContextType::Sender),
    )
    .await??;
    let mut converter = EiEventConverter::new(&ctx, handshake);
    let conn = converter.connection().clone();
    let mut devices = Devices {
        stream: None,
        region,
        live: vec![],
        emulating: vec![],
        map: None,
        held: Held::default(),
        last: 0,
        seq: 0,
    };
    loop {
        tokio::select! {
            biased;
            _=stop.cancelled()=>break,
            raw=events.next()=>{
                let Some(Ok(PendingRequestResult::Request(event)))=raw else{break;};
                converter.handle_event(event)?;
                while let Some(event)=converter.next_event() {
                    match event {
                        EiEvent::SeatAdded(e)=>e.seat.bind_capabilities(Cap::PointerAbsolute|Cap::Button|Cap::Scroll|Cap::Keyboard),
                        EiEvent::DeviceResumed(e)=>{
                            let d=e.device;
                            if !d.regions().is_empty() && devices.mapped(&d).is_none() {continue;}
                            if d.has_capability(Cap::Keyboard) {devices.map=keymap(&d);}
                            devices.live.push(d);
                        }
                        EiEvent::DeviceRemoved(_) | EiEvent::DevicePaused(_)=>{
                            if let Some(d)=event.device() {
                                let _=devices.reset(conn.serial());
                                devices.live.retain(|v|v!=d);
                            }
                        }
                        EiEvent::Disconnected(_)|EiEvent::SeatRemoved(_)=>return Ok(()),
                        _=>{}
                    }
                    control.update(devices.rect());
                }
            }
            req=rx.recv()=>{
                let Some(req)=req else{break;};
                match devices.batch(&req,&conn,&stop) {
                    Ok(())=>{
                        let cb=conn.connection().sync(1);
                        converter.add_callback_handler(cb,move |_|{let _=req.reply.send(Ok(()));});
                    }
                    Err(err)=>{let _=req.reply.send(Err(err));}
                }
            }
        }
        conn.flush()?;
    }
    let _ = devices.reset(conn.serial());
    let _ = conn.flush();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paused_devices_and_closed_portal_revoke_each_control_grant_once() {
        let (tx, status) = watch::channel(session::initial());
        let eis = Control::new(tx);
        let portal = eis.clone();
        let rect = Some(Rect {
            x: 0.,
            y: 0.,
            width: 800.,
            height: 600.,
        });
        eis.update(None);
        eis.update(rect);
        assert_eq!(status.borrow().input_epoch, 0);
        eis.update(None);
        eis.update(rect);
        assert_eq!(status.borrow().input_epoch, 1);
        portal.update(None);
        eis.update(None);
        assert_eq!(status.borrow().input_epoch, 2);
        assert!(eis.ready.borrow().is_none());
    }
}
