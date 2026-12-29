import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import type { BaseWindow, WebContents } from "electron";
import type { PasskeyAuthenticatorOutcome } from "@opensteer/browser-runtime-core/passkeys";
import { DesktopPasskeyRequests } from "./passkey-requests.js";
import type { DesktopBrowserControlObservation } from "../connections/host-transport.js";
import { PasskeyTestAuthenticator } from "@opensteer/browser-runtime-core/test-support/passkey-test-authenticator";
const requestId = "e2799da2-9fe9-438e-a160-47e275ee2703";
const successful = {
  kind: "asserted",
  credentialId: new Uint8Array([1]),
  clientDataJSON: new TextEncoder().encode(
    JSON.stringify({
      type: "webauthn.get",
      challenge: "AQID",
      origin: "https://login.example.test",
      crossOrigin: false,
    }),
  ),
  authenticatorData: new Uint8Array([2]),
  signature: new Uint8Array([3]),
  userHandle: null,
  authenticatorAttachment: "platform",
} satisfies PasskeyAuthenticatorOutcome;
function fixture(
  nativeView = false,
  ownOriginsOrOpts:
    | readonly string[]
    | {
        readonly ownOrigins?: readonly string[];
        readonly frameOrigins?: Map<string, string>;
      } = {},
) {
  const opts: {
    readonly ownOrigins?: readonly string[];
    readonly frameOrigins?: Map<string, string>;
  } = "length" in ownOriginsOrOpts ? { ownOrigins: ownOriginsOrOpts } : ownOriginsOrOpts;
  let binding: object | "streamed" | null = nativeView ? {} : "streamed";
  let presentationChanged = () => {};
  let observe: (event: DesktopBrowserControlObservation) => void = () => {};
  const sent: unknown[] = [];
  const admittedFrames =
    opts.frameOrigins ??
    new Map<string, string>([
      ["9d4c2c2b-0907-4b64-9a4e-83f2de9b7b11", "https://frames.browser-host.test"],
    ]);
  let focused = true;
  let visible = true;
  let minimized = false;
  const contents = Object.assign(new EventEmitter(), { id: 7 });
  const window = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isFocused: () => focused,
    isVisible: () => visible,
    isMinimized: () => minimized,
    webContents: contents,
  });
  const resolveWindow = vi.fn<(contents: WebContents) => BaseWindow | null>(
    () => window as unknown as BaseWindow,
  );
  const perform = vi.fn<import("./native-passkeys.js").NativePasskeys["perform"]>();
  const service = new DesktopPasskeyRequests({
    presentations: {
      passkeyBinding: () => binding,
      observePasskeyPresentation: (listener: () => void) => {
        presentationChanged = listener;
        return () => {};
      },
    },
    native: { available: () => true, perform },
    ownOrigins: () => opts.ownOrigins ?? ["https://deployment.test"],
    hasBrowserFrame: (windowId, id) => windowId === 7 && admittedFrames.has(id),
    browserFrameOrigin: (windowId, id) =>
      windowId === 7 ? (admittedFrames.get(id) ?? null) : null,
    windowForContents: resolveWindow,
    transport: {
      observeBrowserControl: (listener) => {
        observe = listener;
        return () => {};
      },
      sendBrowserControl: (_owner, _connection, message) => {
        sent.push(message);
      },
    },
  });
  service.attachWindow(window as unknown as BaseWindow & { webContents: WebContents });
  const base = {
    ownerId: 7,
    connectionId: "socket",
    sessionId: "bsn_e2799da2-9fe9-438e-a160-47e275ee2703",
    mode: "control" as const,
  };
  const emit = (event: object) =>
    observe({ ...base, ...event } as DesktopBrowserControlObservation);
  emit({ type: "admitted" });
  emit({
    type: "message",
    message: { type: "browser.snapshot", passkeys: "native", passkeyConsumerToken: requestId },
  });
  emit({ type: "presentation", surfaceId: "tab" });
  const request = {
    type: "browser.passkey.request",
    requestId,
    ceremonyId: requestId,
    surfaceId: "tab",
    documentId: "document",
    op: "get",
    origin: "https://login.example.test",
    rpId: "example.test",
    options: {
      challenge: "AQID",
      allowCredentials: [],
      userVerification: "preferred",
      extensions: {},
    },
    clientDataJSON: "AQID",
    cause: { person: requestId },
    deadline: Date.now() + 10_000,
  };
  return {
    changePresentation: (next: object | "streamed" | null) => {
      binding = next;
      presentationChanged();
    },
    setWindowState: (state: { focused?: boolean; visible?: boolean; minimized?: boolean }) => {
      if (state.focused !== undefined) focused = state.focused;
      if (state.visible !== undefined) visible = state.visible;
      if (state.minimized !== undefined) minimized = state.minimized;
    },
    admittedFrames,
    service,
    sent,
    emit,
    request,
    perform,
    window,
    contents: contents as unknown as WebContents,
    resolveWindow,
  };
}
it("refuses unknown IDs and resolves the presenting window before the native call", async () => {
  const f = fixture();
  f.perform.mockImplementation((request, signal) =>
    new PasskeyTestAuthenticator().ceremony({ ...request, signal }),
  );
  await expect(f.service.present(f.contents, requestId)).rejects.toThrow();
  f.emit({ type: "message", message: f.request });
  await vi.waitFor(() => expect(f.perform).toHaveBeenCalledTimes(1));
  expect(f.resolveWindow).toHaveBeenCalledWith(f.contents);
  expect(f.perform.mock.calls[0]![0].window).toBe(f.window);
  await vi.waitFor(() => expect(f.sent).toHaveLength(1));
  f.service.dispose();
});
it.each(["closed", "reload", "socket", "presentation"])(
  "cancels and settles promptly on %s",
  async (ending) => {
    const f = fixture();
    let finish: (outcome: PasskeyAuthenticatorOutcome) => void = () => {};
    f.perform.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    f.emit({ type: "message", message: f.request });
    await vi.waitFor(() => expect(f.perform).toHaveBeenCalledTimes(1));
    if (ending === "closed") f.window.emit("closed");
    if (ending === "reload")
      f.contents.emit("did-start-navigation", {}, "app://opensteer/", false, true);
    if (ending === "socket") f.emit({ type: "closed" });
    if (ending === "presentation") f.emit({ type: "presentation", surfaceId: "other" });
    expect(f.perform.mock.calls[0]![1].aborted).toBe(true);
    finish(successful);
    await Promise.resolve();
    expect(f.sent).toEqual([{ type: "passkey.cancel", requestId }]);
    await expect(f.service.present(f.contents, requestId)).rejects.toThrow();
    f.service.dispose();
  },
);
it.each([{ focused: false }, { visible: false }, { minimized: true }])(
  "asks for a passkey in the window the person is in: %o",
  async (state) => {
    const f = fixture();
    f.perform.mockResolvedValue(successful);
    f.setWindowState(state);
    f.emit({ type: "message", message: f.request });
    await vi.waitFor(() => expect(f.sent).toEqual([{ type: "passkey.cancel", requestId }]));
    expect(f.perform).not.toHaveBeenCalled();
    f.service.dispose();
  },
);
it.each(["hide", "minimize"])("ends a running passkey when its window goes: %s", async (gone) => {
  const f = fixture();
  f.perform.mockImplementation(() => new Promise(() => {}));
  f.emit({ type: "message", message: f.request });
  await vi.waitFor(() => expect(f.perform).toHaveBeenCalledTimes(1));
  // The system's own sheet takes the keyboard while it is open: that ends nothing.
  f.setWindowState({ focused: false });
  f.window.emit("blur");
  expect(f.sent).toEqual([]);
  f.window.emit(gone);
  expect(f.perform.mock.calls[0]![1].aborted).toBe(true);
  expect(f.sent).toEqual([{ type: "passkey.cancel", requestId }]);
  f.service.dispose();
});
it("asks for a passkey on the tab shown, not on one kept ready", async () => {
  const f = fixture();
  f.perform.mockResolvedValue(successful);
  f.emit({ type: "presentation", surfaceId: "tab", selected: false });
  f.emit({ type: "message", message: f.request });
  expect(f.sent).toEqual([{ type: "passkey.cancel", requestId }]);
  f.emit({ type: "presentation", surfaceId: "tab", selected: true });
  f.emit({ type: "message", message: f.request });
  await vi.waitFor(() => expect(f.perform).toHaveBeenCalledOnce());
  f.service.dispose();
});
it("keeps an offer the person has not answered while its window is away", async () => {
  const f = fixture();
  f.emit({
    type: "message",
    message: {
      type: "browser.passkey.offer",
      requestId,
      surfaceId: "tab",
      op: "get",
      rpId: "example.test",
      deadline: f.request.deadline,
    },
  });
  f.window.emit("minimize");
  expect(f.sent).toEqual([]);
  await f.service.present(f.contents, requestId);
  expect(f.sent).toEqual([{ type: "passkey.claim", requestId }]);
  f.service.dispose();
});
it("claims an offer only after Continue and rejects own sites and dead windows", async () => {
  const f = fixture();
  f.emit({
    type: "message",
    message: {
      type: "browser.passkey.offer",
      requestId,
      surfaceId: "tab",
      op: "get",
      rpId: "example.test",
      deadline: f.request.deadline,
    },
  });
  expect(f.perform).not.toHaveBeenCalled();
  await f.service.present(f.contents, requestId);
  expect(f.sent).toEqual([{ type: "passkey.claim", requestId }]);
  f.emit({ type: "message", message: { ...f.request, origin: "https://deployment.test" } });
  expect(f.perform).not.toHaveBeenCalled();
  f.service.dispose();
});
it("rejects a forged client data result and a missing presentation window", async () => {
  const f = fixture();
  f.resolveWindow.mockReturnValueOnce(null);
  f.emit({ type: "message", message: f.request });
  expect(f.perform).not.toHaveBeenCalled();
  expect(f.sent).toContainEqual({ type: "passkey.cancel", requestId });
  f.service.dispose();
  const second = fixture();
  second.perform.mockResolvedValue({
    kind: "asserted",
    credentialId: new Uint8Array([1]),
    clientDataJSON: new TextEncoder().encode(
      JSON.stringify({
        type: "webauthn.get",
        challenge: "AQID",
        origin: "https://other.test",
        crossOrigin: false,
      }),
    ),
    authenticatorData: new Uint8Array([2]),
    signature: new Uint8Array([3]),
    userHandle: null,
    authenticatorAttachment: "platform",
  });
  second.emit({ type: "message", message: second.request });
  await vi.waitFor(() =>
    expect(second.sent).toContainEqual({
      type: "passkey.respond",
      requestId,
      outcome: { kind: "refused", error: "NotAllowedError" },
    }),
  );
  second.service.dispose();
});
it("never forwards native success after the deadline", async () => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    let finish: (value: PasskeyAuthenticatorOutcome) => void = () => {};
    f.perform.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    f.emit({ type: "message", message: f.request });
    vi.advanceTimersByTime(10_001);
    finish(successful);
    await Promise.resolve();
    expect(f.perform.mock.calls[0]![1].aborted).toBe(true);
    expect(f.sent).toEqual([{ type: "passkey.cancel", requestId }]);
    f.service.dispose();
  } finally {
    vi.useRealTimers();
  }
});
it("lets either presenting window claim the same offer without sharing request ownership", async () => {
  const f = fixture();
  const contents = Object.assign(new EventEmitter(), { id: 8 });
  const window = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    webContents: contents,
  });
  f.service.attachWindow(window as unknown as BaseWindow & { webContents: WebContents });
  f.resolveWindow.mockImplementation((sender) =>
    sender.id === 8 ? (window as unknown as BaseWindow) : (f.window as unknown as BaseWindow),
  );
  const second = { ownerId: 8, connectionId: "second" };
  f.emit({ ...second, type: "admitted" });
  f.emit({
    ...second,
    type: "message",
    message: { type: "browser.snapshot", passkeys: "native", passkeyConsumerToken: requestId },
  });
  f.emit({ ...second, type: "presentation", surfaceId: "tab" });
  const offer = {
    type: "browser.passkey.offer",
    requestId,
    surfaceId: "tab",
    op: "get",
    rpId: "example.test",
    deadline: f.request.deadline,
  };
  f.emit({ type: "message", message: offer });
  f.emit({ ...second, type: "message", message: offer });
  await f.service.present(contents as unknown as WebContents, requestId);
  await f.service.present(f.contents, requestId);
  expect(f.sent).toEqual([
    { type: "passkey.claim", requestId },
    { type: "passkey.claim", requestId },
  ]);
  f.emit({ ...second, type: "message", message: { type: "browser.passkey.withdrawn", requestId } });
  await expect(f.service.present(contents as unknown as WebContents, requestId)).rejects.toThrow();
  await expect(f.service.present(f.contents, requestId)).resolves.toBeUndefined();
  f.service.dispose();
});

