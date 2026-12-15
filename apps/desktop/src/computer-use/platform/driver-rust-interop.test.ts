import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { MediaRecordType, encodeControlRecord } from "@opensteer/media/wire";
import { encodeDriverFrame, type DisplayStreamId } from "@opensteer/protocol";
import { ComputerUseDriverClient } from "./driver-client.js";
import { attachDriverMedia, lengthPrefixedMediaRecord } from "./driver-media.js";

// cargo test --workspace builds the helper in debug. Desktop packaging builds release.
const workspace = path.resolve(import.meta.dirname, "../../../native/computer-use-rs");
const target = path.resolve(workspace, process.env.CARGO_TARGET_DIR ?? "target");
const windows = process.platform === "win32";
const executable = windows ? "opensteer-computer-use.exe" : "opensteer-computer-use";
const binary = ["debug", "release"]
  .map((profile) => path.join(target, profile, executable))
  .find(existsSync);

function capture(chunks: Buffer[]) {
  return (endpoint: string) => {
    const socket = createConnection(endpoint);
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    return socket;
  };
}

it("encodes canonical v12 driver and media control frames and requires the Rust binary when requested", () => {
  if (process.env.OPENSTEER_REQUIRE_RUST_DRIVER === "1") {
    expect(binary).toBeTruthy();
  }
  const frame = encodeDriverFrame({ id: 1, result: { exiting: true } });
  expect(Buffer.from(frame.subarray(4)).toString("utf8")).toBe(
    '{"id":1,"result":{"exiting":true}}',
  );
  const record = encodeControlRecord({
    type: MediaRecordType.CLOSE,
    stream: 0,
    body: { requestId: "req-1", reason: "done" },
  });
  const prefixed = lengthPrefixedMediaRecord(record);
  expect(prefixed.readUInt32BE(0)).toBe(record.byteLength);
  expect(prefixed.subarray(4)).toEqual(Buffer.from(record));
});

it.skipIf(!binary)("speaks v12 and media wire v1 with the Rust helper process", async () => {
  const root = windows
    ? undefined
    : await mkdtemp(path.join(process.platform === "darwin" ? "/tmp" : tmpdir(), "cu-"));
  const endpoint = root
    ? path.join(root, "computer-use.sock")
    : `\\\\.\\pipe\\opensteer-computer-use-test-${randomUUID()}`;
  const media = root ? path.join(root, "computer-use-media.sock") : `${endpoint}-media`;
  const child = spawn(binary!, ["--endpoint", endpoint, "--media-endpoint", media], {
    stdio: ["ignore", "ignore", "inherit"],
    windowsHide: true,
  });
  const controlBytes: Buffer[] = [];
  const client = new ComputerUseDriverClient({
    endpoint,
    clientVersion: "interop-test",
    connect: capture(controlBytes),
  });
  try {
    await once(child, "spawn");
    // Native platform probes finish before the helper binds its endpoints.
    const deadline = Date.now() + 4_500;
    const hello = await vi.waitFor(() => client.handshake(deadline), { timeout: 4_500 });
    expect(hello).toMatchObject({
      protocolVersion: 12,
      minProtocolVersion: 12,
      seat: { state: "free", graphicalSessionId: hello.graphicalSessionId },
    });
    if (hello.capabilities.capture.video) {
      expect(hello.videoProfile).toBe(1);
    } else {
      expect(hello).not.toHaveProperty("videoProfile");
    }
    if (hello.capabilities.capture.video || hello.capabilities.ownerViews) {
      expect(hello.media?.wireVersion).toBe(1);
      expect([["h264", "jpeg"], ["jpeg"]]).toContainEqual(hello.media?.codecs);
    } else {
      expect(hello).not.toHaveProperty("media");
    }
    const permissions = await client.request("permissions.get", {}, { deadline });
    expect(permissions).toEqual({
      capabilities: hello.capabilities,
      remedies: hello.remedies,
      session: hello.session,
    });

    // An unissued token exercises OPEN and its correlated CLOSE without a screen grant.
    const token = randomUUID();
    const reason = "Unknown, used or expired video attachment.";
    const mediaBytes: Buffer[] = [];
    const onRecord = vi.fn();
    const onLost = vi.fn();
    await expect(
      attachDriverMedia({
        endpoint: media,
        token,
        streamId: `dsp_${randomUUID()}` as DisplayStreamId,
        deadline,
        connect: capture(mediaBytes),
        onRecord,
        onLost,
      }),
    ).rejects.toThrow(reason);
    expect(Buffer.concat(mediaBytes)).toEqual(
      lengthPrefixedMediaRecord(
        encodeControlRecord({
          type: MediaRecordType.CLOSE,
          stream: 0,
          body: { requestId: token, reason },
        }),
      ),
    );
    expect(onRecord).not.toHaveBeenCalled();
    expect(onLost).not.toHaveBeenCalled();

    const exit = await client.request("helper.exit", {}, { deadline });
    expect(exit).toEqual({ exiting: true });
    await vi.waitFor(() => expect(child.exitCode).toBe(0), { timeout: 3_000 });
    // Compare the original response bytes with Desktop's canonical field order.
    // Session events may also appear between replies.
    const bytes = Buffer.concat(controlBytes);
    for (const [index, result] of [hello, permissions, exit].entries()) {
      expect(bytes.includes(encodeDriverFrame({ id: index + 1, result }))).toBe(true);
    }
  } finally {
    await client.close();
    if (child.exitCode === null && child.signalCode === null && child.kill()) {
      await once(child, "exit");
    }
    if (root) await rm(root, { recursive: true, force: true });
  }
});
