use crate::{media::MediaSink, *};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use tokio::sync::{broadcast, watch};

pub const SESSION_IDLE: Duration = Duration::from_secs(600);
pub const PROCESS_IDLE: Duration = Duration::from_secs(900);

pub(crate) fn missing() -> DriverError {
    DriverError::new(ErrorCode::NoSession, "That computer use session has ended.")
}
pub(crate) fn busy() -> DriverError {
    DriverError::new(
        ErrorCode::Busy,
        "Another task is using this app or input seat.",
    )
}
pub(crate) fn denied() -> DriverError {
    DriverError::new(
        ErrorCode::AppNotAllowed,
        "This task does not have permission for that input.",
    )
}
pub(crate) struct Snapshot {
    pub id: String,
    pub revision: u64,
    pub geometry: Geometry,
    pub count: usize,
}
#[derive(Default)]
pub(crate) struct Claim {
    pub identity: Option<DesktopAppIdentity>,
    pub windows: HashMap<String, NativeWindow>,
    pub current: Option<String>,
    pub snapshots: HashMap<String, Snapshot>,
}
pub(crate) struct Session {
    pub owner: u64,
    pub run: Option<String>,
    pub used: Instant,
    pub stop: CancellationToken,
    pub apps: HashMap<String, Claim>,
    pub current: Option<String>,
    pub unknown: bool,
}
#[derive(Clone)]
pub(crate) struct Binding {
    pub owner: u64,
    pub target: CaptureTarget,
    pub source: Source,
    pub token: NativeTarget,
}
pub(crate) struct StreamEntry {
    pub binding: Binding,
    pub sources: Vec<Source>,
    pub revision: Option<u64>,
    pub token: Option<Uuid>,
    pub created: Instant,
    pub sink: MediaSink,
    pub sequence: Option<u64>,
}
pub struct SessionRegistry {
    pub(crate) sessions: HashMap<String, Session>,
    pub(crate) seat: PhysicalInputSeatLease,
    permit: Option<InputPermit>,
    pub(crate) bindings: HashMap<Uuid, Binding>,
    pub(crate) streams: HashMap<String, StreamEntry>,
    pub(crate) events: broadcast::Sender<Event>,
    pub(crate) last_used: Instant,
    status: watch::Receiver<DesktopSessionStatus>,
}
impl SessionRegistry {
    pub fn new(status: watch::Receiver<DesktopSessionStatus>) -> Self {
        let graphical_session_id = status.borrow().graphical_session_id.clone();
        Self {
            sessions: HashMap::new(),
            seat: PhysicalInputSeatLease {
                lease_id: None,
                graphical_session_id,
                state: SeatState::Free,
                holder: None,
                consent: None,
                since: now_iso(),
                reason: None,
            },
            permit: None,
            bindings: HashMap::new(),
            streams: HashMap::new(),
            // A client this far behind has stopped reading and is let go. One look at idle sessions
            // tells of each in one go, so the room is far more than anybody's sessions.
            events: broadcast::channel(1024).0,
            last_used: Instant::now(),
            status,
        }
    }
    pub fn open(&mut self, owner: u64, p: Open) -> DriverResult<SessionId> {
        if self.sessions.contains_key(&p.session_id) {
            return Err(busy());
        }
        self.sessions.insert(
            p.session_id.clone(),
            Session {
                owner,
                run: p.run_id,
                used: Instant::now(),
                stop: CancellationToken::new(),
                apps: HashMap::new(),
                current: None,
                unknown: false,
            },
        );
        Ok(SessionId {
            session_id: p.session_id,
        })
    }
    pub(crate) fn session(&mut self, owner: u64, id: &str) -> DriverResult<&mut Session> {
        let s = self
            .sessions
            .get_mut(id)
            .filter(|s| s.owner == owner)
            .ok_or_else(missing)?;
        s.used = Instant::now();
        Ok(s)
    }
    pub(crate) fn claim(
        &mut self,
        owner: u64,
        id: &str,
        app: &SessionApp,
    ) -> DriverResult<&mut Claim> {
        let key = app.identity.key();
        if self
            .sessions
            .iter()
            .any(|(sid, s)| sid != id && s.apps.contains_key(&key))
        {
            return Err(busy());
        }
        let s = self.session(owner, id)?;
        if s.apps.len() >= 8 && !s.apps.contains_key(&key) {
            return Err(DriverError::new(
                ErrorCode::Busy,
                "A session can use at most eight apps.",
            ));
        }
        let c = s.apps.entry(key.clone()).or_default();
        if c.identity.as_ref().is_some_and(|v| v != &app.identity) {
            return Err(denied());
        }
        c.identity = Some(app.identity.clone());
        s.current = Some(key);
        Ok(c)
    }
    pub fn acquire(&mut self, owner: u64, p: SeatAcquire) -> DriverResult<PhysicalInputSeatLease> {
        let status = self.status.borrow().clone();
        if status.session != DesktopSessionState::Interactive {
            return Err(DriverError::stopped());
        }
        let c = p.consent;
        if !(1..=MAX_LEASE_MS).contains(&p.ttl_ms)
            || (c.scope != SeatScope::Display && c.app_key.is_none())
            || (c.scope == SeatScope::Window) != c.window_id.is_some()
        {
            return Err(denied());
        }
        if self.session(owner, &p.session_id)?.run != p.run_id {
            return Err(denied());
        }
        let holder = SeatHolder {
            session_id: p.session_id,
            run_id: p.run_id,
        };
        if let Some(permit) = &self.permit {
            if self.seat.holder.as_ref() != Some(&holder) {
                return Err(DriverError::new(
                    ErrorCode::SeatBusy,
                    "Another task is using the input seat.",
                ));
            }
            // Invalidate all outstanding clones without publishing an intermediate free seat.
            permit.stop.cancel();
        }
        let start = chrono::Utc::now();
        let since = start.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let expires_at = (start + chrono::Duration::milliseconds(p.ttl_ms.into()))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        self.permit = Some(InputPermit {
            stop: CancellationToken::new(),
            expires: Instant::now() + Duration::from_millis(p.ttl_ms.into()),
            epoch: status.input_epoch,
            status: self.status.clone(),
        });
        self.seat = PhysicalInputSeatLease {
            lease_id: Some(Uuid::new_v4()),
            graphical_session_id: status.graphical_session_id,
            state: SeatState::Held,
            holder: Some(holder),
            consent: Some(SeatConsent {
                scope: c.scope,
                app_key: c.app_key,
                window_id: c.window_id,
                granted_at: since.clone(),
                expires_at,
            }),
            since,
            reason: None,
        };
        self.changed();
        Ok(self.seat.clone())
    }
    fn changed(&self) {
        let _ = self.events.send(Event::SeatChanged(Seat {
            seat: self.seat.clone(),
        }));
    }
    pub fn revoke(&mut self, reason: SeatReason) -> bool {
        let Some(permit) = self.permit.take() else {
            return false;
        };
        permit.stop.cancel();
        self.seat.state = match reason {
            SeatReason::PersonInput => SeatState::Yielded,
            SeatReason::Released | SeatReason::HolderEnded => SeatState::Free,
            _ => SeatState::Revoked,
        };
        self.seat.lease_id = None;
        self.seat.holder = None;
        self.seat.consent = None;
        self.seat.reason = Some(reason);
        self.seat.since = now_iso();
        self.changed();
        true
    }
    pub fn holder(&self, id: &str) -> bool {
        self.seat
            .holder
            .as_ref()
            .is_some_and(|h| h.session_id == id)
    }
    pub fn permit(
        &self,
        owner: u64,
        id: &str,
        lease: Option<Uuid>,
        app: &str,
        window: &str,
    ) -> DriverResult<InputPermit> {
        if !self.holder(id)
            || self.seat.lease_id != lease
            || self.sessions.get(id).is_none_or(|s| s.owner != owner)
        {
            return Err(denied());
        }
        let c = self.seat.consent.as_ref().ok_or_else(denied)?;
        if (c.scope != SeatScope::Display && c.app_key.as_deref() != Some(app))
            || c.window_id.as_ref().is_some_and(|v| v != window)
        {
            return Err(denied());
        }
        let p = self.permit.as_ref().ok_or_else(denied)?;
        p.check()?;
        Ok(p.clone())
    }
    pub(crate) fn invalidated(&self, epoch: u64) -> bool {
        self.permit.as_ref().is_some_and(|p| p.epoch != epoch)
    }
    pub(crate) fn expired(&self) -> bool {
        self.permit
            .as_ref()
            .is_some_and(|p| p.expires <= Instant::now())
    }
    pub(crate) fn close(&mut self, owner: u64, id: &str) -> bool {
        if self.sessions.get(id).is_none_or(|s| s.owner != owner) {
            return false;
        }
        self.sessions.remove(id).unwrap().stop.cancel();
        let matches = |s: &Source| matches!(s,Source::TaskSession{session_id,..} if session_id==id);
        self.bindings.retain(|_, b| !matches(&b.source));
        for (stream_id, entry) in &self.streams {
            if matches(&entry.binding.source) || entry.sources.iter().any(matches) {
                entry.sink.stop();
                let _ = self.events.send(Event::SourceEnded(SourceEvent {
                    stream_id: stream_id.clone(),
                    source: entry.binding.source.clone(),
                    reason: SourceReason::SessionEnded,
                }));
            }
        }
        self.holder(id) && self.revoke(SeatReason::HolderEnded)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn open(r: &mut SessionRegistry, id: &str) {
        r.open(
            1,
            Open {
                session_id: id.into(),
                run_id: None,
                thread_title: None,
            },
        )
        .unwrap();
    }
    fn registry() -> (SessionRegistry, watch::Sender<DesktopSessionStatus>) {
        let (tx, rx) = watch::channel(DesktopSessionStatus {
            session: DesktopSessionState::Interactive,
            input_epoch: 0,
            graphical_session_id: "a".into(),
        });
        let mut r = SessionRegistry::new(rx);
        open(&mut r, "a");
        open(&mut r, "b");
        (r, tx)
    }
    fn params(id: &str) -> SeatAcquire {
        SeatAcquire {
            session_id: id.into(),
            run_id: None,
            ttl_ms: 15000,
            consent: ConsentRequest {
                scope: SeatScope::Window,
                app_key: Some("app".into()),
                window_id: Some("w".into()),
            },
        }
    }
    #[test]
    fn a_client_keeps_its_place_through_a_burst_of_ended_sessions() {
        let (r, _status) = registry();
        let mut events = r.events.subscribe();
        for n in 0..500 {
            let _ = r.events.send(Event::Stopped(Stopped {
                session_id: n.to_string(),
                reason: StopReason::Idle,
            }));
        }
        assert!(matches!(events.try_recv().unwrap(), Event::Stopped(s) if s.session_id == "0"));
    }
    #[test]
    fn switching_apps_replaces_only_the_same_holders_permit() {
        let (mut r, _status) = registry();
        let first = r.acquire(1, params("a")).unwrap();
        let old = r.permit(1, "a", first.lease_id, "app", "w").unwrap();
        let mut events = r.events.subscribe();
        let mut next = params("a");
        next.ttl_ms *= 2;
        next.consent.app_key = Some("other".into());
        let second = r.acquire(1, next).unwrap();
        assert_ne!(first.lease_id, second.lease_id);
        assert!(old.check().is_err());
        assert!(r.permit(1, "a", first.lease_id, "app", "w").is_err());
        assert!(r.permit(1, "a", second.lease_id, "app", "w").is_err());
        let current = r.permit(1, "a", second.lease_id, "other", "w").unwrap();
        assert!(current.expires > old.expires);
        assert_eq!(
            events.try_recv().unwrap(),
            Event::SeatChanged(Seat {
                seat: second.clone()
            })
        );
        assert_eq!(
            r.acquire(1, params("b")).unwrap_err().code,
            ErrorCode::SeatBusy
        );
        assert_eq!(r.seat, second);
        assert!(current.check().is_ok());
        assert!(events.is_empty());
    }
    #[test]
    fn exclusive_scoped_seat_and_revocation() {
        let (mut r, status) = registry();
        let lease = r.acquire(1, params("a")).unwrap().lease_id;
        assert!(r.acquire(1, params("b")).is_err());
        for args in [
            (2, "a", "app", "w"),
            (1, "a", "other", "w"),
            (1, "a", "app", "v"),
            (1, "b", "app", "w"),
        ] {
            assert!(r.permit(args.0, args.1, lease, args.2, args.3).is_err())
        }
        let p = r.permit(1, "a", lease, "app", "w").unwrap();
        status.send_modify(|s| s.input_epoch += 1);
        assert!(p.check().is_err());
        r.revoke(SeatReason::PersonInput);
        assert_eq!(r.seat.state, SeatState::Yielded);
        let l = r.acquire(1, params("b")).unwrap().lease_id;
        let p = r.permit(1, "b", l, "app", "w").unwrap();
        assert!(r.close(1, "b"));
        assert!(p.check().is_err());
        assert!(r.seat.holder.is_none());
        status.send_modify(|s| s.session = DesktopSessionState::Locked);
        assert!(r.acquire(1, params("a")).is_err());
    }
    #[test]
    fn eight_exclusive_apps() {
        let (mut r, _) = registry();
        let app = |i: usize| SessionApp {
            access: Access::Read,
            identity: DesktopAppIdentity::Linux {
                desktop_id: None,
                package_identity: None,
                executable_identity: i.to_string(),
                display_name: "a".into(),
            },
        };
        for i in 0..8 {
            assert!(r.claim(1, "a", &app(i)).is_ok())
        }
        assert!(r.claim(1, "a", &app(8)).is_err());
        assert!(r.claim(1, "b", &app(0)).is_err());
        r.close(1, "a");
        assert!(r.claim(1, "b", &app(0)).is_ok())
    }
}