it("round trips an empty normalized algorithm set without restoring page defaults", async () => {
  const {
    PublicKeyCredentialCreationOptionsJSONSchema,
    PasskeyCeremonySchema,
    BrowserPasskeyRequestSchema,
    passkeyBytesToJSON,
  } = await import("@opensteer/protocol/passkeys");
  const f = fixture();
  const software = new PasskeyTestAuthenticator();
  f.perform.mockImplementation((request, signal) => software.ceremony({ ...request, signal }));
  const options = PublicKeyCredentialCreationOptionsJSONSchema.parse({
    rp: { name: "Example" },
    user: { id: "AQID", name: "person@example.test", displayName: "Example" },
    challenge: "AQID",
    pubKeyCredParams: [{ type: "future-credential", alg: -7 }],
  });
  expect(options.pubKeyCredParams).toEqual([]);
  try {
    const ceremony = PasskeyCeremonySchema.parse(
      JSON.parse(
        JSON.stringify({
          ...f.request,
          type: "passkey.ceremony",
          requestId: undefined,
          op: "create",
          options: passkeyBytesToJSON(options),
        }),
      ),
    );
    expect(ceremony.options).toMatchObject({ pubKeyCredParams: [] });
    const request = BrowserPasskeyRequestSchema.parse(
      JSON.parse(JSON.stringify({ ...ceremony, type: "browser.passkey.request", requestId })),
    );
    f.emit({ type: "message", message: request });
    await vi.waitFor(() =>
      expect(f.sent).toEqual([
        {
          type: "passkey.respond",
          requestId,
          outcome: { kind: "refused", error: "NotSupportedError" },
        },
      ]),
    );
    expect(f.perform.mock.calls[0]![0].options).toMatchObject({ pubKeyCredParams: [] });
  } finally {
    f.service.dispose();
  }
});

