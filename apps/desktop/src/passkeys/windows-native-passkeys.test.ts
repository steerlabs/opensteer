import { EventEmitter } from "node:events";
import type { BaseWindow } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  buildAuthenticatorData,
  buildNoneAttestationObject,
  encodeCoseP256Key,
  PublicKeyCredentialCreationOptionsJSONSchema,
  PublicKeyCredentialRequestOptionsJSONSchema,
} from "@opensteer/browser-runtime-core/passkeys";
import { createNativePasskeys } from "./index.js";
import type { NativePasskeyRequest } from "./native-passkeys.js";
import { WindowsNativePasskeys } from "./windows-native-passkeys.js";

const { probe, execute } = vi.hoisted(() => ({ probe: vi.fn(), execute: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: probe,
  execFile: execute,
}));

beforeEach(() => {
  probe.mockReturnValue({ status: 0 });
});
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

function fixture(op: "create" | "get" = "get") {
  const handle = Buffer.alloc(8);
  handle.writeBigUInt64LE(9007199254740993n);
  const window = Object.assign(new EventEmitter(), {
    isDestroyed: vi.fn(() => false),
    getNativeWindowHandle: () => handle,
  });
  const base = {
    window: window as unknown as BaseWindow,
    origin: "https://login.example.com",
    rpId: "example.com",
    operationId: "request-1",
    deadline: Date.now() + 30_000,
  };
  const request: NativePasskeyRequest =
    op === "get"
      ? {
          ...base,
          op,
          options: PublicKeyCredentialRequestOptionsJSONSchema.parse({
            challenge: "AQI",
            userVerification: "required",
            allowCredentials: [{ type: "public-key", id: "Aw", transports: ["usb", "hybrid"] }],
          }),
        }
      : {
          ...base,
          op,
          options: PublicKeyCredentialCreationOptionsJSONSchema.parse({
            rp: { name: "Example" },
            user: { id: "BA", name: "account", displayName: "Account" },
            challenge: "AQI",
            pubKeyCredParams: [{ type: "public-key", alg: -7 }],
            excludeCredentials: [{ type: "public-key", id: "BQ" }],
            authenticatorSelection: {
              residentKey: "required",
              authenticatorAttachment: "platform",
            },
          }),
        };
  const write = vi.fn<(line: string) => void>();
  const child = Object.assign(new EventEmitter(), {
    stdin: Object.assign(new EventEmitter(), { write, end: vi.fn() }),
    kill: vi.fn(),
  });
  let done: (error: Error | null, output: string) => void;
  execute.mockImplementation((_file, _args, _options, callback: typeof done) => {
    done = callback;
    return child;
  });
  const controller = new AbortController();
  const native = createNativePasskeys({ platform: "win32", helperPath: "test-helper.exe" });
  return {
    child,
    controller,
    request,
    window,
    perform: () => native.perform(request, controller.signal),
    plan: () => JSON.parse(write.mock.calls[0]![0]) as { clientDataJSON: string },
    respond: (value: unknown, error: Error | null = null) => {
      done(error, JSON.stringify(value));
      child.emit("close");
    },
  };
}

function assertion(rpId = "example.com", flags = 5) {
  return {
    kind: "asserted",
    credentialId: "Aw==",
    transport: 1,
    authenticatorData: buildAuthenticatorData({ rpId, flags, signCount: 0 }).toString("base64"),
    signature: "AQI=",
    userHandle: "BA==",
  };
}

it("selects the existing Mac provider, never probes on Linux and caches a missing Windows API", async () => {
  const load = vi.fn();
  const linux = createNativePasskeys({ platform: "linux", load });
  expect(linux.available()).toBe(false);
  expect(load).not.toHaveBeenCalled();
  const mac = createNativePasskeys({ platform: "darwin", load });
  expect(load).toHaveBeenCalledOnce();
  expect(mac.available()).toBe(false);
  expect(probe).not.toHaveBeenCalled();
  probe.mockReturnValue({ status: 1 });
  const windows = createNativePasskeys({ platform: "win32" });
  expect(windows).toBeInstanceOf(WindowsNativePasskeys);
  expect(windows.available()).toBe(false);
  const { request, controller } = fixture();
  for (const native of [windows, linux])
    expect(await native.perform(request, controller.signal)).toEqual({
      kind: "refused",
      error: "NotAllowedError",
    });
  expect(probe).toHaveBeenCalledOnce();
  expect(probe).toHaveBeenCalledWith(
    expect.stringMatching(/opensteer-passkeys\.exe$/u),
    ["--probe"],
    expect.objectContaining({ windowsHide: true }),
  );
  expect(execute).not.toHaveBeenCalled();
});

