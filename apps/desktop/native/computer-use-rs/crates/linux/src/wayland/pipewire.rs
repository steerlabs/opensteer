//! One PipeWire loop owns every !Send object and the portal's FD. Bounded
//! iteration lets teardown proceed even when the compositor sends no frames.
use crate::media::{Capture, Picture};
use driver_core::*;
use std::os::fd::OwnedFd;
use tokio::sync::watch;

pub type Frames = watch::Receiver<Option<Picture>>;
pub struct Reader(pub Frames, pub CancellationToken);
impl Capture for Reader {
    fn next(&mut self, force: bool) -> DriverResult<Option<Picture>> {
        if self.1.is_cancelled() {
            return Err(DriverError::stopped());
        }
        if self.0.has_changed().map_err(DriverError::failed)? || force {
            Ok(self.0.borrow_and_update().clone())
        } else {
            Ok(None)
        }
    }
}
pub async fn available() -> bool {
    if !cfg!(feature = "native-media") {
        return false;
    }
    let remote = std::env::var_os("PIPEWIRE_REMOTE").unwrap_or_else(|| "pipewire-0".into());
    let Some(dir) =
        std::env::var_os("PIPEWIRE_RUNTIME_DIR").or_else(|| std::env::var_os("XDG_RUNTIME_DIR"))
    else {
        return false;
    };
    tokio::net::UnixStream::connect(std::path::PathBuf::from(dir).join(remote))
        .await
        .is_ok()
}

#[cfg(not(feature = "native-media"))]
pub fn open(_: OwnedFd, _: u32, _: CancellationToken) -> DriverResult<Frames> {
    Err(DriverError::unsupported())
}

#[cfg(feature = "native-media")]
pub fn open(fd: OwnedFd, node: u32, stop: CancellationToken) -> DriverResult<Frames> {
    let (tx, rx) = watch::channel(None);
    std::thread::Builder::new()
        .name("portal-pipewire".into())
        .spawn(move || {
            let _ = run(fd, node, &stop, tx);
            stop.cancel();
        })
        .map_err(DriverError::failed)?;
    Ok(rx)
}
#[cfg(feature = "native-media")]
fn run(
    fd: OwnedFd,
    node: u32,
    stop: &CancellationToken,
    tx: watch::Sender<Option<Picture>>,
) -> Result<(), Box<dyn std::error::Error>> {
    use pipewire::{
        self as pw,
        properties::properties,
        spa,
        stream::{StreamFlags, StreamState as State},
    };
    use spa::{
        param::{
            ParamType,
            format::{FormatProperties as Prop, MediaSubtype, MediaType},
            video::{VideoFormat as F, VideoInfoRaw},
        },
        pod::{self, Pod},
        utils::Rectangle,
    };
    use std::time::Duration;
    pw::init();
    let main = pw::main_loop::MainLoop::new(None)?;
    let context = pw::context::Context::new(&main)?;
    let core = context.connect_fd(fd, None)?;
    let stream = pw::stream::Stream::new(
        &core,
        "Opensteer",
        properties! {
            *pw::keys::MEDIA_TYPE=>"Video",
            *pw::keys::MEDIA_CATEGORY=>"Capture",
            *pw::keys::MEDIA_ROLE=>"Screen",
        },
    )?;
    let closed = stop.clone();
    let bad_format = stop.clone();
    let format_tx = tx.clone();
    let _listener = stream
        .add_local_listener_with_user_data((VideoInfoRaw::default(), 0u64))
        .state_changed(move |_, _, _, new| {
            if matches!(new, State::Error(_) | State::Unconnected) {
                closed.cancel();
            }
        })
        .param_changed(move |_, (format, revision), id, param| {
            if id != ParamType::Format.as_raw() {
                return;
            }
            *revision += 1;
            format_tx.send_replace(None);
            *format = VideoInfoRaw::default();
            if let Some(p) = param
                && (format.parse(p).is_err()
                    || !matches!(format.format(), F::BGRA | F::BGRx | F::RGBA | F::RGBx))
            {
                bad_format.cancel();
            }
        })
        .process(move |stream, (format, revision)| {
            let Some(mut buffer) = stream.dequeue_buffer() else {
                return;
            };
            let Some(data) = buffer.datas_mut().first_mut() else {
                return;
            };
            let (start, len, stride) = (
                data.chunk().offset() as usize,
                data.chunk().size() as usize,
                data.chunk().stride(),
            );
            let Rectangle { width, height } = format.size();
            if len == 0 || width == 0 || height == 0 || stride < 0 {
                return;
            }
            let Some(bytes) = data
                .data()
                .and_then(|b| b.get(start..start.checked_add(len)?))
            else {
                return;
            };
            let stride = if stride == 0 {
                width as usize * 4
            } else {
                stride as usize
            };
            if let Ok(image) = crate::media::Image::copy(
                Size { width, height },
                bytes,
                stride,
                matches!(format.format(), F::RGBA | F::RGBx),
            ) {
                tx.send_replace(Some(Picture {
                    image,
                    rect: Rect {
                        x: 0.,
                        y: 0.,
                        width: width.into(),
                        height: height.into(),
                    },
                    revision: *revision,
                }));
            }
        })
        .register()?;
    let obj = pod::object!(
        spa::utils::SpaTypes::ObjectParamFormat,
        ParamType::EnumFormat,
        pod::property!(Prop::MediaType, Id, MediaType::Video),
        pod::property!(Prop::MediaSubtype, Id, MediaSubtype::Raw),
        pod::property!(
            Prop::VideoFormat,
            Choice,
            Enum,
            Id,
            F::BGRx,
            F::BGRx,
            F::BGRA,
            F::RGBx,
            F::RGBA,
        ),
        pod::property!(
            Prop::VideoSize,
            Choice,
            Range,
            Rectangle,
            Rectangle {
                width: 1920,
                height: 1080
            },
            Rectangle {
                width: 1,
                height: 1
            },
            Rectangle {
                width: 16384,
                height: 16384
            }
        )
    );
    let bytes = pod::serialize::PodSerializer::serialize(
        std::io::Cursor::new(Vec::new()),
        &pod::Value::Object(obj),
    )?
    .0
    .into_inner();
    let mut params = [Pod::from_bytes(&bytes).ok_or("Invalid format")?];
    stream.connect(
        spa::utils::Direction::Input,
        Some(node),
        StreamFlags::AUTOCONNECT | StreamFlags::MAP_BUFFERS,
        &mut params,
    )?;
    while !stop.is_cancelled() {
        if main.loop_().iterate(Duration::from_millis(30)) < 0 {
            break;
        }
    }
    let _ = stream.disconnect();
    Ok(())
}