it.each(["release", "replacement", "failure"])(
  "cancels a native-view request on presentation %s while its socket stays subscribed",
  async (ending) => {
    const f = fixture(true);
    let complete: (outcome: PasskeyAuthenticatorOutcome) => void = () => {};
    f.perform.mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    try {
      f.emit({ type: "message", message: f.request });
      await vi.waitFor(() => expect(f.perform).toHaveBeenCalledTimes(1));
      f.changePresentation(ending === "replacement" ? {} : null);
      expect(f.perform.mock.calls[0]![1].aborted).toBe(true);
      complete(successful);
      await Promise.resolve();
      expect(f.sent).toEqual([{ type: "passkey.cancel", requestId }]);
      await expect(f.service.present(f.contents, requestId)).rejects.toThrow();
    } finally {
      f.service.dispose();
    }
  },
);

it("does not cancel local passkeys when an own Home origin is a bare hostname", async () => {
  const f = fixture(false, ["http://mac-studio:4142", "not a url"]);
  f.perform.mockResolvedValue(successful);
  try {
    f.emit({ type: "message", message: f.request });
    await vi.waitFor(() => expect(f.perform).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(f.sent).toEqual([
        expect.objectContaining({
          type: "passkey.respond",
          requestId,
          outcome: expect.objectContaining({ kind: "asserted" }),
        }),
      ]),
    );
  } finally {
    f.service.dispose();
  }
});

