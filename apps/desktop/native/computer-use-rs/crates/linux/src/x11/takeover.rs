//! Listen on a separate X connection so a busy capture or input worker cannot
//! consume or delay the raw events that invalidate its own permit.
use super::*;
use crate::session;
use std::os::fd::{AsRawFd, RawFd};
use tokio::{
    io::{Interest, unix::AsyncFd},
    sync::watch,
    task::JoinHandle,
};
use x11rb::protocol::xinput::{self as xi, DeviceType, XIEventMask as Mask};

struct XtestDevices {
    pointer: u16,
    keyboard: u16,
}
impl XtestDevices {
    fn query(c: &RustConnection) -> DriverResult<Self> {
        let devices = xi::xi_query_device(c, xi::Device::ALL)
            .map_err(DriverError::failed)?
            .reply()
            .map_err(DriverError::failed)?;
        let slave = |kind, name: &[u8]| {
            devices
                .infos
                .iter()
                .find(|d| d.enabled && d.type_ == kind && d.name == name)
                .map(|d| d.deviceid)
                .ok_or_else(DriverError::unsupported)
        };
        Ok(Self {
            pointer: slave(DeviceType::SLAVE_POINTER, b"Virtual core XTEST pointer")?,
            keyboard: slave(DeviceType::SLAVE_KEYBOARD, b"Virtual core XTEST keyboard")?,
        })
    }

    fn physical(&self, event: Event) -> bool {
        // deviceid is the shared master. Only sourceid identifies the slave.
        // Unknown sources, including newly attached devices, yield the seat.
        match event {
            Event::XinputRawMotion(e) | Event::XinputRawButtonPress(e) => {
                e.sourceid != self.pointer
            }
            Event::XinputRawKeyPress(e) => e.sourceid != self.keyboard,
            _ => false,
        }
    }
}

struct Monitor(RustConnection);
impl AsRawFd for Monitor {
    fn as_raw_fd(&self) -> RawFd {
        self.0.stream().as_raw_fd()
    }
}

pub(super) fn start(tx: watch::Sender<DesktopSessionStatus>) -> DriverResult<JoinHandle<()>> {
    let (c, screen) = RustConnection::connect(None).map_err(DriverError::failed)?;
    // XI 2.1 reports the source device and delivers raw input during grabs.
    let version = xi::xi_query_version(&c, 2, 1)
        .map_err(DriverError::failed)?
        .reply()
        .map_err(DriverError::failed)?;
    if (version.major_version, version.minor_version) < (2, 1) {
        return Err(DriverError::unsupported());
    }
    let devices = XtestDevices::query(&c)?;
    let mask = xi::EventMask {
        deviceid: xi::Device::ALL_MASTER.into(),
        mask: vec![Mask::RAW_MOTION | Mask::RAW_BUTTON_PRESS | Mask::RAW_KEY_PRESS],
    };
    xi::xi_select_events(&c, c.setup().roots[screen].root, &[mask])
        .map_err(DriverError::failed)?
        .check()
        .map_err(DriverError::failed)?;
    // SAFETY: Monitor owns the connection and its stream for the registration's
    // entire lifetime. Neither can be replaced while registered.
    let socket = unsafe { AsyncFd::register_with_interest(Monitor(c), Interest::READABLE) }
        .map_err(DriverError::failed)?;
    Ok(tokio::spawn(async move {
        loop {
            match socket.get_ref().0.poll_for_event() {
                Ok(Some(event)) => {
                    if devices.physical(event) {
                        session::yield_input(&tx);
                    }
                }
                Ok(None) => match socket.readable().await {
                    Ok(mut ready) => ready.clear_ready(),
                    Err(_) => break,
                },
                Err(_) => break,
            }
        }
        // Losing the monitor also invalidates outstanding permits.
        session::yield_input(&tx);
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn raw_events_distinguish_slaves_sharing_a_master() {
        let devices = XtestDevices {
            pointer: 4,
            keyboard: 5,
        };
        for sourceid in [4, 6, 42] {
            let pointer = xi::RawMotionEvent {
                deviceid: 2,
                sourceid,
                ..Default::default()
            };
            assert_eq!(
                devices.physical(Event::XinputRawMotion(pointer.clone())),
                sourceid != 4
            );
            assert_eq!(
                devices.physical(Event::XinputRawButtonPress(pointer)),
                sourceid != 4
            );
        }
        for sourceid in [5, 7, 43] {
            let key = xi::RawKeyPressEvent {
                deviceid: 3,
                sourceid,
                ..Default::default()
            };
            assert_eq!(
                devices.physical(Event::XinputRawKeyPress(key)),
                sourceid != 5
            );
        }
    }
}
