#!/usr/bin/env python3
"""Managed Cloud Computer adopting-boot controller.

Waits for an Opensteer Account transfer aimed at this Cloud Computer, downloads
the sealed archive from the computer Opensteer moves from (over the Deployment's
own address, with the claim's download token) to private root-only storage, invokes the local Docker/Host
ops wrapper to run `deployment-transfer adopt` and start the Host, waits until
the Host confirms completion at the Account, and then removes the downloaded
archive and secrets.

While the computer Opensteer moves from still works, it may offer this Home's own files: they are
brought over in the background (`receive`), and the archive that follows carries what is left.

Every phase transition is persisted atomically under `<home-dir>/boot/adopt/` so
reboots or crashes resume safely without ever wiping a Home whose transfer
completion at the Account may already have succeeded.

Exit codes:
  0  Adoption completed and the Host confirmed it is the main computer.
  78 Adoption was called off by the Account (401/403/404), or the Account acknowledged that
     this Cloud Computer is not holding Opensteer; do not spin-retry.
  1  Transient/unrecoverable error, including a not-holding report the Account has not
     acknowledged yet (kept on disk and sent again by the next run); systemd restarts with backoff.
"""

from __future__ import annotations

import argparse
import base64
import datetime as dt
import errno
import hashlib
import http.client
import json
import os
import random
import re
import shutil
import signal
import ssl
import stat
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

CLOUD_COMPUTER_ID_RE = re.compile(
    r"^cc_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
)
DEPLOYMENT_ID_RE = re.compile(
    r"^dep_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)
OIDC_CLIENT_ID_RE = re.compile(r"^occ_[0-9a-f-]{36}$")
OIDC_CLIENT_SECRET_RE = re.compile(r"^ocs_[A-Za-z0-9_-]{43}$")
COMPLETION_TOKEN_RE = re.compile(r"^otc_[A-Za-z0-9_-]{43}$")
DOWNLOAD_TOKEN_RE = re.compile(r"^otd_[A-Za-z0-9_-]{43}$")
CONTENT_RANGE_RE = re.compile(r"^bytes ([0-9]+)-([0-9]+)/([0-9]+)$")
DATA_KEY_RE = re.compile(r"^[A-Za-z0-9+/]{43}=$")
ACCOUNT_ORIGIN_RE = re.compile(r"^https://[a-zA-Z0-9.-]+(:[0-9]+)?$")
CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")

MAX_CLAIM_RESPONSE_BYTES = 131_072
DOWNLOAD_CHUNK_BYTES = 256 * 1024
CLAIM_REQUEST_TIMEOUT_SECONDS = 30
DOWNLOAD_TIMEOUT_SECONDS = 60
# While files arrive the archive may follow any moment, and people wait for it.
RECEIVING_POLL_SECONDS = 4.0
RECEIVED_AGAIN_SECONDS = 20.0

EXIT_OK = 0
EXIT_ERROR = 1
EXIT_CALLED_OFF = 78

_STOP_EVENT = threading.Event()


class ShutdownRequested(Exception):
    """Raised when SIGTERM/SIGINT asks the controller to stop cleanly."""


class AdoptValidationError(Exception):
    """Raised when Account or local state fails strict validation."""


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        return None


def log(message: str) -> None:
    sys.stderr.write(f"[managed-adopt] {message}\n")
    sys.stderr.flush()


def _install_signal_handlers() -> None:
    def _handle(signum: int, _frame: Any) -> None:
        _STOP_EVENT.set()

    signal.signal(signal.SIGTERM, _handle)
    signal.signal(signal.SIGINT, _handle)


def sleep_interruptible(seconds: float) -> None:
    if seconds <= 0:
        if _STOP_EVENT.is_set():
            raise ShutdownRequested()
        return
    if _STOP_EVENT.wait(seconds):
        raise ShutdownRequested()


def check_shutdown() -> None:
    if _STOP_EVENT.is_set():
        raise ShutdownRequested()


def sync_dir(path: Path) -> None:
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def ensure_private_dir(path: Path) -> None:
    if path.is_symlink():
        raise AdoptValidationError(f"{path} must not be a symlink")
    if not path.exists():
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not path.is_dir() or path.is_symlink():
        raise AdoptValidationError(f"{path} must be a real directory")
    os.chmod(path, 0o700)
    sync_dir(path.parent)


def write_private_file(path: Path, data: bytes, mode: int = 0o600) -> None:
    tmp = path.with_name(f"{path.name}.new")
    nofollow = getattr(os, "O_NOFOLLOW", 0)
    try:
        os.unlink(tmp)
    except FileNotFoundError:
        pass
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | nofollow, mode)
    try:
        os.fchmod(fd, mode)
        view = memoryview(data)
        written = 0
        while written < len(view):
            written += os.write(fd, view[written:])
        os.fsync(fd)
    except BaseException:
        os.close(fd)
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    os.close(fd)
    os.replace(tmp, path)
    sync_dir(path.parent)


def read_regular_text(path: Path, *, require_private: bool = False) -> str:
    nofollow = getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(path, os.O_RDONLY | nofollow)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise AdoptValidationError(f"{path} must be a regular file")
        if require_private and (st.st_mode & 0o077) != 0:
            raise AdoptValidationError(f"{path} must be private (mode 0600 or 0400)")
        chunks: list[bytes] = []
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            chunks.append(chunk)
        return b"".join(chunks).decode("utf-8")
    finally:
        os.close(fd)


def parse_iso_timestamp(value: Any, label: str) -> float:
    if not isinstance(value, str) or not value or CONTROL_CHARS_RE.search(value):
        raise AdoptValidationError(f"Invalid {label} timestamp")
    normalized = value[:-1] + "+00:00" if value.endswith("Z") else value
    try:
        parsed = dt.datetime.fromisoformat(normalized)
    except ValueError as error:
        raise AdoptValidationError(f"Invalid {label} timestamp") from error
    if parsed.tzinfo is None:
        raise AdoptValidationError(f"{label} timestamp must include timezone offset")
    return parsed.timestamp()


