//! Each encoder lives on its capture thread. Prefer a hardware asynchronous
//! transform, then a synchronous software MFT, then a bounded JPEG.
use crate::capture::Pixels;
use driver_core::{
    DriverError, DriverResult, Size,
    h264::ParameterSets,
    media::{Codec, Frame, nv12},
};
use std::{
    mem::ManuallyDrop,
    ptr,
    sync::OnceLock,
    time::{Duration, Instant},
};
use windows::{
    Win32::{
        Foundation::*,
        Media::MediaFoundation::*,
        System::{Com::CoTaskMemFree, LibraryLoader::*, Variant::VARIANT},
    },
    core::{GUID, Interface, Result, w},
};

#[derive(Clone, Copy, PartialEq)]
pub struct Profile {
    pub size: Size,
    pub fps: u16,
    pub bitrate: u32,
}
fn available() -> bool {
    static MF: OnceLock<bool> = OnceLock::new();
    *MF.get_or_init(|| unsafe {
        // The helper delay-loads mfplat so Server Core can still produce JPEG.
        LoadLibraryExW(w!("mfplat.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32).is_ok()
            && MFStartup(MF_VERSION, MFSTARTUP_FULL).is_ok()
    })
}
pub fn h264_available() -> bool {
    let Ok(_com) = crate::Com::enter() else {
        return false;
    };
    // Match the capture worker's NV12 to H.264 hardware and software transforms.
    !candidates(true).is_empty() || !candidates(false).is_empty()
}
fn media_type(profile: Profile, subtype: GUID) -> Result<IMFMediaType> {
    unsafe {
        let t = MFCreateMediaType()?;
        t.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        t.SetGUID(&MF_MT_SUBTYPE, &subtype)?;
        t.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
        t.SetUINT64(
            &MF_MT_FRAME_SIZE,
            (u64::from(profile.size.width) << 32) | u64::from(profile.size.height),
        )?;
        t.SetUINT64(&MF_MT_FRAME_RATE, (u64::from(profile.fps) << 32) | 1)?;
        t.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, (1 << 32) | 1)?;
        if subtype == MFVideoFormat_H264 {
            t.SetUINT32(&MF_MT_AVG_BITRATE, profile.bitrate)?;
            t.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Base.0 as u32)?;
        } else {
            t.SetUINT32(&MF_MT_DEFAULT_STRIDE, profile.size.width)?;
        }
        Ok(t)
    }
}
fn candidates(hardware: bool) -> Vec<IMFActivate> {
    if !available() {
        return vec![];
    }
    unsafe {
        let kind = if hardware {
            MFT_ENUM_FLAG_HARDWARE
        } else {
            MFT_ENUM_FLAG_SYNCMFT
        };
        let input = MFT_REGISTER_TYPE_INFO {
            guidMajorType: MFMediaType_Video,
            guidSubtype: MFVideoFormat_NV12,
        };
        let output = MFT_REGISTER_TYPE_INFO {
            guidMajorType: MFMediaType_Video,
            guidSubtype: MFVideoFormat_H264,
        };
        let mut array = ptr::null_mut();
        let mut count = 0;
        if MFTEnumEx(
            MFT_CATEGORY_VIDEO_ENCODER,
            kind | MFT_ENUM_FLAG_SORTANDFILTER,
            Some(&input),
            Some(&output),
            &mut array,
            &mut count,
        )
        .is_err()
            || array.is_null()
        {
            return vec![];
        }
        // Move the owned activation references out before freeing the COM array.
        let all = std::slice::from_raw_parts_mut(array, count as usize)
            .iter_mut()
            .filter_map(Option::take)
            .collect();
        CoTaskMemFree(Some(array.cast()));
        all
    }
}
struct Mft {
    activate: IMFActivate,
    transform: IMFTransform,
    events: Option<IMFMediaEventGenerator>,
    input: u32,
    output: u32,
    needs_input: bool,
    sets: ParameterSets,
    api: Option<ICodecAPI>,
    duration: i64,
    pending: u8,
}
impl Drop for Mft {
    fn drop(&mut self) {
        unsafe {
            let _ = self.transform.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            let _ = self
                .transform
                .ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
            let _ = self.activate.ShutdownObject();
        }
    }
}
impl Mft {
    fn new(activate: &IMFActivate, profile: Profile) -> Result<Self> {
        unsafe {
            let transform: IMFTransform = activate.ActivateObject()?;
            let mut events = None;
            if let Ok(attr) = transform.GetAttributes() {
                if attr.GetUINT32(&MF_TRANSFORM_ASYNC).unwrap_or(0) != 0 {
                    attr.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1)?;
                    events = Some(transform.cast()?);
                }
                let _ = attr.SetUINT32(&MF_LOW_LATENCY, 1);
            }
            let api = transform.cast::<ICodecAPI>().ok();
            if let Some(codec) = &api {
                let _ = codec.SetValue(&CODECAPI_AVLowLatencyMode, &VARIANT::from(true));
                let _ =
                    codec.SetValue(&CODECAPI_AVEncMPVDefaultBPictureCount, &VARIANT::from(0u32));
            }
            let mut inputs = [0];
            let mut outputs = [0];
            let _ = transform.GetStreamIDs(&mut inputs, &mut outputs);
            let input = inputs[0];
            let output = outputs[0];
            transform.SetOutputType(output, &media_type(profile, MFVideoFormat_H264)?, 0)?;
            transform.SetInputType(input, &media_type(profile, MFVideoFormat_NV12)?, 0)?;
            transform.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)?;
            transform.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)?;
            let mut m = Self {
                activate: activate.clone(),
                transform,
                events,
                input,
                output,
                needs_input: false,
                sets: ParameterSets::default(),
                api,
                duration: 10000000 / i64::from(profile.fps),
                pending: 0,
            };
            m.config();
            Ok(m)
        }
    }
    fn config(&mut self) {
        unsafe {
            if let Ok(t) = self.transform.GetOutputCurrentType(self.output)
                && let Ok(n) = t.GetBlobSize(&MF_MT_MPEG_SEQUENCE_HEADER)
                && n <= 65536
            {
                let mut header = vec![0; n as usize];
                if t.GetBlob(&MF_MT_MPEG_SEQUENCE_HEADER, &mut header, None)
                    .is_ok()
                {
                    self.sets.configure(&header)
                }
            }
        }
    }
    fn wait_for(&mut self, desired: MF_EVENT_TYPE) -> Result<()> {
        let Some(events) = &self.events else {
            return Ok(());
        };
        if desired == METransformNeedInput && std::mem::take(&mut self.needs_input) {
            return Ok(());
        }
        let until = Instant::now() + Duration::from_millis(300);
        while Instant::now() < until {
            unsafe {
                match events.GetEvent(MF_EVENT_FLAG_NO_WAIT) {
                    Ok(event) => {
                        event.GetStatus()?.ok()?;
                        let kind = event.GetType()?;
                        if kind == desired.0 as u32 {
                            return Ok(());
                        }
                        if kind == METransformNeedInput.0 as u32 {
                            self.needs_input = true
                        }
                    }
                    Err(e) if e.code() == MF_E_NO_EVENTS_AVAILABLE => {
                        if self.needs_input
                            && desired == METransformHaveOutput
                            && until.saturating_duration_since(Instant::now())
                                < Duration::from_millis(270)
                        {
                            return Err(MF_E_TRANSFORM_NEED_MORE_INPUT.into());
                        }
                        std::thread::sleep(Duration::from_millis(1))
                    }
                    Err(e) => return Err(e),
                }
            }
        }
        Err(E_FAIL.into())
    }
    fn encode(&mut self, data: &[u8], pts: u64, force: bool) -> Result<(bool, Vec<u8>)> {
        self.wait_for(METransformNeedInput)?;
        unsafe {
            if force && let Some(api) = &self.api {
                let _ = api.SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &VARIANT::from(1u32));
            }
            let input = MFCreateSample()?;
            let buffer = MFCreateMemoryBuffer(data.len() as u32)?;
            let mut dest = ptr::null_mut();
            buffer.Lock(&mut dest, None, None)?;
            ptr::copy_nonoverlapping(data.as_ptr(), dest, data.len());
            buffer.Unlock()?;
            buffer.SetCurrentLength(data.len() as u32)?;
            input.AddBuffer(&buffer)?;
            input.SetSampleTime(pts as i64 * 10)?;
            input.SetSampleDuration(self.duration)?;
            self.transform.ProcessInput(self.input, &input, 0)?;
            self.pending += 1;
            self.wait_for(METransformHaveOutput)?;
            let info = self.transform.GetOutputStreamInfo(self.output)?;
            let sample = if info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32 == 0 {
                let sample = MFCreateSample()?;
                sample.AddBuffer(&MFCreateMemoryBuffer(info.cbSize.max(1 << 20))?)?;
                Some(sample)
            } else {
                None
            };
            let mut out = [MFT_OUTPUT_DATA_BUFFER {
                dwStreamID: self.output,
                pSample: ManuallyDrop::new(sample),
                ..Default::default()
            }];
            let result = self.transform.ProcessOutput(0, &mut out, &mut 0);
            let sample = ManuallyDrop::take(&mut out[0].pSample);
            ManuallyDrop::drop(&mut out[0].pEvents);
            result?;
            self.pending -= 1;
            let buffer = sample.ok_or(E_FAIL)?.ConvertToContiguousBuffer()?;
            let mut src = ptr::null_mut();
            let mut len = 0;
            buffer.Lock(&mut src, None, Some(&mut len))?;
            let raw = if !src.is_null() && len <= 4 << 20 {
                std::slice::from_raw_parts(src, len as usize).to_vec()
            } else {
                vec![]
            };
            buffer.Unlock()?;
            if force {
                self.config()
            }
            self.sets
                .access_unit(&raw)
                .filter(|v| !force || v.0)
                .ok_or_else(|| E_FAIL.into())
        }
    }
}
#[derive(Default)]
pub struct Encoder {
    profile: Option<Profile>,
    mft: Option<Mft>,
    software: bool,
    jpeg: bool,
}
impl Encoder {
    pub fn encode(
        &mut self,
        pixels: &Pixels,
        profile: Profile,
        pts: u64,
        epoch: u32,
        force: bool,
    ) -> DriverResult<Option<Frame>> {
        if self.profile != Some(profile) {
            *self = Self {
                profile: Some(profile),
                ..Default::default()
            }
        }
        if !self.jpeg {
            let data = nv12(&pixels.data, pixels.size).map_err(DriverError::failed)?;
            loop {
                if self.mft.is_none() {
                    for activate in candidates(!self.software) {
                        match Mft::new(&activate, profile) {
                            Ok(mft) => {
                                self.mft = Some(mft);
                                break;
                            }
                            Err(_) => unsafe {
                                let _ = activate.ShutdownObject();
                            },
                        }
                    }
                }
                if let Some(mft) = self.mft.as_mut() {
                    match mft.encode(&data, pts, force) {
                        Ok((key, payload)) if payload.len() + 40 <= 1 << 20 => {
                            return Ok(Some(Frame {
                                codec: Codec::H264,
                                key,
                                size: pixels.size,
                                epoch,
                                pts_micros: pts,
                                payload,
                            }));
                        }
                        // Some transforms buffer the first pictures for rate control.
                        // Keep the transform alive, bounded by the producer credit.
                        Err(e) if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT && mft.pending < 3 => {
                            return Ok(None);
                        }
                        _ => {}
                    }
                }
                self.mft = None;
                if self.software {
                    self.jpeg = true;
                    break;
                }
                self.software = true;
            }
        }
        Ok(Some(Frame {
            codec: Codec::Jpeg,
            key: true,
            size: pixels.size,
            epoch,
            pts_micros: pts,
            payload: pixels.jpeg((1 << 20) - 40)?,
        }))
    }
}
