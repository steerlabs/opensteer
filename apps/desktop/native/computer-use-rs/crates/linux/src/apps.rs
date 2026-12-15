//! Desktop files are launch recipes. Never pass an Exec string to a shell,
//! or use WM_CLASS by itself as proof of process ownership.
use std::{collections::HashMap, path::Path};
#[cfg(target_os = "linux")]
use {driver_core::*, std::path::PathBuf};

#[derive(Debug)]
struct Entry {
    name: String,
    argv: Vec<String>,
    icon: Option<String>,
    class: Option<String>,
    package: Option<String>,
}

fn parse(raw: &str, path: &Path) -> Option<Entry> {
    let mut fields = HashMap::new();
    let mut section = false;
    for line in raw.lines().map(str::trim) {
        if line.starts_with('[') {
            section = line == "[Desktop Entry]";
        } else if section
            && !line.starts_with('#')
            && let Some((k, v)) = line.split_once('=')
        {
            fields.insert(k.trim(), v.trim());
        }
    }
    if fields.get("Type") != Some(&"Application")
        || ["Hidden", "NoDisplay", "Terminal"].iter().any(|k| {
            fields
                .get(k)
                .is_some_and(|v| v.eq_ignore_ascii_case("true"))
        })
    {
        return None;
    }
    let name = fields.get("Name")?.replace("\\s", " ");
    let icon = fields.get("Icon").map(|s| s.to_string());
    let class = fields.get("StartupWMClass").map(|s| s.to_string());
    let mut argv = Vec::new();
    for arg in shlex::split(fields.get("Exec")?)? {
        match arg.as_str() {
            "%u" | "%U" | "%f" | "%F" | "%d" | "%D" | "%n" | "%N" | "%v" | "%m" | "@@" | "@@u" => {}
            "%i" => {
                if let Some(i) = &icon {
                    argv.extend(["--icon".into(), i.clone()]);
                }
            }
            "%k" => argv.push(path.to_str()?.to_owned()),
            "%c" => argv.push(name.clone()),
            _ if arg.replace("%%", "").contains('%') => return None,
            _ => argv.push(arg.replace("%%", "%")),
        }
    }
    // Snap launchers use env BAMF_DESKTOP_FILE_HINT=... /snap/bin/...
    if Path::new(argv.first()?).file_name()? == "env" {
        argv.remove(0);
        while argv
            .first()
            .is_some_and(|s| s.starts_with("BAMF_DESKTOP_FILE_HINT="))
        {
            argv.remove(0);
        }
        if argv.first()?.contains('=') || argv[0].starts_with('-') {
            return None;
        }
    }
    let program = Path::new(argv.first()?);
    let package = if let Some(id) = fields.get("X-Flatpak") {
        Some(format!("flatpak:{id}"))
    } else if program.file_name()? == "flatpak" && argv.get(1)?.as_str() == "run" {
        Some(format!(
            "flatpak:{}",
            argv[2..].iter().find(|a| !a.starts_with('-'))?
        ))
    } else {
        fields
            .get("X-SnapInstanceName")
            .copied()
            .or_else(|| argv[0].strip_prefix("/snap/bin/")?.split('.').next())
            .map(|id| format!("snap:{id}"))
    };
    Some(Entry {
        name,
        argv,
        icon,
        class,
        package,
    })
}

#[cfg(target_os = "linux")]
pub use catalog::*;
#[cfg(target_os = "linux")]
mod catalog {
    use super::*;
    use base64::{Engine, engine::general_purpose::STANDARD};
    use std::{
        collections::HashSet,
        env, fs,
        os::unix::fs::{MetadataExt, PermissionsExt},
        process::{Command, Stdio},
    };

