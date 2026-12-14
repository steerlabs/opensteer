use serde::{Serialize, de::DeserializeOwned};
use std::io::{self, Error, ErrorKind};
use tokio::io::{AsyncRead, AsyncReadExt};

pub const MAX_FRAME: usize = 4 * 1024 * 1024;
fn invalid(message: impl ToString) -> Error {
    Error::new(ErrorKind::InvalidData, message.to_string())
}
fn checked(n: usize, limit: usize) -> io::Result<usize> {
    if n > limit {
        return Err(invalid(format!("Computer use frame exceeds {limit} bytes")));
    }
    Ok(n)
}
// JSON.stringify emits integral floats without ".0" and uses ECMAScript exponents.
struct Js;
impl serde_json::ser::Formatter for Js {
    fn write_f64<W: io::Write + ?Sized>(&mut self, w: &mut W, v: f64) -> io::Result<()> {
        w.write_all(ryu_js::Buffer::new().format(v).as_bytes())
    }
}
pub fn encode<T: Serialize>(value: &T) -> io::Result<Vec<u8>> {
    let mut buf = vec![0; 4];
    value
        .serialize(&mut serde_json::Serializer::with_formatter(&mut buf, Js))
        .map_err(invalid)?;
    let n = checked(buf.len() - 4, MAX_FRAME)? as u32;
    buf[..4].copy_from_slice(&n.to_be_bytes());
    Ok(buf)
}
pub fn decode<T: DeserializeOwned>(frame: &[u8]) -> io::Result<T> {
    let head = frame
        .get(..4)
        .ok_or_else(|| invalid("A computer use frame needs its 4-byte length"))?;
    let n = checked(
        u32::from_be_bytes(head.try_into().unwrap()) as usize,
        MAX_FRAME,
    )?;
    if frame.len() != 4 + n {
        return Err(invalid(
            "A computer use frame's length does not match its body",
        ));
    }
    serde_json::from_slice(&frame[4..]).map_err(invalid)
}
/// Clean EOF only between records. Partial prefixes and bodies are UnexpectedEof.
pub async fn read_body<R: AsyncRead + Unpin>(r: &mut R) -> io::Result<Option<Vec<u8>>> {
    read_prefixed(r, MAX_FRAME).await
}
pub(crate) async fn read_prefixed<R: AsyncRead + Unpin>(
    r: &mut R,
    limit: usize,
) -> io::Result<Option<Vec<u8>>> {
    let mut prefix = [0; 4];
    if r.read(&mut prefix[..1]).await? == 0 {
        return Ok(None);
    }
    r.read_exact(&mut prefix[1..]).await?;
    let mut buf = vec![0; checked(u32::from_be_bytes(prefix) as usize, limit)?];
    r.read_exact(&mut buf).await?;
    Ok(Some(buf))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn boundaries() {
        assert!(read_body(&mut &[][..]).await.unwrap().is_none());
        for short in [&[0, 0][..], &[0, 0, 0, 2, 123][..]] {
            assert_eq!(
                read_body(&mut &short[..]).await.unwrap_err().kind(),
                ErrorKind::UnexpectedEof
            );
        }
        for bad in [
            &[0, 0][..],
            &[0, 0, 0, 1, 0xff],
            &[0, 0, 0, 1, 123],
            &[0, 0, 0, 1, 48, 48],
            &[0, 64, 0, 1],
        ] {
            assert_eq!(
                decode::<serde_json::Value>(bad).unwrap_err().kind(),
                ErrorKind::InvalidData
            )
        }
        assert!(encode(&"x".repeat(MAX_FRAME - 2)).is_ok());
        assert!(encode(&"x".repeat(MAX_FRAME - 1)).is_err());
    }
}
