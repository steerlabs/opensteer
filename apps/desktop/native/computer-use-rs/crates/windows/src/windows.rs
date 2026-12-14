use crate::wide_string;
use driver_core::*;
use parking_lot::Mutex;
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    ptr,
    time::{Duration, Instant},
};
use windows::{
    Management::Deployment::PackageManager,
    Win32::{
        Foundation::*,
        Graphics::{Dwm::*, Gdi::*},
        Security::{Cryptography::*, WinTrust::*, *},
        Storage::Packaging::Appx::{GetApplicationUserModelId, GetPackageFamilyName},
        System::{Com::*, Threading::*},
        UI::{HiDpi::GetDpiForWindow, Shell::*, WindowsAndMessaging::*},
    },
    core::{BOOL, HSTRING, Interface, PCWSTR, PWSTR, w},
};

pub struct Handle(HANDLE);
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Stamp {
    pub raw: usize,
    pub pid: u32,
    born: u64,
}
impl Stamp {
    pub fn hwnd(self) -> HWND {
        HWND(self.raw as _)
    }
    pub fn read(hwnd: HWND) -> DriverResult<(Self, Handle)> {
        unsafe {
            let mut pid = 0;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid == 0 || pid == std::process::id() {
                return Err(DriverError::stale());
            }
            let process = Handle(
                OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
                    .map_err(|_| DriverError::stale())?,
            );
            let mut times = [FILETIME::default(); 4];
            GetProcessTimes(
                process.0,
                &mut times[0],
                &mut times[1],
                &mut times[2],
                &mut times[3],
            )
            .map_err(DriverError::failed)?;
            let born =
                (u64::from(times[0].dwHighDateTime) << 32) | u64::from(times[0].dwLowDateTime);
            Ok((
                Self {
                    raw: hwnd.0 as usize,
                    pid,
                    born,
                },
                process,
            ))
        }
    }
    pub fn check(self, input: bool) -> DriverResult<()> {
        let (stamp, process) = Self::read(self.hwnd())?;
        if stamp != self {
            return Err(DriverError::stale());
        }
        if input && high_integrity(process.0).unwrap_or(true) {
            return Err(elevated());
        }
        Ok(())
    }
}
pub fn elevated() -> DriverError {
    DriverError::permission(PermissionRemedy {
        code: PermissionRemedyCode::WindowsElevatedTarget,
        blocks: vec![Block::Input],
        detail: "This app runs as administrator, so Opensteer can see it but cannot operate it."
            .into(),
        settings_uri: None,
        requestable: false,
    })
}
fn high_integrity(process: HANDLE) -> windows::core::Result<bool> {
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(process, TOKEN_QUERY, &mut token)?;
        let token = Handle(token);
        let mut n = 0;
        let _ = GetTokenInformation(token.0, TokenIntegrityLevel, None, 0, &mut n);
        let mut data = vec![0usize; (n as usize).div_ceil(size_of::<usize>())];
        GetTokenInformation(
            token.0,
            TokenIntegrityLevel,
            Some(data.as_mut_ptr().cast()),
            n,
            &mut n,
        )?;
        let sid = (*data.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()).Label.Sid;
        let count = *GetSidSubAuthorityCount(sid);
        Ok(count == 0 || *GetSidSubAuthority(sid, u32::from(count) - 1) >= 0x3000)
    }
}
fn publisher(path: &str) -> Option<String> {
    unsafe {
        let path = HSTRING::from(path);
        let mut file = WINTRUST_FILE_INFO {
            cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32,
            pcwszFilePath: PCWSTR(path.as_ptr()),
            ..Default::default()
        };
        let mut trust = WINTRUST_DATA {
            cbStruct: size_of::<WINTRUST_DATA>() as u32,
            dwUIChoice: WTD_UI_NONE,
            dwUnionChoice: WTD_CHOICE_FILE,
            dwStateAction: WTD_STATEACTION_VERIFY,
            dwProvFlags: WTD_CACHE_ONLY_URL_RETRIEVAL,
            Anonymous: WINTRUST_DATA_0 { pFile: &mut file },
            ..Default::default()
        };
        let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
        let result = WinVerifyTrustEx(HWND::default(), &mut action, &mut trust);
        // Read the actual verified signer before closing the provider state.
        let subject = (|| {
            if result != 0 {
                return None;
            }
            let data = WTHelperProvDataFromStateData(trust.hWVTStateData);
            data.as_ref()?;
            let signer = WTHelperGetProvSignerFromChain(data, 0, false, 0);
            signer.as_ref()?;
            let cert = WTHelperGetProvCertFromChain(signer, 0).as_ref()?.pCert;
            cert.as_ref()?;
            let flags = CERT_X500_NAME_STR.0 | CERT_NAME_STR_REVERSE_FLAG;
            let mut buf = [0u16; 1025];
            let n = CertGetNameStringW(
                cert,
                CERT_NAME_RDN_TYPE,
                0,
                Some(ptr::from_ref(&flags).cast()),
                Some(&mut buf),
            );
            (n > 1).then(|| wide_string(&buf))
        })();
        trust.dwStateAction = WTD_STATEACTION_CLOSE;
        let _ = WinVerifyTrustEx(HWND::default(), &mut action, &mut trust);
        subject
    }
}
fn image(process: HANDLE) -> DriverResult<String> {
    let mut buf = vec![0u16; 32768];
    let mut n = buf.len() as u32;
    unsafe {
        QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_FORMAT(0),
            PWSTR(buf.as_mut_ptr()),
            &mut n,
        )
        .map_err(DriverError::failed)?
    }
    Ok(String::from_utf16_lossy(&buf[..n as usize]))
}
fn desktop(path: &str, name: String) -> DesktopAppIdentity {
    DesktopAppIdentity::Windows {
        kind: WindowsKind::Desktop,
        app_user_model_id: None,
        package_family: None,
        executable_identity: path.to_lowercase(),
        publisher_identity: publisher(path),
        display_name: name,
    }
}
fn desktop_name(path: &str) -> String {
    Path::new(path)
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}
fn process_identity(process: HANDLE, path: &str) -> DesktopAppIdentity {
    unsafe {
        let mut family = [0; 256];
        let mut app = [0; 256];
        let mut count = 256;
        if GetPackageFamilyName(process, &mut count, Some(PWSTR(family.as_mut_ptr())))
            == ERROR_SUCCESS
        {
            count = 256;
            let app_id =
                (GetApplicationUserModelId(process, &mut count, Some(PWSTR(app.as_mut_ptr())))
                    == ERROR_SUCCESS)
                    .then(|| wide_string(&app));
            return DesktopAppIdentity::Windows {
                kind: WindowsKind::Packaged,
                app_user_model_id: app_id,
                package_family: Some(wide_string(&family)),
                executable_identity: Path::new(path)
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
                publisher_identity: publisher(path),
                display_name: desktop_name(path),
            };
        }
    }
    desktop(path, desktop_name(path))
}
pub fn bounds(hwnd: HWND) -> DriverResult<Rect> {
    unsafe {
        let mut r = RECT::default();
        if DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            ptr::from_mut(&mut r).cast(),
            size_of::<RECT>() as u32,
        )
        .is_err()
        {
            GetWindowRect(hwnd, &mut r).map_err(DriverError::failed)?
        }
        if r.right <= r.left || r.bottom <= r.top {
            return Err(DriverError::stale());
        }
        Ok(rect(r))
    }
}
fn rect(r: RECT) -> Rect {
    Rect {
        x: r.left as f64,
        y: r.top as f64,
        width: (r.right - r.left) as f64,
        height: (r.bottom - r.top) as f64,
    }
}
pub fn revision(hwnd: HWND, frame: Rect) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    for v in [frame.x, frame.y, frame.width, frame.height] {
        v.to_bits().hash(&mut h)
    }
    unsafe {
        GetDpiForWindow(hwnd).hash(&mut h);
        MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST)
            .0
            .hash(&mut h);
        IsIconic(hwnd).0.hash(&mut h);
    }
    h.finish()
}
pub fn monitor_info(monitor: HMONITOR) -> Option<(String, Rect)> {
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    unsafe { GetMonitorInfoW(monitor, &mut info.monitorInfo) }
        .as_bool()
        .then(|| {
            (
                wide_string(&info.szDevice),
                rect(info.monitorInfo.rcMonitor),
            )
        })
}
pub fn monitors() -> Vec<(String, Rect, usize)> {
    unsafe extern "system" fn add(h: HMONITOR, _: HDC, _: *mut RECT, p: LPARAM) -> BOOL {
        if let Some((name, bounds)) = monitor_info(h) {
            unsafe {
                (*(p.0 as *mut Vec<(String, Rect, usize)>)).push((name, bounds, h.0 as usize))
            }
        }
        true.into()
    }
    let mut result = vec![];
    unsafe {
        let _ = EnumDisplayMonitors(
            None,
            None,
            Some(add),
            LPARAM(ptr::from_mut(&mut result) as isize),
        );
    }
    result
}
fn compatible(a: &DesktopAppIdentity, b: &DesktopAppIdentity) -> bool {
    if a.key() != b.key() {
        return false;
    }
    match (a, b) {
        (
            DesktopAppIdentity::Windows {
                kind: WindowsKind::Desktop,
                publisher_identity: p,
                ..
            },
            DesktopAppIdentity::Windows {
                publisher_identity: q,
                ..
            },
        ) => p == q,
        (
            DesktopAppIdentity::Windows {
                kind: WindowsKind::Packaged,
                package_family: p,
                ..
            },
            DesktopAppIdentity::Windows {
                package_family: q, ..
            },
        ) => p.as_ref().is_none_or(|v| Some(v) == q.as_ref()),
        _ => false,
    }
}
#[derive(Clone)]
struct Entry {
    stamp: Stamp,
    id: String,
    identity: DesktopAppIdentity,
}
#[derive(Default)]
pub struct Catalog {
    entries: Mutex<HashMap<usize, Entry>>,
    installed: Mutex<Option<(Instant, Vec<ResolvedApp>)>>,
}
impl Catalog {
    pub fn forget(&self, h: HWND) {
        self.entries.lock().remove(&(h.0 as usize));
    }
    pub fn lookup(&self, w: &NativeWindow) -> DriverResult<Stamp> {
        let entry = self
            .entries
            .lock()
            .values()
            .find(|e| e.id == w.info.window_id)
            .cloned()
            .ok_or_else(DriverError::stale)?;
        if !compatible(&w.identity, &entry.identity) {
            return Err(DriverError::stale());
        }
        entry.stamp.check(false)?;
        Ok(entry.stamp)
    }
    fn inspect(
        &self,
        h: HWND,
        identity: Option<&DesktopAppIdentity>,
    ) -> DriverResult<NativeWindow> {
        let (stamp, process) = Stamp::read(h)?;
        let cached = self
            .entries
            .lock()
            .get(&stamp.raw)
            .filter(|e| e.stamp == stamp)
            .cloned();
        let entry = if let Some(e) = cached {
            e
        } else {
            let path = image(process.0)?;
            let app = process_identity(process.0, &path);
            if !app.valid() {
                return Err(DriverError::stale());
            }
            let mut all = self.entries.lock();
            if let Some(e) = all.get(&stamp.raw).filter(|e| e.stamp == stamp) {
                e.clone()
            } else {
                let e = Entry {
                    stamp,
                    id: format!("win_{}", Uuid::new_v4()),
                    identity: app,
                };
                all.insert(stamp.raw, e.clone());
                e
            }
        };
        if identity.is_some_and(|app| !compatible(app, &entry.identity)) {
            return Err(DriverError::stale());
        }
        let frame = bounds(h)?;
        let mut title = [0; 1025];
        let mut cloaked = 0u32;
        unsafe {
            GetWindowTextW(h, &mut title);
            let _ = DwmGetWindowAttribute(h, DWMWA_CLOAKED, ptr::from_mut(&mut cloaked).cast(), 4);
            if cloaked != 0 || !IsWindowVisible(h).as_bool() {
                return Err(DriverError::stale());
            }
            let minimized = IsIconic(h).as_bool();
            let owner = GetWindow(h, GW_OWNER).ok();
            let info = WindowInfo {
                r#ref: entry.id.clone(),
                window_id: entry.id,
                title: wide_string(&title),
                minimized,
                on_screen: !minimized,
                focused: GetForegroundWindow() == h,
                main: owner.is_none(),
                modal: owner.is_some_and(|o| {
                    !windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled(o).as_bool()
                }),
                current: false,
                frame,
            };
            Ok(NativeWindow {
                identity: identity.cloned().unwrap_or(entry.identity),
                revision: revision(h, frame),
                info,
            })
        }
    }
    pub fn windows(
        &self,
        app: Option<&DesktopAppIdentity>,
        id: Option<&str>,
    ) -> DriverResult<Vec<NativeWindow>> {
        if let Some(id) = id {
            let stamp = self
                .entries
                .lock()
                .values()
                .find(|e| e.id == id)
                .map(|e| e.stamp);
            return Ok(stamp
                .and_then(|s| self.inspect(s.hwnd(), app).ok())
                .filter(|w| w.info.window_id == id)
                .into_iter()
                .collect());
        }
        unsafe extern "system" fn add(hwnd: HWND, p: LPARAM) -> BOOL {
            unsafe {
                if IsWindowVisible(hwnd).as_bool() && GetWindowTextLengthW(hwnd) > 0 {
                    (*(p.0 as *mut Vec<HWND>)).push(hwnd)
                }
            }
            true.into()
        }
        let mut handles: Vec<HWND> = vec![];
        unsafe {
            EnumWindows(Some(add), LPARAM(ptr::from_mut(&mut handles) as isize))
                .map_err(DriverError::failed)?
        }
        Ok(handles
            .into_iter()
            .filter_map(|h| self.inspect(h, app).ok())
            .collect())
    }
    pub fn apps(&self) -> DriverResult<Vec<ResolvedApp>> {
        let windows = self.windows(None, None)?;
        let running: HashSet<_> = windows.iter().map(|w| w.identity.key()).collect();
        let cached = self
            .installed
            .lock()
            .as_ref()
            .filter(|(t, _)| t.elapsed() < Duration::from_secs(60))
            .map(|(_, v)| v.clone());
        let mut apps = cached.unwrap_or_else(|| {
            let mut apps = HashMap::new();
            for key in ["APPDATA", "ProgramData"] {
                if let Some(dir) = std::env::var_os(key) {
                    shortcuts(
                        &PathBuf::from(dir).join(r"Microsoft\Windows\Start Menu\Programs"),
                        &mut apps,
                    )
                }
            }
            packages(&mut apps);
            let all = apps.into_values().collect::<Vec<_>>();
            *self.installed.lock() = Some((Instant::now(), all.clone()));
            all
        });
        let mut seen = HashSet::new();
        for app in &mut apps {
            app.running = running.contains(&app.identity.key());
            seen.insert(app.identity.key());
        }
        for w in windows {
            let key = w.identity.key();
            let Ok(stamp) = self.lookup(&w) else { continue };
            let Ok((_, h)) = Stamp::read(stamp.hwnd()) else {
                continue;
            };
            if seen.insert(key.clone())
                && let Ok(path) = image(h.0)
            {
                apps.push(resolved(w.identity, path, true))
            }
            if high_integrity(h.0).unwrap_or(true)
                && let Some(app) = apps.iter_mut().find(|a| a.identity.key() == key)
            {
                app.risk = Risk::Elevated;
                app.reason = Some(elevated().message)
            }
        }
        apps.sort_by_cached_key(|a| a.identity.name().to_lowercase());
        Ok(apps)
    }
    pub fn resolve(
        &self,
        q: &str,
        identity: Option<&DesktopAppIdentity>,
    ) -> DriverResult<ResolvedApp> {
        let query = q.to_lowercase();
        let apps = self.apps()?;
        let mut found = apps.into_iter().filter(|a| match identity {
            Some(i) => compatible(i, &a.identity),
            None => {
                a.identity.name().to_lowercase() == query
                    || a.path.to_lowercase() == query
                    || a.identity.key() == query
                    || desktop_name(&a.path).to_lowercase() == query
                    || matches!(&a.identity, DesktopAppIdentity::Windows {
                    app_user_model_id: Some(id), ..
                } if id.to_lowercase() == query)
            }
        });
        let app = found.next().ok_or_else(|| {
            DriverError::new(
                ErrorCode::AppNotFound,
                "No installed app matches this name.",
            )
        })?;
        if found.next().is_some() {
            return Err(DriverError::new(
                ErrorCode::AppNotFound,
                "More than one app matches. Use its full path.",
            ));
        }
        Ok(app)
    }
    pub fn launch(&self, identity: &DesktopAppIdentity) -> DriverResult<()> {
        let app = self.resolve("", Some(identity))?;
        if app.risk == Risk::Elevated {
            return Err(elevated());
        }
        match app.identity {
            DesktopAppIdentity::Windows {
                kind: WindowsKind::Packaged,
                app_user_model_id: Some(id),
                ..
            } => unsafe {
                let manager: IApplicationActivationManager =
                    CoCreateInstance(&ApplicationActivationManager, None, CLSCTX_LOCAL_SERVER)
                        .map_err(DriverError::failed)?;
                manager
                    .ActivateApplication(&HSTRING::from(id), None, AO_NONE)
                    .map_err(DriverError::failed)?;
            },
            DesktopAppIdentity::Windows {
                kind: WindowsKind::Desktop,
                ..
            } => {
                if !compatible(identity, &desktop(&app.path, desktop_name(&app.path))) {
                    return Err(DriverError::stale());
                }
                std::process::Command::new(app.path)
                    .spawn()
                    .map_err(DriverError::failed)?;
            }
            _ => return Err(DriverError::unsupported()),
        }
        Ok(())
    }
}
fn resolved(identity: DesktopAppIdentity, path: String, running: bool) -> ResolvedApp {
    ResolvedApp {
        allowed: true,
        identity,
        path,
        reason: None,
        risk: Risk::Standard,
        running,
    }
}
fn shortcut(path: &Path) -> windows::core::Result<String> {
    unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
        let file: IPersistFile = link.cast()?;
        file.Load(&HSTRING::from(path.as_os_str()), STGM_READ)?;
        let mut buf = vec![0u16; 32768];
        link.GetPath(&mut buf, ptr::null_mut(), 0)?;
        Ok(wide_string(&buf))
    }
}
fn shortcuts(dir: &Path, apps: &mut HashMap<String, ResolvedApp>) {
    let Ok(files) = fs::read_dir(dir) else { return };
    for entry in files.flatten() {
        let path = entry.path();
        if entry.file_type().is_ok_and(|t| t.is_dir())
            && entry.metadata().is_ok_and(|m| {
                use std::os::windows::fs::MetadataExt;
                m.file_attributes() & 0x400 == 0
            })
        {
            shortcuts(&path, apps);
            continue;
        }
        if path
            .extension()
            .is_none_or(|e| !e.eq_ignore_ascii_case("lnk"))
        {
            continue;
        }
        if let Ok(exe) = shortcut(&path)
            && exe.to_lowercase().ends_with(".exe")
            && Path::new(&exe).is_absolute()
            && Path::new(&exe).is_file()
        {
            let identity = desktop(&exe, desktop_name(&path.to_string_lossy()));
            if identity.valid() {
                apps.entry(identity.key())
                    .or_insert_with(|| resolved(identity, exe, false));
            }
        }
    }
}
fn packages(apps: &mut HashMap<String, ResolvedApp>) {
    let Ok(packages) =
        PackageManager::new().and_then(|m| m.FindPackagesByUserSecurityId(&HSTRING::new()))
    else {
        return;
    };
    for package in packages {
        if package.IsFramework().unwrap_or(true) || package.IsResourcePackage().unwrap_or(true) {
            continue;
        }
        let Ok(id) = package.Id() else { continue };
        let Ok(root) = package.InstalledLocation().and_then(|p| p.Path()) else {
            continue;
        };
        let root = PathBuf::from(root.to_os_string());
        let Ok(entries) = package.GetAppListEntriesAsync().and_then(|op| op.join()) else {
            continue;
        };
        let xml = fs::read_to_string(root.join("AppxManifest.xml")).unwrap_or_default();
        let manifest = roxmltree::Document::parse(&xml).ok();
        for entry in entries {
            let (Ok(aumid), Ok(name), Ok(family)) = (
                entry.AppUserModelId(),
                entry.DisplayInfo().and_then(|d| d.DisplayName()),
                id.FamilyName(),
            ) else {
                continue;
            };
            let aumid = aumid.to_string();
            let short = aumid.rsplit('!').next().unwrap_or_default();
            let exe = manifest
                .as_ref()
                .and_then(|doc| {
                    doc.descendants()
                        .find(|n| n.has_tag_name("Application") && n.attribute("Id") == Some(short))
                })
                .and_then(|n| n.attribute("Executable"))
                .unwrap_or(short);
            let identity = DesktopAppIdentity::Windows {
                kind: WindowsKind::Packaged,
                app_user_model_id: Some(aumid.clone()),
                package_family: Some(family.to_string()),
                executable_identity: exe.into(),
                publisher_identity: id.Publisher().ok().map(|s| s.to_string()),
                display_name: name.to_string(),
            };
            if identity.valid() {
                apps.insert(
                    identity.key(),
                    resolved(
                        identity,
                        root.join(exe).to_string_lossy().into_owned(),
                        false,
                    ),
                );
            }
        }
    }
}
/// An owner-view id is opaque. Only the local person can bind it to a surface.
pub fn pick(catalog: &Catalog) -> DriverResult<CaptureTarget> {
    let mut choices = vec![];
    for (name, _, _) in monitors() {
        choices.push((
            format!("Share display {name}"),
            CaptureTarget::Display {
                display_id: name,
                window_id: format!("win_{}", Uuid::new_v4()),
            },
        ))
    }
    for w in catalog.windows(None, None)?.into_iter().take(64) {
        choices.push((
            format!("Share window — {} — {}", w.identity.name(), w.info.title),
            CaptureTarget::Window(Box::new(w)),
        ))
    }
    unsafe {
        let hwnd = CreateWindowExW(
            WS_EX_TOOLWINDOW,
            w!("STATIC"),
            w!("Opensteer"),
            WS_POPUP,
            0,
            0,
            0,
            0,
            None,
            None,
            None,
            None,
        )
        .map_err(DriverError::failed)?;
        let menu = CreatePopupMenu().map_err(DriverError::failed)?;
        let result = (|| {
            AppendMenuW(
                menu,
                MF_STRING | MF_DISABLED,
                0,
                w!("Choose what to share with Opensteer"),
            )
            .map_err(DriverError::failed)?;
            for (i, (label, _)) in choices.iter().enumerate() {
                AppendMenuW(
                    menu,
                    MF_STRING,
                    i + 1,
                    &HSTRING::from(label.replace('&', "&&").replace(['\t', '\r', '\n'], " ")),
                )
                .map_err(DriverError::failed)?
            }
            let mut p = POINT::default();
            GetCursorPos(&mut p).map_err(DriverError::failed)?;
            let _ = SetForegroundWindow(hwnd);
            let n = TrackPopupMenu(
                menu,
                TPM_RETURNCMD | TPM_NONOTIFY,
                p.x,
                p.y,
                None,
                hwnd,
                None,
            )
            .0 as usize;
            choices
                .into_iter()
                .nth(n.wrapping_sub(1))
                .map(|(_, t)| t)
                .ok_or_else(DriverError::stopped)
        })();
        let _ = DestroyMenu(menu);
        let _ = DestroyWindow(hwnd);
        result
    }
}
