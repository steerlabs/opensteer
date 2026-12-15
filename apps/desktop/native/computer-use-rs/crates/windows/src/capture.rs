use crate::{
    discovery::{self, Stamp},
    session,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use driver_core::*;
use std::{
    ptr,
    time::{Duration, Instant},
};
use windows::{
    Graphics::{
        Capture::*,
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
        SizeInt32,
    },
    Win32::{
        Foundation::*,
        Graphics::{Direct3D::*, Direct3D11::*, Dxgi::IDXGIDevice, Gdi::*},
        System::WinRT::{Direct3D11::*, Graphics::Capture::IGraphicsCaptureItemInterop},
        UI::{HiDpi::GetDpiForWindow, WindowsAndMessaging::IsIconic},
    },
    core::{Interface, factory},
};
const FORMAT: DirectXPixelFormat = DirectXPixelFormat::B8G8R8A8UIntNormalized;

pub struct Pixels {
    pub data: Vec<u8>,
    pub size: Size,
}
impl Pixels {
    pub fn scaled(&self, size: Size) -> Pixels {
        let (width, height) = (size.width as usize, size.height as usize);
        let (w, h) = (self.size.width as usize, self.size.height as usize);
        let mut data = vec![0; 4 * width * height];
        let cols = (0..width)
            .map(|x| ((2 * x + 1) * w / (2 * width)) * 4)
            .collect::<Vec<_>>();
        for (y, row) in data.chunks_exact_mut(4 * width).enumerate() {
            let sy = (2 * y + 1) * h / (2 * height);
            let src = &self.data[sy * w * 4..(sy + 1) * w * 4];
            for (pixel, &x) in row.chunks_exact_mut(4).zip(&cols) {
                pixel.copy_from_slice(&src[x..x + 4])
            }
        }
        Pixels { data, size }
    }
    pub fn jpeg(&self, limit: usize) -> DriverResult<Vec<u8>> {
        for quality in [84, 70, 54, 38, 24, 12, 5] {
            let mut buf = Vec::new();
            jpeg_encoder::Encoder::new(&mut buf, quality)
                .encode(
                    &self.data,
                    self.size.width as u16,
                    self.size.height as u16,
                    jpeg_encoder::ColorType::Bgra,
                )
                .map_err(DriverError::failed)?;
            if buf.len() <= limit {
                return Ok(buf);
            }
        }
        Err(DriverError::failed("The JPEG exceeds the frame budget."))
    }
}
#[derive(Clone, Copy)]
pub enum Surface {
    Window(Stamp),
    Monitor(usize),
}
impl Surface {
    pub fn bounds(self) -> DriverResult<Rect> {
        match self {
            Self::Window(s) => {
                s.check(false)?;
                discovery::bounds(s.hwnd())
            }
            Self::Monitor(m) => discovery::monitor_info(HMONITOR(m as _))
                .map(|v| v.1)
                .ok_or_else(DriverError::stale),
        }
    }
    pub fn minimized(self) -> bool {
        matches!(self,Self::Window(s) if unsafe{IsIconic(s.hwnd()).as_bool()})
    }
}
pub fn supported() -> bool {
    let Ok(_com) = crate::Com::enter() else {
        return false;
    };
    GraphicsCaptureSession::IsSupported().unwrap_or(false)
}
pub struct Capture {
    session: GraphicsCaptureSession,
    pool: Direct3D11CaptureFramePool,
    extent: SizeInt32,
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    winrt: IDirect3DDevice,
    staging: Option<ID3D11Texture2D>,
}
impl Drop for Capture {
    fn drop(&mut self) {
        let _ = self.session.Close();
        let _ = self.pool.Close();
    }
}
impl Capture {
    pub fn open(surface: Surface) -> windows::core::Result<Self> {
        unsafe {
            let interop: IGraphicsCaptureItemInterop = factory::<GraphicsCaptureItem, _>()?;
            let item: GraphicsCaptureItem = match surface {
                Surface::Window(s) => interop.CreateForWindow(s.hwnd())?,
                Surface::Monitor(m) => interop.CreateForMonitor(HMONITOR(m as _))?,
            };
            let extent = item.Size()?;
            let mut device = None;
            let mut context = None;
            let create = |kind,
                          device: &mut Option<ID3D11Device>,
                          context: &mut Option<ID3D11DeviceContext>| {
                D3D11CreateDevice(
                    None,
                    kind,
                    HMODULE::default(),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    None,
                    D3D11_SDK_VERSION,
                    Some(device),
                    None,
                    Some(context),
                )
            };
            create(D3D_DRIVER_TYPE_HARDWARE, &mut device, &mut context)
                .or_else(|_| create(D3D_DRIVER_TYPE_WARP, &mut device, &mut context))?;
            let device = device.ok_or(E_FAIL)?;
            let context = context.ok_or(E_FAIL)?;
            let dxgi: IDXGIDevice = device.cast()?;
            let winrt: IDirect3DDevice = CreateDirect3D11DeviceFromDXGIDevice(&dxgi)?.cast()?;
            let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(&winrt, FORMAT, 2, extent)?;
            let session = pool.CreateCaptureSession(&item)?;
            let _ = session.SetIsCursorCaptureEnabled(false);
            session.StartCapture()?;
            Ok(Self {
                session,
                pool,
                extent,
                device,
                context,
                winrt,
                staging: None,
            })
        }
    }
    pub fn read(&mut self) -> windows::core::Result<Option<Pixels>> {
        let mut frame = match self.pool.TryGetNextFrame() {
            Ok(f) => f,
            Err(e) if e.code() == S_OK || e.code() == E_POINTER => return Ok(None),
            Err(e) => return Err(e),
        };
        // Drain the second buffer without queuing old pictures.
        if let Ok(newer) = self.pool.TryGetNextFrame() {
            frame.Close()?;
            frame = newer
        }
        let size = frame.ContentSize()?;
        if size.Width <= 0 || size.Height <= 0 {
            frame.Close()?;
            return Ok(None);
        }
        if size != self.extent {
            frame.Close()?;
            drop(frame);
            self.staging = None;
            self.pool.Recreate(&self.winrt, FORMAT, 2, size)?;
            self.extent = size;
            return Ok(None);
        }
        let access: IDirect3DDxgiInterfaceAccess = frame.Surface()?.cast()?;
        let texture: ID3D11Texture2D = unsafe { access.GetInterface()? };
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { texture.GetDesc(&mut desc) }
        if desc.Width != size.Width as u32
            || desc.Height != size.Height as u32
            || u64::from(desc.Width) * u64::from(desc.Height) > 67108864
        {
            return Err(E_INVALIDARG.into());
        }
        unsafe {
            if self.staging.is_none() {
                desc.Usage = D3D11_USAGE_STAGING;
                desc.BindFlags = 0;
                desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
                desc.MiscFlags = 0;
                self.device
                    .CreateTexture2D(&desc, None, Some(&mut self.staging))?;
            }
            let stage = self.staging.as_ref().ok_or(E_FAIL)?;
            self.context.CopyResource(stage, &texture);
            frame.Close()?;
            let mut map = D3D11_MAPPED_SUBRESOURCE::default();
            self.context
                .Map(stage, 0, D3D11_MAP_READ, 0, Some(&mut map))?;
            let stride = map.RowPitch as usize;
            let row = desc.Width as usize * 4;
            let mut data = vec![0u8; row * desc.Height as usize];
            // Map owns the rows until Unmap. RowPitch includes device-dependent padding.
            for (y, dst) in data.chunks_exact_mut(row).enumerate() {
                ptr::copy_nonoverlapping(
                    map.pData.cast::<u8>().add(y * stride),
                    dst.as_mut_ptr(),
                    row,
                )
            }
            self.context.Unmap(stage, 0);
            Ok(Some(Pixels {
                data,
                size: Size {
                    width: desc.Width,
                    height: desc.Height,
                },
            }))
        }
    }
}
pub fn observe(
    stamp: Stamp,
    w: &NativeWindow,
    screenshot: bool,
    stop: CancellationToken,
) -> DriverResult<(Geometry, Option<Screenshot>)> {
    let frame = w.info.frame;
    let surface = Surface::Window(stamp);
    let mut original = Size {
        width: frame.width as u32,
        height: frame.height as u32,
    };
    let pixels = if screenshot && !surface.minimized() {
        let mut capture = Capture::open(surface).map_err(DriverError::failed)?;
        let until = Instant::now() + Duration::from_secs(2);
        loop {
            if stop.is_cancelled() || !session::interactive() {
                return Err(DriverError::stopped());
            }
            if surface.minimized() {
                break None;
            }
            if let Some(p) = capture.read().map_err(DriverError::failed)? {
                original = p.size;
                break Some(p);
            }
            if Instant::now() >= until {
                return Err(DriverError::failed(
                    "Windows did not deliver a window frame.",
                ));
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    } else {
        None
    };
    let size = original.fit(1440, 1150000);
    let scale = (frame.width / size.width as f64).max(frame.height / size.height as f64);
    let dpi = unsafe { GetDpiForWindow(stamp.hwnd()) };
    let display_id = discovery::monitor_info(unsafe {
        MonitorFromWindow(stamp.hwnd(), MONITOR_DEFAULTTONEAREST)
    })
    .map(|v| v.0);
    let geometry = Geometry {
        coordinate_space: CoordinateSpace::Pixels,
        origin: Point {
            x: frame.x,
            y: frame.y,
        },
        scale,
        screenshot: size,
        os_scale: (dpi > 0).then_some(dpi as f64 / 96.),
        display_id,
    };
    let image = if let Some(p) = pixels {
        let p = if p.size == size { p } else { p.scaled(size) };
        Some(Screenshot {
            width: size.width,
            height: size.height,
            base64: STANDARD.encode(p.jpeg(450000)?),
            mime: Mime::Jpeg,
        })
    } else {
        None
    };
    Ok((geometry, image))
}
