use driver_core::*;

pub fn select(session: &str, wayland: &str) -> DriverBackend {
    if session.eq_ignore_ascii_case("wayland")
        || (!session.eq_ignore_ascii_case("x11") && !wayland.is_empty())
    {
        DriverBackend::LinuxWayland
    } else {
        DriverBackend::LinuxX11
    }
}

#[derive(Default, Clone, Copy)]
pub struct Features {
    pub window: bool,
    pub display: bool,
    pub input: bool,
    pub tree: bool,
    pub apps: bool,
}

impl Features {
    // Portal source IDs identify owner selections, never AT-SPI task windows.
    pub fn task_windows(self, backend: DriverBackend) -> bool {
        self.window && backend == DriverBackend::LinuxX11
    }

    // Wayland portals do not expose physical mouse/keyboard takeover events, so shared
    // desktop input stays unavailable on Wayland rather than breaking the yield guarantee.
    pub fn shared_input(self, backend: DriverBackend) -> bool {
        self.input && backend == DriverBackend::LinuxX11
    }

    pub fn capabilities(self, backend: DriverBackend) -> DriverCapabilities {
        let task_windows = self.task_windows(backend);
        let shared_input = self.shared_input(backend);
        let owner_views = self.window || self.display;
        let mut scopes = Vec::new();
        if task_windows {
            scopes.push(CaptureScope::Window);
        }
        if self.display {
            scopes.push(CaptureScope::Display);
        }
        DriverCapabilities {
            backend,
            capture: CaptureCapabilities {
                scopes,
                occluded_windows: task_windows,
                video: task_windows,
                consent: if backend == DriverBackend::LinuxWayland {
                    Consent::PerSession
                } else {
                    Consent::None
                },
            },
            input: InputCapabilities {
                scope: if shared_input {
                    InputScope::SharedDesktop
                } else {
                    InputScope::None
                },
                background_control: false,
                shared_desktop_input: shared_input,
                elevated_targets: false,
            },
            accessibility_tree: self.tree,
            apps: AppsCapabilities {
                installed: self.apps,
                launch: self.apps,
            },
            owner_input: owner_views && shared_input,
            owner_views,
            apple: AppleCapabilities::default(),
        }
    }
}

