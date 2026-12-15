//! Treat a missing login manager or a lost system bus as unknown. An X
//! connection can remain usable while the desktop is locked or switched away.
use driver_core::*;
use futures_util::StreamExt;
use std::time::Duration;
use tokio::sync::watch;
use zbus::{Connection, Proxy, proxy::CacheProperties, zvariant::OwnedObjectPath};

pub fn initial() -> DesktopSessionStatus {
    DesktopSessionStatus {
        graphical_session_id: std::env::var("XDG_SESSION_ID")
            .ok()
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .unwrap_or_else(|| "linux".into()),
        session: DesktopSessionState::Unknown,
        input_epoch: 0,
    }
}

// The picker and video must survive pointer motion, but still detect even a
// coalesced lock/unlock. Only the input watch includes physical takeovers.
pub struct Signals {
    pub login: watch::Sender<DesktopSessionStatus>,
    pub input: watch::Sender<DesktopSessionStatus>,
}
impl Signals {
    fn send_if_modified(&self, change: impl Fn(&mut DesktopSessionStatus) -> bool) {
        self.input.send_if_modified(&change);
        self.login.send_if_modified(change);
    }
}

pub fn yield_input(tx: &watch::Sender<DesktopSessionStatus>) {
    tx.send_modify(|s| s.input_epoch += 1);
}

fn update(tx: &Signals, state: DesktopSessionState) {
    tx.send_if_modified(|s| {
        if s.session == state {
            return false;
        }
        s.session = state;
        s.input_epoch += 1;
        true
    });
}

async fn login() -> zbus::Result<Proxy<'static>> {
    let bus = Connection::system().await?;
    let manager = Proxy::new(
        &bus,
        "org.freedesktop.login1",
        "/org/freedesktop/login1",
        "org.freedesktop.login1.Manager",
    )
    .await?;
    let path: OwnedObjectPath = if let Some(id) = std::env::var("XDG_SESSION_ID")
        .ok()
        .filter(|s| !s.is_empty())
    {
        manager.call("GetSession", &(id,)).await?
    } else {
        manager
            .call("GetSessionByPID", &(std::process::id(),))
            .await?
    };
    zbus::proxy::Builder::<Proxy>::new(&bus)
        .destination("org.freedesktop.login1")?
        .path(path)?
        .interface("org.freedesktop.login1.Session")?
        .cache_properties(CacheProperties::No)
        .build()
        .await
}

async fn refresh(proxy: &Proxy<'_>, tx: &Signals) -> zbus::Result<()> {
    let (active, locked) = tokio::try_join!(
        proxy.get_property::<bool>("Active"),
        proxy.get_property::<bool>("LockedHint")
    )?;
    update(
        tx,
        if !active {
            DesktopSessionState::Inactive
        } else if locked {
            DesktopSessionState::Locked
        } else {
            DesktopSessionState::Interactive
        },
    );
    Ok(())
}
async fn listen(
    tx: &Signals,
    ready: &mut Option<tokio::sync::oneshot::Sender<()>>,
) -> zbus::Result<()> {
    let session = login().await?;
    let mut lock = session.receive_signal("Lock").await?;
    let mut unlock = session.receive_signal("Unlock").await?;
    let props = zbus::fdo::PropertiesProxy::builder(session.connection())
        .destination("org.freedesktop.login1")?
        .path(session.path())?
        .build()
        .await?;
    let mut changes = props.receive_properties_changed().await?;
    let id = session.get_property::<String>("Id").await?;
    if !id.is_empty() && id.len() <= 128 {
        tx.send_if_modified(|s| {
            if s.graphical_session_id == id {
                return false;
            }
            s.graphical_session_id.clone_from(&id);
            s.input_epoch += 1;
            true
        });
    }
    refresh(&session, tx).await?;
    if let Some(ready) = ready.take() {
        let _ = ready.send(());
    }
    let mut locking = false;
    loop {
        tokio::select! {
            biased;
            _=tx.login.closed()=>return Ok(()),
            msg=lock.next()=>{
                if msg.is_none(){break;}
                locking=true;
                update(tx,DesktopSessionState::Locked);
                continue;
            }
            msg=unlock.next()=>{if msg.is_none(){break;} locking=false;}
            msg=changes.next()=>{
                let Some(msg)=msg else {break;};
                if let Ok(args)=msg.args() {
                    let values=args.changed_properties();
                    // Preserve a lock/inactive transition even if the round trip
                    // below already sees an unlocked session.
                    if values.get("LockedHint").and_then(|v|bool::try_from(v).ok())==Some(true) {
                        update(tx,DesktopSessionState::Locked);
                        locking=false;
                    }
                    if values.get("Active").and_then(|v|bool::try_from(v).ok())==Some(false) {
                        update(tx,DesktopSessionState::Inactive);
                    }
                }
            }
            _=tokio::time::sleep(Duration::from_secs(2))=>{}
        }
        if !locking
            && !matches!(
                tokio::time::timeout(Duration::from_millis(750), refresh(&session, tx)).await,
                Ok(Ok(()))
            )
        {
            break;
        }
    }
    Ok(())
}
pub async fn monitor(tx: Signals, ready: tokio::sync::oneshot::Sender<()>) {
    let mut ready = Some(ready);
    loop {
        tokio::select! {
            _=tx.login.closed()=>return,
            _=listen(&tx,&mut ready)=>{}
        }
        update(&tx, DesktopSessionState::Unknown);
        if let Some(ready) = ready.take() {
            let _ = ready.send(());
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takeover_spares_the_picker_and_capture_but_lock_invalidates_both() {
        let (login, view) = watch::channel(initial());
        let (input, seat) = watch::channel(view.borrow().clone());
        let tx = Signals { login, input };
        yield_input(&tx.input);
        assert_eq!(seat.borrow().input_epoch, 1);
        assert!(!view.has_changed().unwrap());
        update(&tx, DesktopSessionState::Locked);
        update(&tx, DesktopSessionState::Interactive);
        assert_eq!(view.borrow().input_epoch, 2);
        assert_eq!(seat.borrow().input_epoch, 3);
    }
}
