use sha2::{Digest, Sha256};
use std::{
    io,
    path::{Path, PathBuf},
    ptr,
};
use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
use windows::{
    Win32::{
        Foundation::*,
        Security::{Authorization::*, *},
        System::{Threading::*, WindowsProgramming::GetUserNameW},
    },
    core::{HSTRING, PWSTR},
};

pub type Connection = NamedPipeServer;
pub struct Listener {
    server: Connection,
    path: PathBuf,
    sddl: HSTRING,
}
pub fn defaults() -> io::Result<(PathBuf, PathBuf)> {
    let mut buf = [0; 257];
    let mut n = buf.len() as u32;
    unsafe {
        GetUserNameW(Some(PWSTR(buf.as_mut_ptr())), &mut n)?;
    }
    let user = String::from_utf16_lossy(&buf[..n as usize - 1]).to_lowercase();
    let home = std::env::home_dir()
        .ok_or_else(|| io::Error::other("No user profile"))?
        .to_string_lossy()
        .to_lowercase();
    let hash = format!("{:x}", Sha256::digest(format!("{user}\0{home}")));
    let pipe = format!(r"\\.\pipe\opensteer-computer-use-{}", &hash[..16]);
    Ok((PathBuf::from(&pipe), PathBuf::from(format!("{pipe}-media"))))
}
fn user_acl() -> io::Result<HSTRING> {
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token)?;
        let mut n = 0;
        let _ = GetTokenInformation(token, TokenUser, None, 0, &mut n);
        let mut storage = vec![0usize; (n as usize).div_ceil(size_of::<usize>())];
        let result = GetTokenInformation(
            token,
            TokenUser,
            Some(storage.as_mut_ptr().cast()),
            n,
            &mut n,
        );
        let _ = CloseHandle(token);
        result?;
        let user = &*storage.as_ptr().cast::<TOKEN_USER>();
        let mut sid = PWSTR::null();
        ConvertSidToStringSidW(user.User.Sid, &mut sid)?;
        let text = sid.to_string();
        let _ = LocalFree(Some(HLOCAL(sid.0.cast())));
        Ok(HSTRING::from(format!(
            "D:P(A;;GA;;;{})",
            text.map_err(io::Error::other)?
        )))
    }
}
fn instance(path: &Path, sddl: &HSTRING, first: bool) -> io::Result<Connection> {
    unsafe {
        let mut sd = PSECURITY_DESCRIPTOR::default();
        ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION_1, &mut sd, None)?;
        let mut attr = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd.0,
            bInheritHandle: false.into(),
        };
        // CreateNamedPipe copies the descriptor. Never leave a gap between instances.
        let server = ServerOptions::new()
            .first_pipe_instance(first)
            .reject_remote_clients(true)
            .create_with_security_attributes_raw(path, ptr::from_mut(&mut attr).cast());
        let _ = LocalFree(Some(HLOCAL(sd.0)));
        server
    }
}
impl Listener {
    pub fn bind(path: PathBuf) -> io::Result<Self> {
        if !path.to_string_lossy().starts_with(r"\\.\pipe\") {
            return Err(io::Error::other("Expected a local named pipe"));
        }
        let sddl = user_acl()?;
        Ok(Self {
            server: instance(&path, &sddl, true)?,
            path,
            sddl,
        })
    }
    pub async fn accept(&mut self) -> io::Result<Connection> {
        self.server.connect().await?;
        let next = instance(&self.path, &self.sddl, false)?;
        Ok(std::mem::replace(&mut self.server, next))
    }
}