    pub struct App {
        pub identity: DesktopAppIdentity,
        entry: Entry,
        path: PathBuf,
    }
    pub fn dirs() -> Vec<PathBuf> {
        let home = env::var_os("HOME").map(PathBuf::from);
        let mut dirs = Vec::new();
        if let Some(data) = env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| home.as_ref().map(|p| p.join(".local/share")))
        {
            dirs.push(data.join("applications"));
            dirs.push(data.join("flatpak/exports/share/applications"));
        }
        if let Some(home) = home {
            dirs.push(home.join(".local/share/flatpak/exports/share/applications"));
        }
        if let Some(paths) = env::var_os("XDG_DATA_DIRS") {
            dirs.extend(
                env::split_paths(&paths)
                    .filter(|p| p.is_absolute())
                    .map(|p| p.join("applications")),
            );
        }
        dirs.extend(
            [
                "/usr/local/share/applications",
                "/usr/share/applications",
                "/var/lib/flatpak/exports/share/applications",
                "/var/lib/snapd/desktop/applications",
            ]
            .map(PathBuf::from),
        );
        let mut seen = HashSet::new();
        dirs.retain(|d| seen.insert(d.clone()) && d.is_dir());
        dirs
    }
    fn program(s: &str) -> Option<PathBuf> {
        let executable = |p: &Path| {
            p.metadata()
                .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        };
        if Path::new(s).is_absolute() {
            return executable(Path::new(s)).then(|| s.into());
        }
        if s.contains('/') {
            return None;
        }
        env::split_paths(&env::var_os("PATH")?)
            .filter(|d| d.is_absolute())
            .map(|d| d.join(s))
            .find(|p| executable(p))
    }
    fn read(path: PathBuf, id: String) -> Option<App> {
        if path.metadata().ok()?.len() > 256 * 1024 {
            return None;
        }
        let mut entry = parse(&fs::read_to_string(&path).ok()?, &path)?;
        let exe = program(&entry.argv[0])?;
        entry.argv[0] = exe.to_str()?.into();
        let identity = DesktopAppIdentity::Linux {
            desktop_id: Some(id),
            package_identity: entry.package.clone(),
            executable_identity: exe.canonicalize().ok()?.to_str()?.into(),
            display_name: entry.name.clone(),
        };
        identity.valid().then_some(App {
            identity,
            entry,
            path,
        })
    }
    pub fn scan() -> Vec<App> {
        let mut seen = HashSet::new();
        let mut apps = Vec::new();
        for root in dirs() {
            let mut stack = vec![root.clone()];
            while let Some(dir) = stack.pop() {
                for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
                    let path = entry.path();
                    if entry.file_type().is_ok_and(|t| t.is_dir()) {
                        stack.push(path);
                        continue;
                    }
                    if path.extension().is_none_or(|s| s != "desktop") {
                        continue;
                    }
                    let Ok(name) = path.strip_prefix(&root) else {
                        continue;
                    };
                    let id = name.to_string_lossy().replace('/', "-");
                    if seen.insert(id.clone())
                        && let Some(app) = read(path, id)
                    {
                        apps.push(app)
                    }
                }
            }
        }
        apps.sort_by_cached_key(|a| a.identity.name().to_lowercase());
        apps
    }
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct Process {
        pub pid: u32,
        pub exe: String,
        package: Option<String>,
        started: u64,
    }
    impl Process {
        pub fn get(pid: u32) -> Option<Self> {
            let proc = PathBuf::from(format!("/proc/{pid}"));
            if proc.metadata().ok()?.uid() != rustix::process::getuid().as_raw() {
                return None;
            }
            let exe = fs::read_link(proc.join("exe")).ok()?.to_str()?.to_owned();
            if !exe.starts_with('/') || exe.ends_with(" (deleted)") {
                return None;
            }
            let stat = fs::read_to_string(proc.join("stat")).ok()?;
            let started = stat
                .rsplit_once(") ")?
                .1
                .split_whitespace()
                .nth(19)?
                .parse()
                .ok()?;
            let package = fs::read_to_string(proc.join("root/.flatpak-info"))
                .ok()
                .and_then(|s| {
                    s.lines()
                        .find_map(|l| l.strip_prefix("name=").map(|id| format!("flatpak:{id}")))
                })
                .or_else(|| {
                    exe.strip_prefix("/snap/")?
                        .split('/')
                        .next()
                        .map(|id| format!("snap:{id}"))
                });
            Some(Self {
                pid,
                exe,
                package,
                started,
            })
        }
        fn matches(&self, id: &DesktopAppIdentity) -> bool {
            matches!(id,DesktopAppIdentity::Linux{executable_identity,package_identity,..}
                if match package_identity {Some(pkg)=>self.package.as_ref()==Some(pkg),None=>self.package.is_none() && *executable_identity==self.exe})
        }
        pub fn identity(&self, apps: &[App], class: &str) -> DesktopAppIdentity {
            apps.iter()
                .filter(|a| self.matches(&a.identity))
                .max_by_key(|a| {
                    !class.is_empty()
                        && (a
                            .entry
                            .class
                            .as_ref()
                            .is_some_and(|s| s.eq_ignore_ascii_case(class))
                            || a.entry.name.eq_ignore_ascii_case(class))
                })
                .map(|a| a.identity.clone())
                .unwrap_or_else(|| DesktopAppIdentity::Linux {
                    desktop_id: None,
                    package_identity: self.package.clone(),
                    executable_identity: self.exe.clone(),
                    display_name: Path::new(&self.exe)
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned(),
                })
        }
    }
    fn running() -> Vec<Process> {
        fs::read_dir("/proc")
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| Process::get(e.file_name().to_str()?.parse().ok()?))
            .collect()
    }
    impl App {
        fn keys(&self) -> Vec<String> {
            let mut keys = vec![
                self.identity.name().to_owned(),
                self.identity.key(),
                self.entry.argv[0].clone(),
                self.path.to_string_lossy().into_owned(),
            ];
            if let DesktopAppIdentity::Linux {
                desktop_id: Some(id),
                executable_identity,
                package_identity,
                ..
            } = &self.identity
            {
                keys.extend([
                    id.clone(),
                    id.trim_end_matches(".desktop").into(),
                    executable_identity.clone(),
                ]);
                keys.extend(package_identity.clone());
            }
            keys.extend(self.entry.class.clone());
            keys
        }
        fn icon(&self) -> Option<String> {
            let name = self.entry.icon.as_ref()?;
            let mut paths = vec![];
            if Path::new(name).is_absolute() {
                paths.push(PathBuf::from(name));
            } else if !name.contains('/') {
                for root in [self.path.parent()?.parent()?, Path::new("/usr/share")] {
                    for n in [48, 64, 32, 128] {
                        paths.push(root.join(format!("icons/hicolor/{n}x{n}/apps/{name}.png")));
                    }
                    paths.push(root.join(format!("pixmaps/{name}.png")));
                }
            }
            paths.iter().find_map(|path| {
                let m = path.metadata().ok()?;
                if !m.is_file() || m.len() > 49152 {
                    return None;
                }
                let data = fs::read(path).ok()?;
                (data.starts_with(b"\x89PNG\r\n\x1a\n") && data.len() <= 49152)
                    .then(|| STANDARD.encode(data))
            })
        }
    }
    pub fn installed(q: AppsQuery) -> InstalledApps {
        let query = q.query.trim().to_lowercase();
        let apps: Vec<_> = scan()
            .into_iter()
            .filter(|a| {
                query.is_empty() || a.keys().iter().any(|s| s.to_lowercase().contains(&query))
            })
            .collect();
        let total = apps.len();
        let live = running();
        let apps = apps
            .into_iter()
            .skip(q.offset)
            .take(q.limit)
            .map(|app| InstalledApp {
                icon_png: q.icons.then(|| app.icon()).flatten(),
                running: live.iter().any(|p| p.matches(&app.identity)),
                identity: app.identity,
            })
            .collect();
        InstalledApps { total, apps }
    }
    pub fn resolve(q: AppSelector<'_>) -> DriverResult<ResolvedApp> {
        let app = scan()
            .into_iter()
            .find(|a| match q {
                AppSelector::Identity(id) => id == &a.identity,
                AppSelector::Query(s) => a
                    .keys()
                    .iter()
                    .any(|key| key.eq_ignore_ascii_case(s.trim())),
            })
            .ok_or_else(|| {
                DriverError::new(
                    ErrorCode::AppNotFound,
                    "No installed desktop application matches.",
                )
            })?;
        Ok(ResolvedApp {
            allowed: true,
            path: app.path.to_string_lossy().into_owned(),
            risk: Risk::Standard,
            reason: None,
            running: running().iter().any(|p| p.matches(&app.identity)),
            identity: app.identity,
        })
    }
    pub fn launch(id: &DesktopAppIdentity) -> DriverResult<()> {
        // Only the explicit bind path calls launch. Resolve the complete approved
        // identity again, never execute a path supplied in a protocol request.
        let app = scan()
            .into_iter()
            .find(|a| a.identity == *id)
            .ok_or_else(|| {
                DriverError::new(
                    ErrorCode::AppNotAllowed,
                    "The approved desktop entry is unavailable or changed.",
                )
            })?;
        let args = &app.entry.argv;
        let mut child = Command::new(&args[0])
            .args(&args[1..])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(DriverError::failed)?;
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn desktop_fields_and_visibility() {
        let raw = "[Desktop Entry]\nType=Application\nName=File Manager\nExec=\"/a dir/app\" %c %i --zoom=100%% %U\nIcon=files\nStartupWMClass=Files\n[Desktop Action New]\nName=New";
        let e = parse(raw, Path::new("a.desktop")).unwrap();
        assert_eq!(
            e.argv,
            [
                "/a dir/app",
                "File Manager",
                "--icon",
                "files",
                "--zoom=100%"
            ]
        );
        assert_eq!(e.name, "File Manager");
        assert_eq!(e.class.as_deref(), Some("Files"));
        assert_eq!(e.icon.as_deref(), Some("files"));
        for hidden in ["Hidden=true", "NoDisplay=true", "Terminal=true"] {
            assert!(
                parse(
                    &raw.replace("Type=Application", &format!("Type=Application\n{hidden}")),
                    Path::new("a")
                )
                .is_none()
            );
        }
    }
    #[test]
    fn packages_and_field_codes() {
        for (exec, expected) in [
            (
                "flatpak run --branch=stable org.App @@u %U @@",
                "flatpak:org.App",
            ),
            (
                "env BAMF_DESKTOP_FILE_HINT=/some/file /snap/bin/foo.bar %f",
                "snap:foo",
            ),
        ] {
            let e = parse(
                &format!("[Desktop Entry]\nType=Application\nName=Pkg\nExec={exec}"),
                Path::new("pkg"),
            )
            .unwrap();
            assert_eq!(e.package.as_deref(), Some(expected));
            assert!(!e.argv.iter().any(|s| s.starts_with('%')));
        }
    }
}