it("binds assertions to the HWND, allowed credentials and exact client data sent to Windows", async () => {
  const { perform, plan, respond, request, window } = fixture();
  const result = perform();
  expect(execute).toHaveBeenCalledWith(
    "test-helper.exe",
    [],
    expect.objectContaining({ windowsHide: true }),
    expect.any(Function),
  );
  expect(plan()).toMatchObject({
    op: "get",
    hwnd: "9007199254740993",
    rpId: "example.com",
    deadline: request.deadline,
    credentials: [{ id: "Aw==", transports: 33 }],
    userVerification: "required",
  });
  const clientDataJSON = Buffer.from(plan().clientDataJSON, "base64");
  expect(JSON.parse(clientDataJSON.toString())).toEqual({
    type: "webauthn.get",
    origin: request.origin,
    challenge: "AQI",
    crossOrigin: false,
  });
  respond(assertion());
  expect(await result).toMatchObject({
    kind: "asserted",
    credentialId: Buffer.from([3]),
    clientDataJSON,
    signature: Buffer.from([1, 2]),
    userHandle: Buffer.from([4]),
    authenticatorAttachment: "cross-platform",
  });
  expect(window.listenerCount("closed")).toBe(0);
});

it("passes creation constraints and decodes a Windows attestation", async () => {
  const { perform, plan, respond } = fixture("create");
  const result = perform();
  expect(plan()).toMatchObject({
    op: "create",
    rpName: "Example",
    userId: "BA==",
    userName: "account",
    displayName: "Account",
    algorithms: [-7],
    credentials: [{ id: "BQ==", transports: 0 }],
    attachment: "platform",
    residentKey: "required",
  });
  const auth = buildAuthenticatorData({
    rpId: "example.com",
    flags: 0x41,
    signCount: 0,
    attested: {
      credentialId: Buffer.from([3]),
      publicKey: encodeCoseP256Key(
        Buffer.from("6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296", "hex"),
        Buffer.from("4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5", "hex"),
      ),
    },
  });
  const attestationObject = buildNoneAttestationObject(auth);
  respond({
    kind: "created",
    credentialId: "Aw==",
    attestationObject: attestationObject.toString("base64"),
    transport: 16,
    resident: true,
  });
  expect(await result).toMatchObject({
    kind: "created",
    authenticatorAttachment: "platform",
    transports: ["internal"],
    discoverable: true,
    publicKeyAlgorithm: -7,
    attestationObject,
  });
});

it("refuses malformed replies and mismatched RP, UV, operation or credential IDs", async () => {
  for (const value of [
    null,
    assertion("other.example"),
    assertion("example.com", 1),
    { ...assertion(), signature: "bad" },
    { ...assertion(), credentialId: "BQ==" },
    { ...assertion(), kind: "created" },
  ]) {
    const f = fixture();
    const pending = f.perform();
    f.respond(value);
    expect(await pending).toEqual({ kind: "refused", error: "NotAllowedError" });
  }
});

it("rejects invalid windows, expired requests, and allow lists with no supported type before launch", async () => {
  const f = fixture();
  f.window.getNativeWindowHandle().fill(0);
  expect((await f.perform()).kind).toBe("refused");
  const expired = fixture();
  vi.useFakeTimers();
  vi.setSystemTime(expired.request.deadline);
  expect((await expired.perform()).kind).toBe("refused");
  const future = fixture();
  if (future.request.op !== "get") throw new Error();
  future.request.options.allowCredentials[0]!.type = "future";
  expect(await future.perform()).toEqual({ kind: "refused", error: "NotSupportedError" });
  expect(execute).not.toHaveBeenCalled();
});

it.each(["abort", "closed", "timeout"])(
  "cancels on %s, ignores late replies and releases listeners",
  async (reason) => {
    vi.useFakeTimers();
    const f = fixture();
    const pending = f.perform();
    expect((await f.perform()).kind).toBe("refused");
    expect(execute).toHaveBeenCalledOnce();
    if (reason === "abort") f.controller.abort();
    if (reason === "closed") f.window.emit("closed");
    if (reason === "timeout") vi.advanceTimersByTime(30_000);
    expect(f.child.stdin.end).toHaveBeenCalledOnce();
    f.respond(assertion());
    expect(await pending).toEqual({
      kind: "refused",
      error: reason === "abort" ? "AbortError" : "NotAllowedError",
    });
    expect(f.window.listenerCount("closed")).toBe(0);
    vi.advanceTimersByTime(1_500);
    expect(f.child.kill).not.toHaveBeenCalled();
  },
);

it("preserves exclusions, handles helper failure and bounds unresponsive cancellation", async () => {
  vi.useFakeTimers();
  const f = fixture("create");
  const pending = f.perform();
  f.respond({ kind: "refused", error: "InvalidStateError" });
  expect(await pending).toEqual({ kind: "refused", error: "InvalidStateError" });
  const failed = fixture();
  const failure = failed.perform();
  failed.respond(assertion(), new Error("exit 1"));
  expect((await failure).kind).toBe("refused");
  const hung = fixture();
  const waiting = hung.perform();
  hung.controller.abort();
  expect((await waiting).kind).toBe("refused");
  vi.advanceTimersByTime(1_000);
  expect(hung.child.kill).toHaveBeenCalledOnce();
});