def validate_https_url(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value or len(value) > 4096 or CONTROL_CHARS_RE.search(value):
        raise AdoptValidationError(f"Invalid {label}")
    parsed = urllib.parse.urlsplit(value)
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
        raise AdoptValidationError(f"{label} must be an HTTPS URL without embedded credentials")
    return value


def validate_claim(raw: Any, expected_deployment_id: str) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise AdoptValidationError("Claim must be a JSON object")
    transfer_id = raw.get("transferId")
    if (
        not isinstance(transfer_id, str)
        or not (1 <= len(transfer_id) <= 128)
        or CONTROL_CHARS_RE.search(transfer_id)
    ):
        raise AdoptValidationError("Invalid claim transferId")
    deployment_id = raw.get("deploymentId")
    if not isinstance(deployment_id, str) or not DEPLOYMENT_ID_RE.match(deployment_id):
        raise AdoptValidationError("Invalid claim deploymentId")
    if deployment_id != expected_deployment_id:
        raise AdoptValidationError(
            f"Claim deploymentId {deployment_id} does not match expected {expected_deployment_id}"
        )
    from_epoch = raw.get("fromEpoch")
    if isinstance(from_epoch, bool) or not isinstance(from_epoch, int) or from_epoch < 1:
        raise AdoptValidationError("Invalid claim fromEpoch")
    completion_token = raw.get("completionToken")
    if not isinstance(completion_token, str) or not COMPLETION_TOKEN_RE.match(completion_token):
        raise AdoptValidationError("Invalid claim completionToken")
    claim_expires_at = raw.get("claimExpiresAt")
    parse_iso_timestamp(claim_expires_at, "claimExpiresAt")

    archive = raw.get("archive")
    if not isinstance(archive, dict):
        raise AdoptValidationError("Claim archive must be an object")
    size_bytes = archive.get("sizeBytes")
    if isinstance(size_bytes, bool) or not isinstance(size_bytes, int) or size_bytes < 1:
        raise AdoptValidationError("Invalid claim archive.sizeBytes")
    manifest = archive.get("manifest")
    if not isinstance(manifest, dict):
        raise AdoptValidationError("Invalid claim archive.manifest")
    archive_id = manifest.get("archiveId")
    if (
        not isinstance(archive_id, str)
        or not (1 <= len(archive_id) <= 128)
        or CONTROL_CHARS_RE.search(archive_id)
    ):
        raise AdoptValidationError("Invalid claim archive.manifest.archiveId")
    data_key = archive.get("dataKey")
    if not isinstance(data_key, str) or not DATA_KEY_RE.match(data_key):
        raise AdoptValidationError("Invalid claim archive.dataKey")
    try:
        decoded_key = base64.b64decode(data_key, validate=True)
    except Exception as error:
        raise AdoptValidationError("Invalid base64 archive.dataKey") from error
    if len(decoded_key) != 32:
        raise AdoptValidationError("archive.dataKey must decode to 32 bytes")
    url = validate_https_url(archive.get("url"), "archive.url")
    download_token = archive.get("downloadToken")
    if not isinstance(download_token, str) or not DOWNLOAD_TOKEN_RE.match(download_token):
        raise AdoptValidationError("Invalid claim archive.downloadToken")

    return {
        "transferId": transfer_id,
        "deploymentId": deployment_id,
        "fromEpoch": from_epoch,
        "archiveId": archive_id,
        "sizeBytes": size_bytes,
        "url": url,
        "claimExpiresAt": claim_expires_at,
        "completionToken": completion_token,
        "dataKey": data_key,
        "downloadToken": download_token,
    }


def validate_copy(raw: Any, expected_deployment_id: str) -> dict[str, Any] | None:
    """The offer of this Home's own files; its last reader checks the rest (`receive`)."""
    if not isinstance(raw, dict) or raw.get("deploymentId") != expected_deployment_id:
        return None
    copies = raw.get("copies")
    if not isinstance(raw.get("transferId"), str) or not isinstance(copies, list) or not copies:
        return None
    for copy in copies:
        validate_https_url(copy.get("url") if isinstance(copy, dict) else None, "copy.url")
    return raw


def make_ssl_context() -> ssl.SSLContext:
    ca_bundle = os.environ.get("CURL_CA_BUNDLE") or None
    context = ssl.create_default_context(cafile=ca_bundle)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    return context


def parse_retry_after(header_value: str | None) -> float | None:
    if not header_value:
        return None
    try:
        seconds = float(header_value.strip())
    except ValueError:
        return None
    return max(1.0, min(seconds, 300.0))


class AdoptionController:
    def __init__(self, args: argparse.Namespace) -> None:
        self.home_dir = Path(args.home_dir)
        self.adopt_dir = self.home_dir / "boot" / "adopt"
        self.state_path = self.adopt_dir / "state.json"
        self.claim_path = self.adopt_dir / "claim.json"
        self.token_path = self.adopt_dir / "completion.token"
        self.data_key_path = self.adopt_dir / "data.key"
        self.download_token_path = self.adopt_dir / "download.token"
        self.archive_path = self.adopt_dir / "archive.sealed"
        self.archive_part_path = self.adopt_dir / "archive.sealed.part"
        # The Home's files a move brought before its archive (managed-adopt.sh's arrived_dir).
        self.arrived_dir = self.home_dir / "boot" / "arrived"
        # Where managed-adopt.sh puts the Host user's copies of the data key and completion token
        # while the adopt tool runs; removed after every adopt, on resume and on completion.
        self.run_copies_dir = self.adopt_dir / "run"

        origin = args.account_origin.rstrip("/")
        if not ACCOUNT_ORIGIN_RE.match(origin):
            raise AdoptValidationError("Invalid accountOrigin")
        if not CLOUD_COMPUTER_ID_RE.match(args.cloud_computer_id):
            raise AdoptValidationError("Invalid cloudComputerId")
        if not DEPLOYMENT_ID_RE.match(args.adopts_deployment_id):
            raise AdoptValidationError("Invalid adoptsDeploymentId")
        if not OIDC_CLIENT_ID_RE.match(args.oidc_client_id):
            raise AdoptValidationError("Invalid oidcClientId")

        self.account_origin = origin
        self.cloud_computer_id = args.cloud_computer_id
        self.adopts_deployment_id = args.adopts_deployment_id
        self.oidc_client_id = args.oidc_client_id
        self.oidc_client_secret = read_regular_text(Path(args.oidc_client_secret_file)).strip()
        if not OIDC_CLIENT_SECRET_RE.match(self.oidc_client_secret):
            raise AdoptValidationError("Invalid OIDC client secret")

        self.ops_cmd = str(args.ops_cmd)
        self.poll_interval = float(args.poll_interval_seconds)
        self.poll_jitter = float(args.poll_jitter_seconds)
        self.host_poll_interval = float(args.host_poll_interval_seconds)
        self.expiry_margin = float(args.expiry_margin_seconds)
        self.max_backoff = float(args.max_backoff_seconds)
        # The files that arrive before the archive: the running `receive` and the transfer it is for.
        self.receiving: subprocess.Popen[str] | None = None
        self.receiving_transfer: str | None = None
        self.receive_failures = 0
        self.next_receive = 0.0
        self.asks_for_copies = True
        self.ssl_context = make_ssl_context()
        # Neither the Account's answers nor the archive download follow a redirect: the download
        # token must never leave the address the claim named.
        self.claim_opener = urllib.request.build_opener(
            urllib.request.HTTPSHandler(context=self.ssl_context),
            _NoRedirectHandler(),
        )
        # Named, because Cloudflare, which stands before every Connect address, refuses Python's own
        # name for its client (error 1010): the archive then never arrived.
        self.claim_opener.addheaders = [("User-Agent", "opensteer-home")]

    def _basic_auth_header(self) -> str:
        raw = f"{self.oidc_client_id}:{self.oidc_client_secret}".encode("utf-8")
        return "Basic " + base64.b64encode(raw).decode("ascii")

    def _poll_claim(self) -> tuple[str, Any]:
        """POST /v1/cloud-computers/:id/transfer/claim.

        Returns one of:
          ("claim", validated_claim_dict)
          ("none", offered_copy_or_none)
          ("called_off", http_status)
          ("retry", retry_after_seconds_or_none)
        """
        url = f"{self.account_origin}/v1/cloud-computers/{self.cloud_computer_id}/transfer/claim"
        request = urllib.request.Request(
            url,
            data=(
                b'{"archive":"source","copies":true}'
                if self.asks_for_copies
                else b'{"archive":"source"}'
            ),
            method="POST",
            headers={
                "Authorization": self._basic_auth_header(),
                "Content-Type": "application/json",
                "Accept": "application/json",
            },
        )
        try:
            with self.claim_opener.open(request, timeout=CLAIM_REQUEST_TIMEOUT_SECONDS) as response:
                status = response.status
                body = response.read(MAX_CLAIM_RESPONSE_BYTES + 1)
                if len(body) > MAX_CLAIM_RESPONSE_BYTES:
                    log("Account transfer/claim response exceeded maximum size; retrying.")
                    return ("retry", None)
                if status != 200:
                    log(f"Account transfer/claim returned unexpected HTTP {status}; retrying.")
                    return ("retry", None)
                payload = json.loads(body.decode("utf-8"))
        except urllib.error.HTTPError as error:
            status = error.code
            retry_after = parse_retry_after(error.headers.get("Retry-After") if error.headers else None)
            try:
                error.read()
            except Exception:
                pass
            if status in (401, 403, 404):
                log(f"Account refused transfer/claim with HTTP {status}; adoption called off.")
                return ("called_off", status)
            if status == 400 and self.asks_for_copies:
                # An Account from before copies refuses the question.
                self.asks_for_copies = False
                return ("retry", 1.0)
            if status == 429:
                log(f"Account rate-limited transfer/claim (HTTP 429); waiting.")
                return ("retry", retry_after or min(60.0, self.max_backoff))
            log(f"Account transfer/claim returned HTTP {status}; retrying.")
            return ("retry", retry_after)
        except (urllib.error.URLError, http.client.HTTPException, OSError, json.JSONDecodeError) as error:
            log(f"Account transfer/claim request failed ({type(error).__name__}); retrying.")
            return ("retry", None)

        if not isinstance(payload, dict) or "claim" not in payload:
            log("Account transfer/claim response was malformed; retrying.")
            return ("retry", None)
        if payload["claim"] is None:
            try:
                return ("none", validate_copy(payload.get("copy"), self.adopts_deployment_id))
            except AdoptValidationError as error:
                log(f"Account offered files at an invalid address ({error}).")
                return ("none", None)
        try:
            validated = validate_claim(payload["claim"], self.adopts_deployment_id)
        except AdoptValidationError as error:
            log(f"Account returned invalid transfer claim ({error}); retrying.")
            return ("retry", None)
        return ("claim", validated)

    def _download_archive(self, url: str, expected_size: int) -> tuple[str, str | None]:
        """Streams `url` to `archive.sealed.part`, checks exact `expected_size`, and renames.

        The source's Host answers it with the claim's download token and never by a redirect. A
        part left by a dropped connection is continued with `Range`; an answer that does not
        continue it starts the file over.

        Returns:
          ("ok", None)
          ("reclaim", reason)  — refused (401/403/404/410): the claim is asked for again
          ("retry", reason)    — transient error or size mismatch
        """
        validate_https_url(url, "archive.url")
        try:
            token = read_regular_text(self.download_token_path, require_private=True).strip()
        except Exception:
            return ("reclaim", "the download token is missing")
        if not DOWNLOAD_TOKEN_RE.match(token):
            return ("reclaim", "the download token is invalid")
        nofollow = getattr(os, "O_NOFOLLOW", 0)
        try:
            part = os.lstat(self.archive_part_path)
            have = part.st_size if stat.S_ISREG(part.st_mode) and part.st_size < expected_size else 0
            if have == 0:
                self._unlink_quiet(self.archive_part_path)
        except FileNotFoundError:
            have = 0
        headers = {
            "Authorization": f"Bearer {token}",
            "Accept": "application/octet-stream",
            "Accept-Encoding": "identity",
        }
        if have > 0:
            headers["Range"] = f"bytes={have}-"
        request = urllib.request.Request(url, method="GET", headers=headers)
        bytes_written = 0
        try:
            with self.claim_opener.open(request, timeout=DOWNLOAD_TIMEOUT_SECONDS) as response:
                if response.status == 206 and have > 0:
                    content_range = CONTENT_RANGE_RE.match(
                        (response.headers.get("Content-Range") or "").strip()
                    )
                    if (
                        content_range is None
                        or int(content_range.group(1)) != have
                        or int(content_range.group(2)) != expected_size - 1
                        or int(content_range.group(3)) != expected_size
                    ):
                        self._unlink_quiet(self.archive_part_path)
                        return ("retry", "the source answered another part of the archive")
                    start = have
                elif response.status == 200:
                    start = 0
                else:
                    return ("retry", f"HTTP {response.status}")
                content_length = response.headers.get("Content-Length")
                if content_length is not None:
                    try:
                        declared = int(content_length)
                    except ValueError:
                        declared = -1
                    if declared >= 0 and declared != expected_size - start:
                        self._unlink_quiet(self.archive_part_path)
                        return (
                            "retry",
                            f"Content-Length {declared} does not match expected {expected_size - start}",
                        )
                flags = os.O_WRONLY | nofollow
                flags |= os.O_APPEND if start > 0 else os.O_CREAT | os.O_TRUNC
                fd = os.open(self.archive_part_path, flags, 0o600)
                bytes_written = start
                try:
                    os.fchmod(fd, 0o600)
                    while True:
                        check_shutdown()
                        chunk = response.read(DOWNLOAD_CHUNK_BYTES)
                        if not chunk:
                            break
                        bytes_written += len(chunk)
                        if bytes_written > expected_size:
                            os.close(fd)
                            fd = -1
                            self._unlink_quiet(self.archive_part_path)
                            return (
                                "retry",
                                f"Archive stream exceeded expected size {expected_size} bytes",
                            )
                        view = memoryview(chunk)
                        offset = 0
                        while offset < len(view):
                            offset += os.write(fd, view[offset:])
                    os.fsync(fd)
                finally:
                    if fd >= 0:
                        os.close(fd)
        except ShutdownRequested:
            raise
        except urllib.error.HTTPError as error:
            status = error.code
            if status == 416:
                self._unlink_quiet(self.archive_part_path)
                return ("retry", "the source could not continue the download")
            if status in (401, 403, 404, 410):
                # The part stays: the fresh claim decides whether it is still this archive.
                return ("reclaim", f"archive download returned HTTP {status}")
            # A redirect is never followed; what was downloaded so far stays to be continued.
            return ("retry", f"archive download returned HTTP {status}")
        except (urllib.error.URLError, http.client.HTTPException, OSError) as error:
            # A dropped connection: the part stays, and the next attempt continues it.
            return ("retry", f"archive download failed ({type(error).__name__})")

        if bytes_written != expected_size:
            return (
                "retry",
                f"Downloaded {bytes_written} of {expected_size} bytes; continuing",
            )
        try:
            st = os.stat(self.archive_part_path)
        except OSError as error:
            self._unlink_quiet(self.archive_part_path)
            return ("retry", f"Could not stat downloaded archive ({error.errno})")
        if st.st_size != expected_size:
            self._unlink_quiet(self.archive_part_path)
            return ("retry", f"Archive file size {st.st_size} does not match expected {expected_size}")
        os.replace(self.archive_part_path, self.archive_path)
        sync_dir(self.adopt_dir)
        return ("ok", None)

    def _completion_token_sha256(self) -> str | None:
        if not self.token_path.exists():
            return None
        try:
            token = read_regular_text(self.token_path, require_private=True).strip()
        except Exception:
            return None
        if not COMPLETION_TOKEN_RE.match(token):
            return None
        digest = hashlib.sha256(token.encode("utf-8")).digest()
        return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")

    def _check_transfer_status(self, transfer_id: str) -> tuple[str, Any]:
        """POST /v1/cloud-computers/:id/transfer/status.

        Returns one of:
          ("status", "active" | "completed-here" | "claim-replaced" | "completed-elsewhere" | "cancelled")
          ("retry", retry_after_seconds_or_none)

        A generic 404, 401/403, 5xx, or network error returns ("retry", ...) and never authorizes
        erasing local volumes.
        """
        url = f"{self.account_origin}/v1/cloud-computers/{self.cloud_computer_id}/transfer/status"
        body_obj: dict[str, Any] = {"transferId": transfer_id}
        token_sha = self._completion_token_sha256()
        if token_sha is not None:
            body_obj["completionTokenSha256"] = token_sha
        request = urllib.request.Request(
            url,
            data=json.dumps(body_obj).encode("utf-8"),
            method="POST",
            headers={
                "Authorization": self._basic_auth_header(),
                "Content-Type": "application/json",
                "Accept": "application/json",
            },
        )
        try:
            with self.claim_opener.open(request, timeout=CLAIM_REQUEST_TIMEOUT_SECONDS) as response:
                status = response.status
                raw = response.read(MAX_CLAIM_RESPONSE_BYTES + 1)
                if len(raw) > MAX_CLAIM_RESPONSE_BYTES or status != 200:
                    log(f"Account transfer/status returned unexpected HTTP {status}; keeping volumes.")
                    return ("retry", None)
                payload = json.loads(raw.decode("utf-8"))
        except urllib.error.HTTPError as error:
            status = error.code
            retry_after = parse_retry_after(error.headers.get("Retry-After") if error.headers else None)
            try:
                error.read()
            except Exception:
                pass
            if status == 429:
                log("Account rate-limited transfer/status (HTTP 429); waiting.")
                return ("retry", retry_after or min(60.0, self.max_backoff))
            log(f"Account transfer/status returned HTTP {status}; keeping volumes and waiting.")
            return ("retry", retry_after)
        except (urllib.error.URLError, http.client.HTTPException, OSError, json.JSONDecodeError) as error:
            log(f"Account transfer/status request failed ({type(error).__name__}); keeping volumes.")
            return ("retry", None)

        if not isinstance(payload, dict):
            log("Account transfer/status response was malformed; keeping volumes.")
            return ("retry", None)
        transfer_status = payload.get("status")
        if transfer_status not in (
            "active",
            "completed-here",
            "claim-replaced",
            "completed-elsewhere",
            "cancelled",
        ):
            log("Account transfer/status returned an unknown status; keeping volumes.")
            return ("retry", None)
        return ("status", transfer_status)

    def _report_not_holding(self, transfer_id: str, reason: str) -> str:
        """POST /v1/cloud-computers/:id/transfer/not-holding with bounded retries.

        Returns:
          "recorded" — the Account acknowledged it, or answered there is nothing to report.
          "waiting"  — acknowledged, but a newer transfer for this computer is open: claim again.
          "pending"  — not acknowledged; the caller keeps its record so a later run sends it again.
        """
        url = (
            f"{self.account_origin}/v1/cloud-computers/{self.cloud_computer_id}/transfer/not-holding"
        )
        body = json.dumps({"transferId": transfer_id, "reason": reason}).encode("utf-8")
        for attempt in range(1, 6):
            check_shutdown()
            request = urllib.request.Request(
                url,
                data=body,
                method="POST",
                headers={
                    "Authorization": self._basic_auth_header(),
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                },
            )
            try:
                with self.claim_opener.open(
                    request, timeout=CLAIM_REQUEST_TIMEOUT_SECONDS
                ) as response:
                    raw = response.read(MAX_CLAIM_RESPONSE_BYTES)
                    if response.status == 200:
                        try:
                            answer = json.loads(raw.decode("utf-8")) if raw else {}
                        except (UnicodeDecodeError, json.JSONDecodeError):
                            answer = {}
                        if isinstance(answer, dict) and answer.get("waiting") is True:
                            log(
                                f"Transfer {transfer_id} was replaced by a newer one for this "
                                "Cloud Computer; waiting for it."
                            )
                            return "waiting"
                        log(f"Reported Cloud Computer as not holding Opensteer ({reason}).")
                        return "recorded"
                    log(f"Account transfer/not-holding returned HTTP {response.status}; retrying.")
            except urllib.error.HTTPError as error:
                status = error.code
                retry_after = parse_retry_after(
                    error.headers.get("Retry-After") if error.headers else None
                )
                try:
                    error.read()
                except Exception:
                    pass
                if status in (401, 403, 404, 409):
                    log(f"Account answered transfer/not-holding with HTTP {status}; stopping.")
                    return "recorded"
                if attempt < 5:
                    delay = retry_after or min(
                        max(self.poll_interval, 1.0) * (2 ** min(attempt - 1, 3)),
                        self.max_backoff,
                    )
                    log(
                        f"Account transfer/not-holding returned HTTP {status}; retrying in {delay:.1f}s."
                    )
                    sleep_interruptible(delay)
                    continue
                log(f"Account transfer/not-holding failed after {attempt} attempts (HTTP {status}).")
                return "pending"
            except (urllib.error.URLError, http.client.HTTPException, OSError) as error:
                if attempt < 5:
                    delay = min(
                        max(self.poll_interval, 1.0) * (2 ** min(attempt - 1, 3)),
                        self.max_backoff,
                    )
                    log(
                        f"Account transfer/not-holding failed ({type(error).__name__}); "
                        f"retrying in {delay:.1f}s."
                    )
                    sleep_interruptible(delay)
                    continue
                log(
                    f"Account transfer/not-holding failed after {attempt} attempts "
                    f"({type(error).__name__})."
                )
                return "pending"
        log("Account transfer/not-holding was not acknowledged.")
        return "pending"

    def _save_state(
        self, phase: str, transfer_id: str | None = None, reason: str | None = None
    ) -> None:
        ensure_private_dir(self.adopt_dir)
        payload: dict[str, Any] = {"phase": phase}
        if transfer_id is not None:
            payload["transferId"] = transfer_id
        if reason is not None:
            payload["reason"] = reason
        write_private_file(self.state_path, (json.dumps(payload) + "\n").encode("utf-8"), 0o600)

    def _load_state(self) -> dict[str, Any] | None:
        if not self.state_path.exists():
            return None
        try:
            data = json.loads(read_regular_text(self.state_path, require_private=True))
        except Exception:
            return None
        if not isinstance(data, dict) or not isinstance(data.get("phase"), str):
            return None
        return data

    def _save_claim_files(self, claim: dict[str, Any]) -> None:
        ensure_private_dir(self.adopt_dir)
        # Keep secrets in dedicated 0600 files; claim.json holds only non-secret metadata.
        write_private_file(
            self.token_path, (claim["completionToken"] + "\n").encode("utf-8"), 0o600
        )
        write_private_file(self.data_key_path, (claim["dataKey"] + "\n").encode("utf-8"), 0o600)
        write_private_file(
            self.download_token_path, (claim["downloadToken"] + "\n").encode("utf-8"), 0o600
        )
        metadata = {
            "transferId": claim["transferId"],
            "deploymentId": claim["deploymentId"],
            "fromEpoch": claim["fromEpoch"],
            "archiveId": claim["archiveId"],
            "sizeBytes": claim["sizeBytes"],
            "url": claim["url"],
            "claimExpiresAt": claim["claimExpiresAt"],
        }
        write_private_file(self.claim_path, (json.dumps(metadata) + "\n").encode("utf-8"), 0o600)

    def _load_claim_metadata(self) -> dict[str, Any] | None:
        if not self.claim_path.exists():
            return None
        try:
            data = json.loads(read_regular_text(self.claim_path, require_private=True))
        except Exception:
            return None
        if not isinstance(data, dict):
            return None
        required = (
            "transferId",
            "deploymentId",
            "fromEpoch",
            "archiveId",
            "sizeBytes",
            "url",
            "claimExpiresAt",
        )
        if not all(key in data for key in required):
            return None
        return data

    def _has_verified_archive(self, expected_size: int) -> bool:
        try:
            st = os.lstat(self.archive_path)
        except OSError:
            return False
        return stat.S_ISREG(st.st_mode) and (st.st_mode & 0o077) == 0 and st.st_size == expected_size

    def _has_secret_files(self) -> bool:
        # The download token is not among them: once the archive is here it is not needed, and
        # without it a download asks for the claim again.
        for path in (self.token_path, self.data_key_path):
            try:
                st = os.lstat(path)
            except OSError:
                return False
            if not stat.S_ISREG(st.st_mode) or (st.st_mode & 0o077) != 0 or st.st_size == 0:
                return False
        return True

    def _unlink_quiet(self, path: Path) -> None:
        try:
            os.unlink(path)
        except OSError as error:
            if error.errno != errno.ENOENT:
                raise

    def _clear_run_copies(self) -> None:
        if self.run_copies_dir.is_symlink() or self.run_copies_dir.is_file():
            self._unlink_quiet(self.run_copies_dir)
        elif self.run_copies_dir.exists():
            shutil.rmtree(self.run_copies_dir)
            sync_dir(self.adopt_dir)

    def _clear_attempt_secrets_and_archive(self) -> None:
        self._clear_run_copies()
        for path in (
            self.token_path,
            self.data_key_path,
            self.download_token_path,
            self.archive_path,
            self.archive_part_path,
            self.claim_path,
            self.token_path.with_name(self.token_path.name + ".new"),
            self.data_key_path.with_name(self.data_key_path.name + ".new"),
            self.download_token_path.with_name(self.download_token_path.name + ".new"),
            self.claim_path.with_name(self.claim_path.name + ".new"),
        ):
            self._unlink_quiet(path)
        if self.adopt_dir.exists():
            sync_dir(self.adopt_dir)

    def _clear_attempt_dir(self) -> None:
        self._clear_attempt_secrets_and_archive()
        self._unlink_quiet(self.state_path)
        self._unlink_quiet(self.state_path.with_name(self.state_path.name + ".new"))
        if self.adopt_dir.exists():
            shutil.rmtree(self.adopt_dir, ignore_errors=True)
            sync_dir(self.adopt_dir.parent)

    def _is_expiring(self, iso_ts: str) -> bool:
        try:
            expires_at = parse_iso_timestamp(iso_ts, "expiry")
        except AdoptValidationError:
            return True
        return time.time() >= expires_at - self.expiry_margin

    def _run_ops(self, *args: str, capture_stdout: bool = False) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [self.ops_cmd, *args],
            check=False,
            text=True,
            stdout=subprocess.PIPE if capture_stdout else None,
        )

    def _ops_reset_attempt(self) -> None:
        backoff = 1.0
        while True:
            check_shutdown()
            result = self._run_ops("reset-attempt")
            if result.returncode == 0:
                return
            log(f"reset-attempt exited with status {result.returncode}; retrying.")
            sleep_interruptible(min(backoff, self.max_backoff))
            backoff = min(backoff * 2.0, self.max_backoff)

    def _ops_host_status(self) -> str:
        result = self._run_ops("host-status", self.adopts_deployment_id, capture_stdout=True)
        if result.returncode != 0:
            return "down"
        status = (result.stdout or "").strip().splitlines()
        value = status[-1].strip() if status else "down"
        if value in ("ok", "waiting", "superseded", "down"):
            return value
        return "down"

    def _ops_start_host(self) -> bool:
        result = self._run_ops("start")
        return result.returncode == 0

    def _ops_adopt(self, claim: dict[str, Any]) -> int:
        try:
            result = self._run_ops(
                "adopt",
                str(self.archive_path),
                str(self.data_key_path),
                str(self.token_path),
                str(claim["transferId"]),
                str(claim["fromEpoch"]),
            )
        finally:
            self._clear_run_copies()
        return result.returncode

    def _receive(self, offer: dict[str, Any] | None) -> None:
        """Keeps `receive` running for the offered files, and ends it when nothing is offered."""
        transfer_id = offer["transferId"] if offer else None
        if self.receiving is not None and (code := self.receiving.poll()) is not None:
            self.receiving = None
            if code == 0:
                log("The Home's files have arrived.")
                self.receive_failures = 0
                # Still offered: its agents may go on working if the rest takes too long.
                self.next_receive = time.monotonic() + RECEIVED_AGAIN_SECONDS
            else:
                # 6: the disk is full; 8: nobody offers them at the old address now, and what is here
                # stays; else whatever may pass by itself. The Account ends it, by offering nothing.
                self.receive_failures += 1
                # Bounded before the power: a disk may stay full for days.
                delay = min(2.0 ** min(self.receive_failures, 10), self.max_backoff)
                self.next_receive = time.monotonic() + delay
                log(f"Receiving the Home's files ended with status {code}; again in {delay:.0f}s.")
        if self.receiving_transfer != transfer_id:
            self._stop_receiving()
            self.receiving_transfer = transfer_id
            self.next_receive = 0.0
        if offer is None or self.receiving is not None or time.monotonic() < self.next_receive:
            return
        # The offer holds the key: it goes in by standard input and never rests on this disk.
        self.receiving = subprocess.Popen(
            [self.ops_cmd, "receive"], stdin=subprocess.PIPE, text=True
        )
        try:
            assert self.receiving.stdin is not None
            self.receiving.stdin.write(json.dumps(offer))
            self.receiving.stdin.close()
        except BrokenPipeError:
            pass

    def _stop_receiving(self) -> None:
        if self.receiving is None:
            return
        self._run_ops("receive-stop")
        self.receiving.wait()
        self.receiving = None

    def _poll_interval_with_jitter(self) -> float:
        jitter = random.uniform(0.0, self.poll_jitter) if self.poll_jitter > 0 else 0.0
        return self.poll_interval + jitter

    def _reclaim_for_current_attempt(self, previous: dict[str, Any] | None) -> tuple[str, dict[str, Any] | None]:
        """Re-polls transfer/claim when a claim expired or the download was refused.

        Returns:
          ("claimed", claim_metadata)     — fresh claim; archive must be downloaded
          ("downloaded", claim_metadata)  — fresh claim reusing verified archive on disk
          ("waiting", None)               — transfer was cancelled; attempt files cleaned up
          ("called_off", None)            — purchase/computer called off (exit 78)
        """
        failures = 0
        while True:
            check_shutdown()
            outcome, value = self._poll_claim()
            if outcome == "called_off":
                self._clear_attempt_dir()
                return ("called_off", None)
            if outcome == "none":
                log("Transfer is no longer ready; cleaning up attempt and returning to wait.")
                self._clear_attempt_dir()
                return ("waiting", None)
            if outcome == "retry":
                failures += 1
                delay = value if isinstance(value, (int, float)) else min(
                    self.poll_interval * (2 ** min(failures - 1, 4)), self.max_backoff
                )
                sleep_interruptible(delay)
                continue

            claim = value
            same_transfer = (
                previous is not None
                and claim["transferId"] == previous.get("transferId")
                and claim["sizeBytes"] == previous.get("sizeBytes")
                and claim["archiveId"] == previous.get("archiveId")
            )
            same_archive = same_transfer and self._has_verified_archive(claim["sizeBytes"])
            if not same_archive:
                self._unlink_quiet(self.archive_path)
            if not same_transfer:
                # A part of the same archive is kept, so a slow download continues where it was.
                self._unlink_quiet(self.archive_part_path)
            self._save_claim_files(claim)
            metadata = self._load_claim_metadata()
            assert metadata is not None
            if same_archive:
                self._save_state("downloaded", claim["transferId"])
                log(f"Renewed claim for transfer {claim['transferId']} (reusing downloaded archive).")
                return ("downloaded", metadata)
            self._save_state("claimed", claim["transferId"])
            log(f"Claimed transfer {claim['transferId']} ({claim['sizeBytes']} bytes).")
            return ("claimed", metadata)

    def _wait_for_host_completion(self, transfer_id: str | None) -> tuple[str, str | None]:
        """Waits for an adopted Host to confirm completion or reconcile a terminal Account status.

        Returns:
          ("completed", None)        — Host is healthy and confirmed as main computer; secrets/archive removed.
          ("not_holding", reason)    — Account explicitly answered claim-replaced, completed-elsewhere,
                                       or cancelled; caller resets volumes, notifies Account, and exits 78.
          ("superseded", None)       — Host reported superseded and Account gave no terminal status;
                                       attempt volumes & files wiped and caller returns to wait/claim.
        """
        start_failures = 0
        status_failures = 0
        next_status_check = 0.0
        while True:
            check_shutdown()
            status = self._ops_host_status()
            if status == "ok":
                log("Adopted Host is healthy and confirmed as the main computer.")
                self._clear_attempt_secrets_and_archive()
                shutil.rmtree(self.arrived_dir, ignore_errors=True)
                self._save_state("completed", transfer_id)
                return ("completed", None)
            if status == "superseded":
                log(
                    "Adopted Host reported superseded before completion succeeded; "
                    "reconciling transfer with Account."
                )
                if transfer_id:
                    check_outcome, check_value = self._check_transfer_status(transfer_id)
                    if check_outcome == "status" and check_value in (
                        "claim-replaced",
                        "completed-elsewhere",
                        "cancelled",
                    ):
                        return ("not_holding", str(check_value))
                self._ops_reset_attempt()
                self._clear_attempt_dir()
                return ("superseded", None)
            if status == "down":
                if self._ops_start_host():
                    start_failures = 0
                    continue
                start_failures += 1
                delay = min(
                    max(self.host_poll_interval, 1.0) * (2 ** min(start_failures - 1, 5)),
                    self.max_backoff,
                )
                log(f"Host start did not succeed; retrying in {delay:.1f}s.")
                sleep_interruptible(delay)
                continue
            # status == "waiting": reconcile with the Account so a replaced or cancelled claim
            # never leaves this Cloud Computer waiting indefinitely.
            if transfer_id and time.monotonic() >= next_status_check:
                check_outcome, check_value = self._check_transfer_status(transfer_id)
                if check_outcome == "status" and check_value in (
                    "claim-replaced",
                    "completed-elsewhere",
                    "cancelled",
                ):
                    log(
                        f"Account confirmed transfer {transfer_id} ended for this Cloud Computer "
                        f"({check_value}); stopping wait."
                    )
                    return ("not_holding", str(check_value))
                if check_outcome == "status":
                    status_failures = 0
                    next_status_check = time.monotonic() + self._poll_interval_with_jitter()
                else:
                    status_failures += 1
                    delay = (
                        check_value
                        if isinstance(check_value, (int, float))
                        else min(
                            self.poll_interval * (2 ** min(status_failures - 1, 4)),
                            self.max_backoff,
                        )
                    )
                    next_status_check = time.monotonic() + delay
            sleep_interruptible(self.host_poll_interval)

    def run(self) -> int:
        ensure_private_dir(self.adopt_dir)
        download_failures = 0
        claim_failures = 0
        adopt_failures = 0

        while True:
            check_shutdown()
            state = self._load_state()
            phase = state.get("phase") if state else None
            transfer_id = state.get("transferId") if state else None

            if phase == "completed":
                self._clear_attempt_secrets_and_archive()
                shutil.rmtree(self.arrived_dir, ignore_errors=True)
                return EXIT_OK

            if phase == "not_holding":
                raw_reason = state.get("reason") if state else None
                reason = (
                    raw_reason
                    if raw_reason in ("claim-replaced", "completed-elsewhere", "cancelled")
                    else "claim-replaced"
                )
                self._ops_reset_attempt()
                answer = self._report_not_holding(transfer_id, reason) if transfer_id else "recorded"
                if answer == "pending":
                    # The Account still shows this computer waiting: keep the record, and let
                    # systemd run this again to send it once the Account is back.
                    log("Keeping the not-holding report to send again.")
                    return EXIT_ERROR
                self._clear_attempt_dir()
                # The files that arrived stay: the same move may go on, and the next one that brings
                # all of its own clears them away.
                if answer == "waiting":
                    download_failures = 0
                    claim_failures = 0
                    adopt_failures = 0
                    continue
                return EXIT_CALLED_OFF

            if phase == "adopted":
                outcome, reason = self._wait_for_host_completion(transfer_id)
                if outcome == "completed":
                    return EXIT_OK
                if outcome == "not_holding":
                    self._save_state("not_holding", transfer_id, reason)
                    continue
                # outcome == "superseded": state cleared, loop back to wait/claim.
                download_failures = 0
                claim_failures = 0
                adopt_failures = 0
                continue

            if phase == "adopting":
                # Interrupted before the Host ever started: clean up partial volumes safely.
                log("Recovering interrupted adoption attempt before Host start.")
                self._clear_run_copies()
                self._ops_reset_attempt()
                claim = self._load_claim_metadata()
                if (
                    claim is not None
                    and self._has_secret_files()
                    and self._has_verified_archive(int(claim["sizeBytes"]))
                ):
                    self._save_state("downloaded", claim["transferId"])
                else:
                    self._clear_attempt_dir()
                continue

            if phase == "downloaded":
                claim = self._load_claim_metadata()
                if (
                    claim is None
                    or not self._has_secret_files()
                    or not self._has_verified_archive(int(claim["sizeBytes"]))
                ):
                    if claim is not None and self._has_secret_files():
                        self._save_state("claimed", claim["transferId"])
                    else:
                        self._clear_attempt_dir()
                    continue

                if self._is_expiring(claim["claimExpiresAt"]):
                    log(f"Claim for transfer {claim['transferId']} lapsed before adopt; re-claiming.")
                    reclaim_outcome, _ = self._reclaim_for_current_attempt(claim)
                    if reclaim_outcome == "called_off":
                        return EXIT_CALLED_OFF
                    continue

                self._save_state("adopting", claim["transferId"])
                rc = self._ops_adopt(claim)
                if rc == 0:
                    adopt_failures = 0
                    self._save_state("adopted", claim["transferId"])
                    log(f"Archive adopted for transfer {claim['transferId']}; starting Host.")
                    continue
                if rc == 3:
                    log("The archive requires a newer Opensteer release on this Cloud Computer.")
                    self._ops_reset_attempt()
                    self._clear_attempt_dir()
                    return EXIT_ERROR

                adopt_failures += 1
                log(f"deployment-transfer adopt failed (exit {rc}); cleaning up attempt.")
                self._ops_reset_attempt()
                # Drop the downloaded archive so a corrupt download is fetched fresh on retry.
                self._unlink_quiet(self.archive_path)
                self._save_state("claimed", claim["transferId"])
                delay = min(
                    max(self.poll_interval, 1.0) * (2 ** min(adopt_failures - 1, 3)),
                    self.max_backoff,
                )
                sleep_interruptible(delay)
                continue

            if phase == "claimed":
                claim = self._load_claim_metadata()
                if claim is None or not self._has_secret_files():
                    self._clear_attempt_dir()
                    continue

                if self._is_expiring(claim["claimExpiresAt"]):
                    log(f"Claim for transfer {claim['transferId']} expired; re-claiming.")
                    reclaim_outcome, _ = self._reclaim_for_current_attempt(claim)
                    if reclaim_outcome == "called_off":
                        return EXIT_CALLED_OFF
                    continue

                if self._has_verified_archive(int(claim["sizeBytes"])):
                    self._save_state("downloaded", claim["transferId"])
                    continue

                dl_outcome, reason = self._download_archive(claim["url"], int(claim["sizeBytes"]))
                if dl_outcome == "ok":
                    download_failures = 0
                    self._save_state("downloaded", claim["transferId"])
                    log(f"Downloaded archive for transfer {claim['transferId']} ({claim['sizeBytes']} bytes).")
                    continue
                download_failures += 1
                delay = min(
                    max(self.poll_interval, 1.0) * (2 ** min(download_failures - 1, 3)),
                    self.max_backoff,
                )
                if dl_outcome == "reclaim":
                    log(f"Archive download requires a fresh claim ({reason}); re-claiming.")
                    # A refused token is replaced at once; what a fresh one did not cure waits.
                    if download_failures > 1:
                        sleep_interruptible(delay)
                    reclaim_outcome, _ = self._reclaim_for_current_attempt(claim)
                    if reclaim_outcome == "called_off":
                        return EXIT_CALLED_OFF
                    continue
                log(f"Archive download failed ({reason}); retrying in {delay:.1f}s.")
                sleep_interruptible(delay)
                continue

            # Waiting for a claim (no active attempt on disk).
            outcome, value = self._poll_claim()
            if outcome in ("none", "called_off"):
                self._receive(value if outcome == "none" else None)
            if outcome == "called_off":
                self._clear_attempt_dir()
                return EXIT_CALLED_OFF
            if outcome == "claim":
                claim_failures = 0
                self._stop_receiving()
                self._save_claim_files(value)
                self._save_state("claimed", value["transferId"])
                log(f"Claimed transfer {value['transferId']} ({value['sizeBytes']} bytes).")
                continue
            if outcome == "none":
                claim_failures = 0
                sleep_interruptible(
                    min(RECEIVING_POLL_SECONDS, self.poll_interval)
                    if self.receiving is not None
                    else self._poll_interval_with_jitter()
                )
                continue
            # outcome == "retry"
            claim_failures += 1
            delay = value if isinstance(value, (int, float)) else min(
                self.poll_interval * (2 ** min(claim_failures - 1, 4)), self.max_backoff
            )
            jitter = random.uniform(0.0, self.poll_jitter) if self.poll_jitter > 0 else 0.0
            sleep_interruptible(min(delay + jitter, self.max_backoff))


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Wait for and adopt an Opensteer transfer onto a Cloud Computer."
    )
    parser.add_argument("--home-dir", required=True)
    parser.add_argument("--account-origin", required=True)
    parser.add_argument("--cloud-computer-id", required=True)
    parser.add_argument("--oidc-client-id", required=True)
    parser.add_argument("--oidc-client-secret-file", required=True)
    parser.add_argument("--adopts-deployment-id", required=True)
    parser.add_argument(
        "--ops-cmd",
        default=str(Path(__file__).resolve().with_name("managed-adopt.sh")),
    )
    parser.add_argument("--poll-interval-seconds", type=float, default=12.0)
    parser.add_argument("--poll-jitter-seconds", type=float, default=5.0)
    parser.add_argument("--host-poll-interval-seconds", type=float, default=2.0)
    parser.add_argument("--expiry-margin-seconds", type=float, default=60.0)
    parser.add_argument("--max-backoff-seconds", type=float, default=60.0)
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    _install_signal_handlers()
    try:
        args = parse_args(sys.argv[1:] if argv is None else argv)
        controller = AdoptionController(args)
        try:
            return controller.run()
        finally:
            controller._stop_receiving()
    except ShutdownRequested:
        log("Received shutdown signal; exiting cleanly.")
        return 143
    except AdoptValidationError as error:
        log(f"Invalid configuration: {error}")
        return EXIT_ERROR


if __name__ == "__main__":
    raise SystemExit(main())