it("refuses local passkeys for an own Home site regardless of scheme or port", async () => {
  const f = fixture(false, ["http://own-scheme.test:8080"]);
  f.perform.mockResolvedValue(successful);
  try {
    f.emit({
      type: "message",
      message: {
        ...f.request,
        origin: "https://app.own-scheme.test",
        rpId: "own-scheme.test",
      },
    });
    await vi.waitFor(() => expect(f.sent).toEqual([{ type: "passkey.cancel", requestId }]));
    expect(f.perform).not.toHaveBeenCalled();
  } finally {
    f.service.dispose();
  }
});

it("refuses local passkeys whose origin matches a bare-hostname own Home", async () => {
  const f = fixture(false, ["http://mac-studio:4142"]);
  f.perform.mockResolvedValue(successful);
  try {
    f.emit({
      type: "message",
      message: {
        ...f.request,
        origin: "https://mac-studio",
        rpId: "mac-studio",
      },
    });
    await vi.waitFor(() => expect(f.sent).toEqual([{ type: "passkey.cancel", requestId }]));
    expect(f.perform).not.toHaveBeenCalled();
  } finally {
    f.service.dispose();
  }
});

const hostedFrameId = "9d4c2c2b-0907-4b64-9a4e-83f2de9b7b11";
function hostedCreateInput(
  overrides: Partial<import("@opensteer/protocol/desktop").DesktopHostedPasskeyRequest> = {},
) {
  return {
    frameId: hostedFrameId,
    requestId: "hosted-create-1",
    op: "create" as const,
    origin: "https://login.example.test",
    committedUrl: "https://login.example.test/signup",
    rpId: "example.test",
    options: {
      rp: { id: "example.test", name: "Example" },
      user: { id: "AQIDBA", name: "alice@example.test", displayName: "Alice" },
      challenge: "AQIDBAUGBwg",
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required" },
      attestation: "direct",
      extensions: { credProps: true },
    },
    timeoutMs: 60_000,
    ...overrides,
  };
}
function hostedGetInput(
  overrides: Partial<import("@opensteer/protocol/desktop").DesktopHostedPasskeyRequest> = {},
) {
  return {
    frameId: hostedFrameId,
    requestId: "hosted-get-1",
    op: "get" as const,
    origin: "https://login.example.test",
    committedUrl: "https://login.example.test/signin",
    rpId: "example.test",
    options: {
      challenge: "AQIDBAUGBwg",
      rpId: "example.test",
      allowCredentials: [],
      userVerification: "required",
    },
    timeoutMs: 60_000,
    ...overrides,
  };
}

