use crate::*;

fn bounded(s: &str, n: usize) -> bool {
    !s.is_empty() && s.encode_utf16().count() <= n
}
fn id(s: &str, prefix: &str) -> bool {
    s.len() == prefix.len() + 36
        && s.get(..prefix.len())
            .is_some_and(|p| p.eq_ignore_ascii_case(prefix))
        && Uuid::parse_str(&s[prefix.len()..]).is_ok_and(|u| {
            (1..=8).contains(&u.get_version_num()) && u.get_variant() == uuid::Variant::RFC4122
        })
}
fn win(s: &str) -> bool {
    s.len() == 40
        && s.strip_prefix("win_")
            .is_some_and(|s| s.bytes().all(|b| matches!(b,b'0'..=b'9'|b'a'..=b'f'|b'-')))
}
impl DesktopAppIdentity {
    pub fn valid(&self) -> bool {
        let native = |s: &String| bounded(s, 1024) && !s.contains('\0');
        bounded(self.name(), 255)
            && match self {
                Self::Windows {
                    kind,
                    app_user_model_id,
                    package_family,
                    executable_identity,
                    publisher_identity,
                    ..
                } => {
                    native(executable_identity)
                        && [app_user_model_id, package_family, publisher_identity]
                            .into_iter()
                            .all(|v| v.as_ref().is_none_or(native))
                        && (*kind == WindowsKind::Desktop
                            || app_user_model_id.is_some()
                            || package_family.is_some())
                }
                Self::Linux {
                    desktop_id,
                    package_identity,
                    executable_identity,
                    ..
                } => {
                    native(executable_identity)
                        && desktop_id.as_ref().is_none_or(native)
                        && package_identity.as_ref().is_none_or(native)
                }
                Self::Macos {
                    bundle_id, team_id, ..
                } => {
                    bounded(bundle_id, 255)
                        && !bundle_id.contains('\0')
                        && team_id.as_ref().is_none_or(|s| {
                            s.len() == 10
                                && s.bytes()
                                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
                        })
                }
            }
    }
}
impl Action {
    fn valid(&self) -> bool {
        if matches!(self.target(),Some(Target::Element{index}) if index>=MAX_ELEMENTS) {
            return false;
        }
        match self {
            Self::Click { count, .. } => (1..=3).contains(count),
            Self::Type {
                text: Text::Plain(s),
                ..
            } => bounded(s, 20000) && !s.starts_with("crd_"),
            Self::Type {
                text: Text::Login { login_ref, .. },
                ..
            } => login_ref.strip_prefix("lgn_").is_some_and(|s| {
                s.len() == 32
                    && s.bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            }),
            Self::Key { keys } => bounded(keys, 64),
            Self::SetValue { value, .. } => value.encode_utf16().count() <= 100000,
            Self::Scroll { amount, .. } => (1..=20).contains(amount),
        }
    }
}
impl Source {
    fn valid(&self) -> bool {
        match self {
            Self::TaskSession {
                session_id,
                app_key,
            } => {
                id(session_id, "cus_")
                    && app_key
                        .as_ref()
                        .is_none_or(|s| bounded(s, MAX_SESSION_APP_KEY))
            }
            Self::OwnerView {
                view_id,
                generation,
            } => id(view_id, "cvw_") && (1..=MAX_SAFE).contains(generation),
        }
    }
    fn owner(&self) -> bool {
        matches!(self, Self::OwnerView { .. }) && self.valid()
    }
}
impl InputEvent {
    fn valid(&self) -> bool {
        let point = |x: &f64, y: &f64| (0.0..=1.0).contains(x) && (0.0..=1.0).contains(y);
        match self {
            Self::Pointer { x, y, t, .. } => point(x, y) && (0.0..=MAX_SAFE as f64).contains(t),
            Self::Mouse {
                x,
                y,
                modifiers,
                click_count,
                ..
            } => {
                point(x, y)
                    && modifiers.len() <= 5
                    && click_count.is_none_or(|c| (1..=3).contains(&c))
            }
            Self::Scroll { x, y, dx, dy } => point(x, y) && dx.abs() <= 1.0 && dy.abs() <= 1.0,
            Self::Key {
                code,
                key,
                modifiers,
                location,
                text,
                ..
            } => {
                code.encode_utf16().count() <= 100
                    && key.encode_utf16().count() <= 100
                    && modifiers.len() <= 5
                    && location.is_none_or(|n| n <= 3)
                    && text.as_ref().is_none_or(|s| bounded(s, 64))
            }
            Self::Text {
                insert,
                delete_backward,
                submit,
            } => match (insert, delete_backward, submit) {
                (Some(s), None, None) => bounded(s, 1000),
                (None, Some(1..=100), None) | (None, None, Some(true)) => true,
                _ => false,
            },
            Self::Edit { edit } => {
                let fields = [&edit.text, &edit.before, &edit.after];
                fields.iter().any(|s| !s.is_empty())
                    && fields.iter().all(|s| s.encode_utf16().count() <= 10000)
            }
            Self::Paste {
                text,
                items,
                context_id,
            } => match (text, items, context_id) {
                (Some(s), None, Some(_)) => bounded(s, 30000),
                (None, Some(items), None) => {
                    (1..=16).contains(&items.len())
                        && items.iter().map(|i| u64::from(i.size)).sum::<u64>() <= 16777216
                        && items.iter().all(|i| {
                            bounded(&i.r#type, 255)
                                && i.r#type.contains('/')
                                && i.name.as_ref().is_none_or(|s| bounded(s, 255))
                        })
                }
                _ => false,
            },
            _ => true,
        }
    }
}
impl Request {
    pub fn validate(&self) -> DriverResult<()> {
        let sources = |v: &[Source]| v.len() <= 8 && v.iter().all(Source::valid);
        let bitrate =
            |b: Option<Option<u32>>| b.flatten().is_none_or(|n| (150000..=20000000).contains(&n));
        let side = |s: u16| (320..=1920).contains(&s);
        let valid = self.id <= MAX_SAFE
            && self.timeout_ms.is_none_or(|n| (1..=120000).contains(&n))
            && match &self.method {
                Method::Hello(p) => {
                    (1..=1000).contains(&p.protocol_version)
                        && (1..=1000).contains(&p.min_protocol_version)
                        && bounded(&p.client_version, 64)
                        && p.owner_input_version != Some(0)
                        && p.video_profile != Some(0)
                }
                Method::AppsInstalled(p) => {
                    (1..=100).contains(&p.limit) && p.offset <= MAX_SAFE as usize
                }
                Method::AppResolve(p) => bounded(&p.app, 4096),
                Method::SessionOpen(p) => {
                    id(&p.session_id, "cus_")
                        && p.run_id.as_ref().is_none_or(|s| id(s, "run_"))
                        && p.thread_title
                            .as_ref()
                            .is_none_or(|s| s.encode_utf16().count() <= 240)
                }
                Method::SessionClose(p) => id(&p.session_id, "cus_"),
                Method::SessionWindows(p) => id(&p.session_id, "cus_") && p.app.identity.valid(),
                Method::SessionBind(p) => {
                    id(&p.session_id, "cus_")
                        && p.app.identity.valid()
                        && p.window_id.as_deref().is_none_or(win)
                }
                Method::SessionObserve(p) => {
                    id(&p.session_id, "cus_") && p.app.identity.valid() && bounded(&p.window, 128)
                }
                Method::SessionAct(p) => {
                    id(&p.session_id, "cus_")
                        && p.app.identity.valid()
                        && bounded(&p.window, 128)
                        && p.snapshot.as_ref().is_none_or(|s| bounded(s, 64))
                        && (1..=MAX_ACTIONS).contains(&p.actions.len())
                        && p.actions.iter().all(Action::valid)
                }
                Method::WindowResolve(WindowQuery::App { app })
                | Method::ViewWindows(View { app }) => app.valid(),
                Method::WindowResolve(WindowQuery::Id { window_id }) => win(window_id),
                Method::SeatAcquire(p) => {
                    id(&p.session_id, "cus_")
                        && p.run_id.as_ref().is_none_or(|s| id(s, "run_"))
                        && (1..=MAX_LEASE_MS).contains(&p.ttl_ms)
                        && p.consent.app_key.as_ref().is_none_or(|s| bounded(s, 1100))
                        && p.consent.window_id.as_deref().is_none_or(win)
                }
                Method::DisplayResolve(p) => {
                    p.source.valid()
                        && p.owner_input_version != Some(0)
                        && p.expected_window_id.as_deref().is_none_or(win)
                }
                Method::DisplayStart(p) => {
                    id(&p.stream_id, "dsp_")
                        && sources(&p.sources)
                        && side(p.max_long_side)
                        && (1..=60).contains(&p.max_fps)
                        && bitrate(p.max_bitrate)
                        && (p.target.kind == TargetKind::MacWindow) == p.target.platform.is_none()
                        && p.target.editing_version.is_none_or(|n| n == 1)
                }
                Method::DisplayDemand(p) => {
                    id(&p.stream_id, "dsp_")
                        && p.revision <= MAX_SAFE
                        && sources(&p.sources)
                        && bitrate(p.max_bitrate)
                        && p.max_long_side.is_none_or(side)
                        && p.warm.as_ref().is_none_or(|w| {
                            !w.sources.is_empty()
                                && sources(&w.sources)
                                && (1..=30000).contains(&w.duration_ms)
                        })
                }
                Method::DisplayRefresh(p) | Method::DisplayStop(p) => id(&p.stream_id, "dsp_"),
                Method::DisplayInput(p) => {
                    id(&p.stream_id, "dsp_")
                        && p.source.owner()
                        && (1..=MAX_SAFE).contains(&p.geometry)
                        && p.sequence <= MAX_SAFE
                        && (1..=64).contains(&p.events.len())
                        && p.events.iter().all(InputEvent::valid)
                }
                Method::DisplayInputReset(p) => id(&p.stream_id, "dsp_") && p.source.owner(),
                _ => true,
            };
        if valid {
            Ok(())
        } else {
            Err(DriverError::failed("Invalid driver request."))
        }
    }
}
