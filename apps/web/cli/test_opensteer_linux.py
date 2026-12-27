"""Offline tests. No SSH agent, server, Account login or persistent files."""

import array
import base64
import socket
import hashlib
import importlib.util
import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import threading
import unittest
from unittest.mock import Mock, call, patch

spec = importlib.util.spec_from_file_location("helper", Path(__file__).with_name("opensteer-linux.py"))
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)


def reply(state, **body):
    return Mock(status=200, read=Mock(return_value=json.dumps({"state": state, **body}).encode()))


class Shortcut(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.key = Path(directory.name) / "my test key.pub"
        wire = b"synthetic test key"
        self.key.write_bytes(b"ssh-ed25519 " + base64.b64encode(wire) + b" test\n")
        self.config = {
            "origin": "https://account.example",
            "path": "/v1/cloud-computers/cc_example/workspace/ssh-wake",
            "grantId": "df54cc22-0894-40cc-a9b4-bdfca1daec4a",
            "computerId": "cc_example",
            "hostKey": "ssh-ed25519 test-server",
            "address": "192.0.2.1",
            "port": 2222,
            "fingerprint": "SHA256:" + base64.b64encode(hashlib.sha256(wire).digest()).decode().rstrip("="),
        }
        self.challenge = "x" * 96
        self.stub(helper, "CONFIG", self.config)
        self.stub(helper.sys, "stdin", Mock(isatty=Mock(return_value=False)))
        self.errors = self.stub(helper.sys, "stderr", io.StringIO())
        self.stub(helper.ssl, "create_default_context")
        self.https = self.stub(helper.http.client, "HTTPSConnection")
        self.client = self.https.return_value
        self.client.getresponse.return_value = reply("challenge", challenge=self.challenge)
        self.run = self.stub(helper.subprocess, "run")
        self.run.return_value = Mock(
            returncode=0,
            stdout="-----BEGIN SSH SIGNATURE-----\nYWJj\nZGVm\n-----END SSH SIGNATURE-----\n",
        )
        self.connect = self.stub(helper.socket, "create_connection")
        self.relay = self.stub(helper, "relay")
        self.sleep = self.stub(helper.time, "sleep")

    def stub(self, module, name, *args):
        change = patch.object(module, name, *args)
        self.addCleanup(change.stop)
        return change.start()

    def invoke(self):
        return helper.main(["connect", str(self.key)])

    def test_signs_once_with_agent_and_only_relays_to_pinned_address_when_ready(self):
        self.client.getresponse.side_effect = [
            reply("challenge", challenge=self.challenge), reply("starting"),
            reply("ready", address="192.0.2.99", port=2223),
        ]
        self.assertEqual(self.invoke(), 0)
        self.run.assert_called_once()
        command = self.run.call_args
        self.assertEqual(command.args[0], [
            "ssh-keygen", "-q", "-Y", "sign", "-U", "-f", str(self.key),
            "-n", "opensteer-linux-wake-v1",
        ])
        self.assertEqual(command.kwargs["input"], "\n".join([
            "https://account.example", "cc_example", self.config["grantId"], "192.0.2.1",
            "ssh-ed25519 test-server", self.challenge,
        ]))
        self.assertEqual(self.https.call_count, 3)
        for connection in self.https.call_args_list:
            self.assertEqual(connection.args, ("account.example", None))
            self.assertEqual(connection.kwargs["timeout"], 12)
        requests = self.client.request.call_args_list
        for request in requests:
            self.assertEqual(request.args[:2], ("POST", self.config["path"]))
            self.assertEqual(request.args[3], {"Content-Type": "application/json"})
        self.assertEqual(json.loads(requests[0].args[2]), {"kind": "challenge", "grantId": self.config["grantId"]})
        self.assertEqual(json.loads(requests[1].args[2]), {
            "kind": "connect", "grantId": self.config["grantId"],
            "challenge": self.challenge, "signature": "YWJjZGVm",
        })
        self.assertEqual(requests[1], requests[2])
        self.sleep.assert_called_once_with(3)
        self.connect.assert_called_once_with(("192.0.2.1", 2222), timeout=10)
        self.relay.assert_called_once_with(self.connect.return_value.__enter__.return_value)

    def fd_channel(self):
        parent, child = socket.socketpair()
        self.addCleanup(parent.close)
        self.addCleanup(child.close)
        self.stub(helper.sys, "stdout", Mock(fileno=child.detach))
        return parent

    @unittest.skipUnless(hasattr(socket, "SCM_RIGHTS"), "Requires a Unix domain socket")
    def test_passes_connected_socket_and_exits_before_ssh_handshake(self):
        parent = self.fd_channel()
        local, server = socket.socketpair()
        self.addCleanup(server.close)
        self.addCleanup(local.close)
        self.connect.return_value = local
        self.client.getresponse.side_effect = [
            reply("challenge", challenge=self.challenge), reply("starting"), reply("ready"),
        ]
        select, handed_over = helper.select.select, threading.Event()

        def poll(read, write, error, timeout):
            if not self.connect.called:
                return [], [], []
            handed_over.set()
            return select(read, write, error, timeout)

        results = []
        ssh = threading.Thread(target=lambda: results.append(helper.main(["connect-fd", str(self.key)])))
        with patch.object(helper.select, "select", side_effect=poll) as polled:
            ssh.start()
            self.assertTrue(handed_over.wait(10))
            # The helper keeps its own socket open until SSH has picked it up.
            ssh.join(0.1)
            self.assertTrue(ssh.is_alive())
            self.assertNotEqual(local.fileno(), -1)
            parent.settimeout(2)
            fd = array.array("i")
            data, ancillary, flags, _ = parent.recvmsg(1, socket.CMSG_SPACE(fd.itemsize))
            # As SSH does once it has the socket, and before it waits for the helper to exit.
            parent.shutdown(socket.SHUT_WR)
            ssh.join(5)
            self.assertEqual(results, [0])
        self.assertEqual(polled.call_count, 2)
        self.run.assert_called_once()
        self.relay.assert_not_called()
        self.connect.assert_called_once_with(("192.0.2.1", 2222), timeout=10)
        self.assertEqual(local.fileno(), -1)
        self.assertEqual(data, b"\0")
        self.assertFalse(flags & socket.MSG_CTRUNC)
        self.assertEqual(len(ancillary), 1)
        level, kind, descriptor = ancillary[0]
        self.assertEqual((level, kind), (socket.SOL_SOCKET, socket.SCM_RIGHTS))
        fd.frombytes(descriptor)
        self.assertEqual(len(fd), 1)
        with socket.socket(fileno=fd[0]) as terminal:
            terminal.settimeout(2)
            server.settimeout(2)
            server.sendall(b"SSH-2.0-server\r\n")
            self.assertEqual(terminal.recv(1024), b"SSH-2.0-server\r\n")
            terminal.sendall(b"\0\xff\x80")
            self.assertEqual(server.recv(1024), b"\0\xff\x80")
        self.assertEqual(parent.recv(1), b"")

    @unittest.skipUnless(hasattr(socket, "SCM_RIGHTS"), "Requires a Unix domain socket")
    def test_cancelled_ssh_client_does_not_keep_polling_or_open_a_socket(self):
        parent = self.fd_channel()
        parent.close()
        self.client.getresponse.side_effect = [
            reply("challenge", challenge=self.challenge), reply("starting"), reply("ready"),
        ]
        self.assertEqual(helper.main(["connect-fd", str(self.key)]), 1)
        self.assertIn("connection was closed", self.errors.getvalue())
        self.assertEqual(self.client.request.call_count, 2)
        self.connect.assert_not_called()
        self.relay.assert_not_called()

    @unittest.skipUnless(hasattr(socket, "SCM_RIGHTS"), "Requires a Unix domain socket")
    def test_fd_mode_never_passes_a_descriptor_after_refusal(self):
        parent = self.fd_channel()
        self.client.getresponse.side_effect = [
            reply("challenge", challenge=self.challenge), Mock(status=409),
        ]
        self.assertEqual(helper.main(["connect-fd", str(self.key)]), 1)
        self.connect.assert_not_called()
        self.relay.assert_not_called()
        parent.settimeout(2)
        self.assertEqual(parent.recv(1), b"")

    def test_stops_on_manual_stop_revocation_limit_or_redirect_without_fallback(self):
        for status, message in [(409, "stopped manually"), (403, "wake permission"), (404, "wake permission"),
                                (429, "Wait a minute"), (302, "could not confirm")]:
            with self.subTest(status=status):
                self.errors.seek(0)
                self.errors.truncate()
                self.client.getresponse.side_effect = [
                    reply("challenge", challenge=self.challenge), Mock(status=status),
                ]
                self.assertEqual(self.invoke(), 1)
                self.assertIn(message, self.errors.getvalue())
                self.assertNotIn(self.challenge, self.errors.getvalue())
                self.connect.assert_not_called()
                self.sleep.assert_not_called()

    def test_never_sends_wrong_key_or_signs_a_malformed_reply(self):
        with patch.dict(self.config, fingerprint="SHA256:unknown"):
            self.assertEqual(self.invoke(), 1)
        with patch.dict(self.config, origin="http://account.example"):
            self.assertEqual(self.invoke(), 1)
        self.https.assert_not_called()
        for response in [reply("ready", challenge=self.challenge), reply("challenge", challenge="bad\n"),
                         reply("challenge", challenge="x" * 2049)]:
            self.client.getresponse.return_value = response
            self.assertEqual(self.invoke(), 1)
        self.run.assert_not_called()
        self.connect.assert_not_called()

    def test_no_second_attempt_after_timeout_or_if_agent_refuses(self):
        self.stub(helper.time, "monotonic").side_effect = [0, 1, 211, 212]
        self.client.getresponse.side_effect = [
            reply("challenge", challenge=self.challenge), reply("starting"),
            reply("challenge", challenge=self.challenge),
        ]
        self.assertEqual(self.invoke(), 1)
        self.assertEqual(self.sleep.call_args_list, [call(3)])
        self.assertEqual(self.run.call_count, 1)
        self.run.return_value = Mock(returncode=1, stdout="")
        self.assertEqual(self.invoke(), 1)
        self.assertEqual(self.client.request.call_count, 3)
        self.connect.assert_not_called()


class BinaryRelay(unittest.TestCase):
    def test_preserves_binary_streams_and_finishes_input_on_eof(self):
        stream = Mock()
        stream.recv.side_effect = [b"SSH-2.0-server\r\n", b"\x00\x80\xff", b""]
        output = io.BytesIO()
        with (
            patch.object(helper.os, "read", side_effect=[b"SSH-2.0-client\r\n", b"\xff\x00", b""]),
            patch.object(helper.sys, "stdout", Mock(buffer=output)),
            patch.object(helper.threading, "Thread", side_effect=lambda **kwargs: Mock(start=kwargs["target"])),
        ):
            helper.relay(stream)
        self.assertEqual(stream.sendall.call_args_list, [call(b"SSH-2.0-client\r\n"), call(b"\xff\x00")])
        stream.shutdown.assert_called_once_with(helper.socket.SHUT_WR)
        self.assertEqual(output.getvalue(), b"SSH-2.0-server\r\n\x00\x80\xff")


if __name__ == "__main__":
    unittest.main()