it("performs hosted create() and get() with software authenticator and returns valid W3C JSON", async () => {
  const f = fixture();
  const software = new PasskeyTestAuthenticator();
  f.perform.mockImplementation((req, signal) => software.ceremony({ ...req, signal }));
  try {
    const reg = await f.service.performHosted(f.contents, hostedCreateInput());
    expect("responseJson" in reg).toBe(true);
    if (!("responseJson" in reg)) throw new Error("expected registration responseJson");
    const regJson = JSON.parse(reg.responseJson);
    expect(regJson.type).toBe("public-key");
    expect(regJson.id).toBe(regJson.rawId);
    expect(regJson.authenticatorAttachment).toBe("platform");
    expect(regJson.response.attestationObject).toBeTruthy();
    expect(regJson.response.authenticatorData).toBeTruthy();
    expect(regJson.response.publicKeyAlgorithm).toBe(-7);
    expect(regJson.clientExtensionResults).toEqual({ credProps: { rk: true } });

    const auth = await f.service.performHosted(f.contents, hostedGetInput());
    expect("responseJson" in auth).toBe(true);
    if (!("responseJson" in auth)) throw new Error("expected assertion responseJson");
    const authJson = JSON.parse(auth.responseJson);
    expect(authJson.id).toBe(regJson.id);
    expect(authJson.response.signature).toBeTruthy();
  } finally {
    f.service.dispose();
  }
});