/// The consent state is separate from what the portal implements. A closed
/// grant returns to the picker, and a paused EI seat still permits viewing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PortalState {
    Unavailable,
    Picker,
    View,
    Control,
}
impl PortalState {
    pub fn from_grant(f: Features, open: bool, devices: bool) -> Self {
        if !f.display && !f.window {
            Self::Unavailable
        } else if !open {
            Self::Picker
        } else if f.input && devices {
            Self::Control
        } else {
            Self::View
        }
    }
    pub fn reusable(self, control: bool) -> bool {
        self == Self::Control || (!control && self == Self::View)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Region {
    pub id: Option<String>,
    pub rect: Rect,
}
impl Region {
    pub fn matches(&self, other: &Self) -> bool {
        match (&self.id, &other.id) {
            (Some(a), Some(b)) => !a.is_empty() && a == b,
            _ => self.rect == other.rect,
        }
    }
}

// Owner input is normalized, inclusive of the bottom/right edges.
pub fn point(r: Rect, x: f64, y: f64) -> DriverResult<Point> {
    let axis = |p: f64, length: f64| (p * length).floor().min(length - 1.);
    let p = Point {
        x: r.x + axis(x, r.width),
        y: r.y + axis(y, r.height),
    };
    if (0.0..=1.).contains(&x) && (0.0..=1.).contains(&y) && r.contains(p) {
        Ok(p)
    } else {
        Err(DriverError::stale())
    }
}

#[derive(Default)]
pub struct Surface {
    pub generation: u32,
    previous: Option<(Rect, Size, u64)>,
}
impl Surface {
    pub fn update(&mut self, rect: Rect, size: Size, revision: u64) -> bool {
        let next = (rect, size, revision);
        if self.previous == Some(next) {
            return false;
        }
        self.generation = self.generation.saturating_add(1);
        self.previous = Some(next);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn session_precedence_and_probes() {
        assert_eq!(select("X11", "wayland-0"), DriverBackend::LinuxX11);
        assert_eq!(select("", ""), DriverBackend::LinuxX11);
        assert_eq!(select("", "wayland-0"), DriverBackend::LinuxWayland);
        assert_eq!(select("WAYLAND", ""), DriverBackend::LinuxWayland);
        for backend in [DriverBackend::LinuxX11, DriverBackend::LinuxWayland] {
            for input in [false, true] {
                for window in [false, true] {
                    let c = Features {
                        input,
                        window,
                        ..Default::default()
                    }
                    .capabilities(backend);
                    assert_eq!(
                        c.capture.video,
                        window && backend == DriverBackend::LinuxX11
                    );
                    assert_eq!(
                        c.input.shared_desktop_input,
                        input && backend == DriverBackend::LinuxX11
                    );
                    assert_eq!(
                        c.owner_input,
                        input && window && backend == DriverBackend::LinuxX11
                    );
                    assert!(!c.input.background_control);
                    assert_eq!(
                        c.capture.occluded_windows,
                        window && backend == DriverBackend::LinuxX11
                    );
                }
            }
        }
    }
    #[test]
    fn wayland_portal_sources_do_not_enable_task_capture() {
        for tree in [false, true] {
            for window in [false, true] {
                for display in [false, true] {
                    let c = Features {
                        tree,
                        window,
                        display,
                        ..Default::default()
                    }
                    .capabilities(DriverBackend::LinuxWayland);
                    assert_eq!(c.accessibility_tree, tree);
                    assert_eq!(c.owner_views, window || display);
                    assert_eq!(c.capture.scopes.contains(&CaptureScope::Display), display);
                    assert!(!c.capture.scopes.contains(&CaptureScope::Window));
                    assert!(!c.capture.video);
                    assert!(!c.capture.occluded_windows);
                    assert!(!c.input.shared_desktop_input);
                    assert_eq!(c.input.scope, InputScope::None);
                    assert!(!c.owner_input);
                }
            }
        }
    }
    #[test]
    fn portal_consent_and_device_lifetime() {
        use PortalState::*;
        let mut f = Features::default();
        assert_eq!(PortalState::from_grant(f, false, false), Unavailable);
        f.display = true;
        assert_eq!(PortalState::from_grant(f, false, false), Picker);
        let view = PortalState::from_grant(f, true, false);
        assert_eq!(view, View);
        assert!(view.reusable(false) && !view.reusable(true));
        f.input = true;
        assert_eq!(PortalState::from_grant(f, true, false), View);
        let control = PortalState::from_grant(f, true, true);
        assert_eq!(control, Control);
        assert!(control.reusable(true) && control.reusable(false));
        assert_eq!(PortalState::from_grant(f, false, true), Picker);
    }
    #[test]
    fn mapping_requires_the_selected_region() {
        let r = Rect {
            x: -1280.,
            y: 50.,
            width: 1280.,
            height: 720.,
        };
        let a = Region {
            id: Some("A".into()),
            rect: r,
        };
        let mut b = a.clone();
        b.id = Some("B".into());
        assert!(!a.matches(&b));
        b.id = None;
        assert!(a.matches(&b));
        b.rect.x = 0.;
        assert!(!a.matches(&b));
        b.id = a.id.clone();
        assert!(a.matches(&b));
        assert_eq!(point(r, 1., 1.).unwrap(), Point { x: -1., y: 769. });
        assert_eq!(point(r, 0.5, 0.).unwrap(), Point { x: -640., y: 50. });
        assert!(point(r, 1.1, 0.).is_err());
    }
    #[test]
    fn origin_resize_and_remap_invalidate_input() {
        let mut surface = Surface::default();
        let size = Size {
            width: 200,
            height: 100,
        };
        let mut r = Rect {
            x: 0.,
            y: 0.,
            width: 400.,
            height: 200.,
        };
        assert!(surface.update(r, size, 0));
        assert!(!surface.update(r, size, 0));
        r.x = 10.;
        assert!(surface.update(r, size, 0));
        assert!(surface.update(r, Size { width: 100, ..size }, 0));
        assert!(surface.update(r, Size { width: 100, ..size }, 1));
        assert_eq!(surface.generation, 4);
    }
}
