use std::{
    env, fs,
    io::{self, Error, ErrorKind},
    os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
};
use tokio::net::{UnixListener, UnixStream};
pub type Connection = UnixStream;
pub struct Listener {
    inner: UnixListener,
    path: PathBuf,
    inode: u64,
}
fn uid() -> u32 {
    unsafe { libc::geteuid() }
}
fn invalid() -> Error {
    Error::new(
        ErrorKind::PermissionDenied,
        "A private, user-owned runtime directory is required.",
    )
}
fn private(path: &Path) -> io::Result<()> {
    let m = path.symlink_metadata()?;
    if !m.is_dir() || m.uid() != uid() || m.mode() & 0o777 != 0o700 {
        return Err(invalid());
    }
    Ok(())
}
pub fn defaults() -> io::Result<(PathBuf, PathBuf)> {
    let dir = env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or_else(invalid)?;
    private(&dir)?;
    let root = dir.join("opensteer");
    Ok((
        root.join("computer-use.sock"),
        root.join("computer-use-media.sock"),
    ))
}
impl Listener {
    pub fn bind(path: PathBuf) -> io::Result<Self> {
        if !path.is_absolute() {
            return Err(invalid());
        }
        let parent = path.parent().ok_or_else(invalid)?;
        match fs::DirBuilder::new().mode(0o700).create(parent) {
            Ok(()) => {}
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
        private(parent)?;
        if let Ok(m) = path.symlink_metadata() {
            if !m.file_type().is_socket() || m.uid() != uid() {
                return Err(invalid());
            }
            match std::os::unix::net::UnixStream::connect(&path) {
                Err(e) if e.kind() == ErrorKind::ConnectionRefused => fs::remove_file(&path)?,
                _ => return Err(ErrorKind::AddrInUse.into()),
            }
        }
        let inner = UnixListener::bind(&path)?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        let inode = path.symlink_metadata()?.ino();
        Ok(Self { inner, path, inode })
    }
    pub async fn accept(&mut self) -> io::Result<Connection> {
        loop {
            let (stream, _) = self.inner.accept().await?;
            // Tokio uses SO_PEERCRED on Linux and getpeereid on Darwin.
            if stream.peer_cred()?.uid() == uid() {
                return Ok(stream);
            }
        }
    }
}
impl Drop for Listener {
    fn drop(&mut self) {
        if self
            .path
            .symlink_metadata()
            .is_ok_and(|m| m.ino() == self.inode)
        {
            let _ = fs::remove_file(&self.path);
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn only_own_private_socket() {
        let dir = env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let path = dir.join("c.sock");
        let mut socket = Listener::bind(path.clone()).unwrap();
        assert_eq!(path.metadata().unwrap().mode() & 0o777, 0o600);
        private(&dir).unwrap();
        let _client = UnixStream::connect(&path).await.unwrap();
        let _stream = socket.accept().await.unwrap();
        assert!(Listener::bind(path.clone()).is_err());
        drop(socket);
        assert!(!path.exists());
        fs::write(&path, "unrelated").unwrap();
        assert!(Listener::bind(path.clone()).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "unrelated");
        fs::remove_file(&path).unwrap();
        fs::remove_dir(&dir).unwrap();
    }
}