it("enforces all 4 hosted hardening rules: committed origin, key window, frame admission, ownOrigins, PSL, and global one-at-a-time lock", async () => {
  const f = fixture();
  let finish: (outcome: PasskeyAuthenticatorOutcome) => void = () => {};
  f.perform.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  try {
    // 1. Committed URL origin mismatch / HTTP / credentials refused without calling native.
    expect(
      await f.service.performHosted(
        f.contents,
        hostedGetInput({ committedUrl: "https://other.example.test/signin" }),
      ),
    ).toEqual({ errorName: "NotAllowedError" });
    expect(
      await f.service.performHosted(
        f.contents,
        hostedGetInput({ committedUrl: "http://login.example.test/signin" }),
      ),
    ).toEqual({ errorName: "NotAllowedError" });
    expect(
      await f.service.performHosted(
        f.contents,
        hostedGetInput({ committedUrl: "https://user:pass@login.example.test/signin" }),
      ),
    ).toEqual({ errorName: "NotAllowedError" });

    // 2. Non-key (unfocused / hidden / minimized) window refused before ASAuthorization starts.
    f.setWindowState({ focused: false });
    expect(await f.service.performHosted(f.contents, hostedGetInput())).toEqual({
      errorName: "NotAllowedError",
    });
    f.setWindowState({ focused: true, visible: false });
    expect(await f.service.performHosted(f.contents, hostedGetInput())).toEqual({
      errorName: "NotAllowedError",
    });
    f.setWindowState({ visible: true, minimized: true });
    expect(await f.service.performHosted(f.contents, hostedGetInput())).toEqual({
      errorName: "NotAllowedError",
    });
    f.setWindowState({ minimized: false });

    // 3. Unadmitted frameId, ownOrigins, and wrong PSL rpId refused.
    expect(
      await f.service.performHosted(
        f.contents,
        hostedGetInput({ frameId: "11111111-1111-4111-8111-111111111111" }),
      ),
    ).toEqual({ errorName: "NotAllowedError" });
    expect(
      await f.service.performHosted(
        f.contents,
        hostedGetInput({
          origin: "https://deployment.test",
          committedUrl: "https://deployment.test/login",
          rpId: "deployment.test",
        }),
      ),
    ).toEqual({ errorName: "NotAllowedError" });
    expect(
      await f.service.performHosted(f.contents, hostedGetInput({ rpId: "other.test" })),
    ).toEqual({ errorName: "SecurityError" });
    expect(f.perform).not.toHaveBeenCalled();

    // 4. Global one-at-a-time lock across hosted + hosted AND hosted + local!
    const firstP = f.service.performHosted(f.contents, hostedGetInput({ requestId: "h-1" }));
    await vi.waitFor(() => expect(f.perform).toHaveBeenCalledTimes(1));

    // Concurrent second hosted ceremony refused immediately.
    expect(await f.service.performHosted(f.contents, hostedGetInput({ requestId: "h-2" }))).toEqual(
      { errorName: "NotAllowedError" },
    );
    expect(f.perform).toHaveBeenCalledTimes(1);

    // Concurrent local browser passkey request is cancelled without calling native.
    f.emit({ type: "message", message: f.request });
    await vi.waitFor(() => expect(f.sent).toContainEqual({ type: "passkey.cancel", requestId }));
    expect(f.perform).toHaveBeenCalledTimes(1);

    // Window blur does NOT cancel an active ASAuthorization sheet.
    f.window.emit("blur");
    expect(f.perform.mock.calls[0]![1].aborted).toBe(false);

    // Window hide DOES cancel the active hosted ceremony cleanly.
    f.window.emit("hide");
    expect(f.perform.mock.calls[0]![1].aborted).toBe(true);
    finish(successful);
    expect(await firstP).toEqual({ errorName: "AbortError" });

    // Frame release (cancelHostedFrame) also cancels an active hosted ceremony.
    const secondP = f.service.performHosted(f.contents, hostedGetInput({ requestId: "h-3" }));
    await vi.waitFor(() => expect(f.perform).toHaveBeenCalledTimes(2));
    f.service.cancelHostedFrame(7, hostedFrameId);
    expect(f.perform.mock.calls[1]![1].aborted).toBe(true);
    finish(successful);
    expect(await secondP).toEqual({ errorName: "AbortError" });
  } finally {
    f.service.dispose();
  }
});

it("handles bare/intranet ownOrigins safely in hosted passkeys, compares scheme-independently, and refuses the frame's own origin", async () => {
  const software = new PasskeyTestAuthenticator();
  const f = fixture(false, {
    ownOrigins: ["http://mac-studio:4142", "http://own-scheme.test:8080"],
    frameOrigins: new Map([[hostedFrameId, "https://slot.fleet-host.test"]]),
  });
  f.perform.mockImplementation((req, signal) => software.ceremony({ ...req, signal }));
  try {
    // 1. Bare hostname in ownOrigins ("http://mac-studio:4142") must NOT throw or break hosted passkeys.
    const created = await f.service.performHosted(f.contents, hostedCreateInput());
    expect("responseJson" in created).toBe(true);

    // 2. Scheme-independent match: http://own-scheme.test:8080 blocks https://app.own-scheme.test.
    const callsBefore = f.perform.mock.calls.length;
    expect(
      await f.service.performHosted(
        f.contents,
        hostedGetInput({
          origin: "https://app.own-scheme.test",
          committedUrl: "https://app.own-scheme.test/login",
          rpId: "own-scheme.test",
        }),
      ),
    ).toEqual({ errorName: "NotAllowedError" });

    // 3. Hosted frame's own registered origin ("https://slot.fleet-host.test") is refused even when not in ownOrigins.
    expect(
      await f.service.performHosted(
        f.contents,
        hostedGetInput({
          origin: "https://slot.fleet-host.test",
          committedUrl: "https://slot.fleet-host.test/auth",
          rpId: "fleet-host.test",
        }),
      ),
    ).toEqual({ errorName: "NotAllowedError" });
    expect(
      await f.service.performHosted(
        f.contents,
        hostedGetInput({
          origin: "https://sub.fleet-host.test",
          committedUrl: "https://sub.fleet-host.test/auth",
          rpId: "fleet-host.test",
        }),
      ),
    ).toEqual({ errorName: "NotAllowedError" });
    expect(f.perform).toHaveBeenCalledTimes(callsBefore);
  } finally {
    f.service.dispose();
  }
});
