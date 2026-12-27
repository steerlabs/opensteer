#!/usr/bin/env python3
"""OpenSSH ProxyCommand for one owner-approved Opensteer Linux connection.

Cloud Computer settings fill in the public endpoint, grant and host key.
No Account login is needed. The enrolled key stays in the local SSH agent.
"""

import array
import base64
from contextlib import nullcontext
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import select
import socket
import ssl
import subprocess
import sys
import threading
import time
from urllib.parse import urlsplit

CONFIG = None


class Refused(Exception):
    pass


def require(ok, message):
    if not ok:
        raise Refused(message)


def account(config, request):
    origin = urlsplit(config["origin"])
    require(
        origin.scheme == "https" and origin.hostname and not origin.path
        and not origin.username and not origin.password and not origin.query and not origin.fragment,
        "Download the helper again from Cloud Computer settings.",
    )
    # No cookies, implicit redirects or inherited Opensteer sign-in.
    client = http.client.HTTPSConnection(origin.hostname, origin.port, timeout=12, context=ssl.create_default_context())
    try:
        body = json.dumps({**request, "grantId": config["grantId"]})
        client.request("POST", config["path"], body, {"Content-Type": "application/json"})
        response = client.getresponse()
        if response.status == 409:
            raise Refused("Linux was stopped manually. Start it in Cloud Computer settings.")
        if response.status in (403, 404):
            raise Refused("Check the SSH key and wake permission in Cloud Computer settings.")
        if response.status == 429:
            raise Refused("Too many connection attempts. Wait a minute before trying again.")
        require(response.status == 200, "Account could not confirm Linux. Check its status before retrying.")
        data = response.read(2049)
        require(len(data) <= 2048, "Unexpected Account reply.")
        return json.loads(data)
    finally:
        client.close()


def sign(config, key, challenge):
    require(re.fullmatch(r"[A-Za-z0-9_.-]{64,256}", challenge), "Unexpected Account challenge.")
    message = "\n".join([
        config["origin"], config["computerId"], config["grantId"],
        config["address"], config["hostKey"], challenge,
    ])
    # -U requires the corresponding private key to be held by the agent.
    result = subprocess.run(
        ["ssh-keygen", "-q", "-Y", "sign", "-U", "-f", str(key), "-n", "opensteer-linux-wake-v1"],
        input=message, text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        timeout=20, check=False, env={**os.environ, "SSH_ASKPASS_REQUIRE": "never"},
    )
    lines = result.stdout.strip().splitlines()
    require(
        result.returncode == 0 and len(lines) >= 3
        and lines[0] == "-----BEGIN SSH SIGNATURE-----" and lines[-1] == "-----END SSH SIGNATURE-----",
        "Load the matching key into your SSH agent and use a recent OpenSSH version.",
    )
    return "".join(lines[1:-1])


def wake(config, key, channel=None):
    require(key.suffix == ".pub" and key.is_file(), "Choose the matching SSH public key (.pub).")
    with key.open("rb") as data:
        fields = data.read(8192).split()
    require(len(fields) >= 2 and fields[0] == b"ssh-ed25519", "Use an Ed25519 public key.")
    digest = hashlib.sha256(base64.b64decode(fields[1], validate=True)).digest()
    fingerprint = "SHA256:" + base64.b64encode(digest).decode().rstrip("=")
    require(fingerprint == config["fingerprint"], "This public key does not match the approved key.")
    deadline = time.monotonic() + 210
    reply = account(config, {"kind": "challenge"})
    require(reply["state"] == "challenge", "Unexpected Account challenge.")
    challenge = reply["challenge"]
    request = {"kind": "connect", "challenge": challenge, "signature": sign(config, key, challenge)}
    while time.monotonic() < deadline:
        # Reuse the same signed request for bounded readiness checks. Never
        # sign a second challenge on a timeout, disconnect or manual stop.
        state = account(config, request)["state"]
        if state == "ready":
            return
        require(state == "starting", "Unexpected Linux status.")
        if channel is None:
            time.sleep(3)
        elif select.select([channel], [], [], 3)[0]:
            # The SSH process was cancelled while Linux was waking.
            raise Refused("The SSH connection was closed.")
    raise Refused("Linux is taking longer to start. Check Cloud Computer settings before reconnecting.")


def relay(stream):
    def send():
        try:
            while data := os.read(0, 65536):
                stream.sendall(data)
            stream.shutdown(socket.SHUT_WR)
        except OSError:
            pass

    threading.Thread(target=send, daemon=True).start()
    while data := stream.recv(65536):
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()


def main(argv):
    try:
        require(CONFIG and len(argv) == 2 and argv[0] in ("connect", "connect-fd") and not sys.stdin.isatty(),
                "Use this helper through the SSH configuration shown in Cloud Computer settings.")
        # With ProxyUseFdpass the SSH banner timeout starts after wake, even
        # when a client supplies its own short ConnectTimeout. Keep the old
        # relay for already installed shortcuts.
        handoff = argv[0] == "connect-fd"
        with (socket.socket(fileno=sys.stdout.fileno()) if handoff else nullcontext()) as channel:
            if handoff:
                require(channel.family == socket.AF_UNIX and hasattr(socket, "SCM_RIGHTS"),
                        "Use the supplied SSH shortcut with ProxyUseFdpass enabled.")
            wake(CONFIG, Path(argv[1]).expanduser(), channel)
            # OpenSSH verifies the pinned key and authenticates the session.
            # No terminal traffic passes through Account.
            with socket.create_connection((CONFIG["address"], CONFIG["port"]), timeout=10) as stream:
                stream.settimeout(None)
                if handoff:
                    rights = array.array("i", [stream.fileno()])
                    channel.sendmsg([b"\0"], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, rights)])
                    # macOS can break a socket whose sender closes it before SSH has picked it
                    # up. SSH closes its end of the channel once it has it.
                    select.select([channel], [], [], 10)
                else:
                    relay(stream)
        return 0
    except Refused as error:
        print(f"Opensteer: {error}", file=sys.stderr)
    except (KeyError, TypeError, ValueError, OSError, subprocess.SubprocessError, http.client.HTTPException):
        print("Opensteer could not connect. Check Linux and your local SSH agent before retrying.", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
