import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { desktopAppKey } from "@opensteer/integration-core/computer-app";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  MediaCodec,
  MediaFrameFlags,
  MediaRecordType,
  decodeMediaRecord,
  encodeControlRecord,
  encodeFrameRecord,
  type MediaRecord,
} from "@opensteer/media/wire";
import {
  computerUseDriverMaxFrameBytes,
  computerUseDriverMaxMediaRecordBytes,
  decodeMacVideoAttachmentRecord,
  encodeDriverFrame,
} from "@opensteer/protocol";
import {
  v12WireIdentities,
  v12WireParams,
  v12WireResults,
} from "@opensteer/protocol/test-support/computer-use-driver-wire";
import {
  LengthPrefixedFrameReader,
  LengthPrefixedJsonReader,
} from "@opensteer/shared/lengthPrefixedJson";
import { macHelperParams, macHelperRefusal } from "../helper-client.js";
import {
  ComputerUsePlatformUnavailable,
  PortableComputerUseDriver,
  linuxComputerUseStrategy,
  selectComputerUsePlatform,
  windowsComputerUseStrategy,
} from "./index.js";
import { lengthPrefixedMediaRecord } from "./driver-media.js";
import { linuxComputerUseBackend, linuxComputerUseSocketPath } from "./linux.js";
import type { PortableComputerUseDriverOptions } from "./portable.js";
import { PortableComputerUseSidecar, portableComputerUseHelperNotBuilt } from "./sidecar.js";
import type { PortableComputerUseStrategy } from "./strategy.js";
import { windowsComputerUsePipeHash, windowsComputerUsePipePath } from "./windows.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("computer use platform strategies", () => {
  it("names a per-user Windows pipe and a Linux socket in the runtime directory", () => {
    const hash = windowsComputerUsePipeHash({ username: "Ada", homeDirectory: "C:\\Users\\Ada" });
    expect(hash).toMatch(/^[0-9a-f]{16}$/u);
    expect(hash).toBe(
      windowsComputerUsePipeHash({ username: "ada", homeDirectory: "c:\\users\\ada" }),
    );
    expect(hash).not.toBe(
      windowsComputerUsePipeHash({ username: "Grace", homeDirectory: "C:\\Users\\Grace" }),
    );
    expect(windowsComputerUsePipePath(hash)).toBe(`\\\\.\\pipe\\opensteer-computer-use-${hash}`);
    expect(linuxComputerUseSocketPath({ XDG_RUNTIME_DIR: "/run/user/1000" })).toBe(
      "/run/user/1000/opensteer/computer-use.sock",
    );
    expect(() => linuxComputerUseSocketPath({})).toThrow(ComputerUsePlatformUnavailable);
    expect(linuxComputerUseBackend({ XDG_SESSION_TYPE: "wayland" })).toBe("linux-wayland");
    expect(linuxComputerUseBackend({ WAYLAND_DISPLAY: "wayland-0" })).toBe("linux-wayland");
    expect(linuxComputerUseBackend({ XDG_SESSION_TYPE: "x11", WAYLAND_DISPLAY: "x" })).toBe(
      "linux-x11",
    );
  });

  it("keeps the Swift helper on a Mac and has no strategy without a graphical session", () => {
    expect(selectComputerUsePlatform("darwin", { homeDirectory: "/Users/ada" })).toMatchObject({
      kind: "macos-helper",
      protocolVersion: 11,
    });
    expect(selectComputerUsePlatform("win32")).toMatchObject({
      kind: "v12-driver",
      backend: "windows",
      protocolVersion: 12,
    });
    expect(selectComputerUsePlatform("linux", { env: {} })).toBeInstanceOf(
      ComputerUsePlatformUnavailable,
    );
    expect(selectComputerUsePlatform("freebsd")).toBeInstanceOf(ComputerUsePlatformUnavailable);
  });
});

describe("the v11 ↔ v12 adapter in front of the Swift helper", () => {
  const mac = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null };

  it("refuses what only a Windows or Linux driver reads before it reaches Swift", () => {
    const windowsApp = { access: "read", identity: v12WireIdentities.windowsDesktop };
    expect(macHelperRefusal("session.observe", { sessionId: "s", app: windowsApp })?.code).toBe(
      "unsupported",
    );
    expect(
      macHelperRefusal("display.start", {
        target: { kind: "native-window", platform: "linux", bindingId: "b" },
      })?.code,
    ).toBe("unsupported");
    expect(macHelperRefusal("seat.acquire", {})?.code).toBe("unsupported");
  });

  it("sends every protocol-11 request unchanged and folds a tagged Mac identity", () => {
    const params = { sessionId: "s", app: { access: "read", identity: mac } };
    expect(macHelperRefusal("session.observe", params)).toBeNull();
    expect(macHelperParams(params)).toBe(params);
    expect(
      macHelperParams({
        sessionId: "s",
        app: { access: "read", identity: { platform: "macos", ...mac } },
      }),
    ).toEqual(params);
    const target = { kind: "mac-window", bindingId: "b" };
    expect(macHelperRefusal("display.start", { target })).toBeNull();
  });

  it("reads only the schema's identity positions and passes an opaque payload verbatim", () => {
    // A data.invoke input is the caller's own JSON: whatever it happens to hold — a
    // native-window target, a Windows identity, a tagged Mac identity — is never inspected.
    const opaque = {
      kind: "native-window",
      platform: "linux",
      nested: {
        app: { platform: "macos", ...mac },
        target: { kind: "native-display", platform: "windows", bindingId: "b" },
        windows: v12WireIdentities.windowsDesktop,
      },
    };
    const invoke = { connectionId: "c", operation: "notes.create", input: opaque };
    expect(macHelperRefusal("data.invoke", invoke)).toBeNull();
    const sent = macHelperParams(invoke, "data.invoke");
    expect(sent).toBe(invoke);
    expect(JSON.stringify(sent)).toBe(JSON.stringify(invoke));

    // Beside the schema positions, other fields of a request are not read either.
    const deep = {
      sessionId: "s",
      app: { access: "read", identity: mac },
      note: { app: { identity: { platform: "macos", ...mac } }, target: opaque },
    };
    expect(macHelperRefusal("session.observe", deep)).toBeNull();
    expect(macHelperParams(deep, "session.observe")).toBe(deep);

    // The four positions themselves are still read.
    expect(macHelperRefusal("window.resolve", { app: v12WireIdentities.linux })?.code).toBe(
      "unsupported",
    );
    expect(
      macHelperRefusal("display.start", {
        target: { app: v12WireIdentities.windowsDesktop },
      })?.code,
    ).toBe("unsupported");
    expect(macHelperParams({ app: { platform: "macos", ...mac } }, "view.windows")).toEqual({
      app: mac,
    });
    expect(
      macHelperParams({ target: { kind: "x", app: { platform: "macos", ...mac } } }, "y"),
    ).toEqual({ target: { kind: "x", app: mac } });
  });
});

interface FakeDriver {
  readonly received: { method: string; params: Record<string, unknown> }[];
  answer: (method: string, params: Record<string, unknown>) => unknown;
}

async function fakeDriver(
  hello: unknown = v12WireResults.hello,
  options: {
    /** Listen only when a launched driver would: never, until `listen` is called. */
    readonly listenLater?: boolean;
    readonly driver?: (
      strategy: PortableComputerUseStrategy,
      listen: () => Promise<void>,
    ) => Partial<PortableComputerUseDriverOptions>;
  } = {},
): Promise<{
  readonly driver: PortableComputerUseDriver;
  readonly fake: FakeDriver;
  readonly strategy: PortableComputerUseStrategy;
  readonly sockets: Set<Socket>;
}> {
  const root = await mkdtemp(path.join(process.platform === "darwin" ? "/tmp" : tmpdir(), "oscd-"));
  const strategy =
    process.platform === "win32"
      ? windowsComputerUseStrategy(`test-${randomBytes(6).toString("hex")}`)
      : linuxComputerUseStrategy({ XDG_RUNTIME_DIR: root, XDG_SESSION_TYPE: "wayland" });
  const fake: FakeDriver = {
    received: [],
    answer: (method) => (v12WireResults as Record<string, unknown>)[method],
  };
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    const reader = new LengthPrefixedJsonReader(computerUseDriverMaxFrameBytes);
    socket.on("data", (chunk: Buffer) => {
      for (const frame of reader.push(chunk) as {
        id: number;
        method: string;
        params: Record<string, unknown>;
      }[]) {
        fake.received.push({ method: frame.method, params: frame.params });
        const result = frame.method === "hello" ? hello : fake.answer(frame.method, frame.params);
        socket.write(
          encodeDriverFrame(
            result instanceof Error
              ? { id: frame.id, error: { code: result.message, message: "Refused." } }
              : { id: frame.id, result },
          ),
        );
      }
    });
  });
  if (process.platform !== "win32") {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.dirname(strategy.endpoint), { recursive: true });
  }
  let listening: Promise<void> | undefined;
  const listen = () =>
    (listening ??= new Promise<void>((resolve) => server.listen(strategy.endpoint, resolve)));
  if (!options.listenLater) await listen();
  const driver = new PortableComputerUseDriver({
    strategy,
    clientVersion: "0.1.219",
    ...options.driver?.(strategy, listen),
  });
  cleanups.push(async () => {
    await driver.close();
    for (const socket of sockets) socket.destroy();
    if (listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  return { driver, fake, strategy, sockets };
}

describe("a Windows or Linux driver behind the bridge", () => {
  const { seatLeaseId: _lease, ...act } = v12WireParams["session.act"];

  it("says hello in protocol 12 and answers permissions as flags and structured remedies", async () => {
    const { driver, fake } = await fakeDriver();
    const answer = (await driver.request("permissions.get", {})) as {
      permissions: unknown;
      computerUseVersion: number;
    };
    expect(fake.received[0]).toMatchObject({
      method: "hello",
      params: { protocolVersion: 12, minProtocolVersion: 12, clientVersion: "0.1.219" },
    });
    expect(answer.computerUseVersion).toBe(2);
    const description = driver.description();
    expect(description?.protocolVersion).toBe(12);
    expect(description?.remedies.map(({ code }) => code)).toEqual(["linux-portal-remote-desktop"]);
    // Never an Apple feature on Windows or Linux.
    expect(Object.values(description?.capabilities.apple ?? {})).not.toContain(true);
  });

  it("takes the input seat for exactly the app an act is for, once", async () => {
    const { driver, fake } = await fakeDriver();
    const sample = v12WireResults["seat.acquire"].seat;
    const grantedAt = new Date().toISOString();
    const seat = {
      ...sample,
      consent: {
        ...sample.consent,
        grantedAt,
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      },
      since: grantedAt,
    };
    fake.answer = (method) => {
      if (method === "seat.acquire") return { seat };
      return (v12WireResults as Record<string, unknown>)[method];
    };
    await driver.request("session.open", v12WireParams["session.open"]);
    await driver.request("session.act", act);
    await driver.request("session.act", act);
    const methods = fake.received.map(({ method }) => method);
    expect(methods.filter((method) => method === "seat.acquire")).toHaveLength(1);
    const acquire = fake.received.find(({ method }) => method === "seat.acquire")!;
    expect(acquire.params).toMatchObject({
      sessionId: act.sessionId,
      runId: v12WireParams["session.open"].runId,
      consent: { scope: "app", appKey: desktopAppKey(v12WireIdentities.windowsDesktop) },
    });
    const acts = fake.received.filter(({ method }) => method === "session.act");
    expect(acts.map(({ params }) => params.seatLeaseId)).toEqual([seat.leaseId, seat.leaseId]);
  });

  it("refuses an act whose seat another holder has, before any input", async () => {
    const { driver, fake } = await fakeDriver();
    fake.answer = (method) =>
      method === "seat.acquire"
        ? new Error("busy")
        : (v12WireResults as Record<string, unknown>)[method];
    await driver.request("permissions.get", {});
    await expect(driver.request("session.act", act)).rejects.toMatchObject({ code: "busy" });
    expect(fake.received.some(({ method }) => method === "session.act")).toBe(false);
  });

  it("binds only an existing window for bindExisting, saying noLaunch on the v12 bind", async () => {
    const { driver, fake } = await fakeDriver();
    const bind = v12WireParams["session.bind"];
    await driver.request("session.bindExisting", bind);
    await driver.request("session.bind", bind);
    const binds = fake.received.filter(({ method }) => method === "session.bind");
    expect(binds).toHaveLength(2);
    expect(binds[0]!.params).toMatchObject({ ...bind, noLaunch: true });
    // A plain bind is the very frame it always was.
    expect(binds[1]!.params).toEqual(bind);
    expect(fake.received.some(({ method }) => method === "session.bindExisting")).toBe(false);
  });

  it("moves one task's seat from app A to app B, and refuses a second task app B", async () => {
    const { driver, fake } = await fakeDriver();
    const otherSession = "cus_00000000-0000-4000-8000-0000000000aa";
    const otherRun = "run_00000000-0000-4000-8000-0000000000ab";
    let holder: { sessionId: string; runId: string | null } | null = null;
    let leases = 0;
    fake.answer = (method, params) => {
      if (method !== "seat.acquire") return (v12WireResults as Record<string, unknown>)[method];
      const asking = params as {
        sessionId: string;
        runId: string | null;
        consent: { appKey: string };
      };
      // The driver's rule: the same holder's acquire replaces its seat; another holder is busy.
      if (holder && holder.sessionId !== asking.sessionId) return new Error("busy");
      holder = { sessionId: asking.sessionId, runId: asking.runId };
      leases += 1;
      const grantedAt = new Date().toISOString();
      return {
        seat: {
          leaseId: `00000000-0000-4000-8000-00000000010${leases}`,
          graphicalSessionId: "windows:1",
          state: "held",
          holder,
          consent: {
            scope: "app",
            appKey: asking.consent.appKey,
            grantedAt,
            expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          },
          since: grantedAt,
        },
      };
    };
    const appA = act;
    const appB = {
      ...act,
      app: { access: "read-write", identity: v12WireIdentities.windowsPackaged },
    };
    await driver.request("session.open", v12WireParams["session.open"]);
    await driver.request("session.act", appA);
    await driver.request("session.act", appB);
    const acquires = fake.received.filter(({ method }) => method === "seat.acquire");
    expect(acquires.map(({ params }) => (params.consent as { appKey: string }).appKey)).toEqual([
      desktopAppKey(v12WireIdentities.windowsDesktop),
      desktopAppKey(v12WireIdentities.windowsPackaged),
    ]);
    // Never released in between: no other task could take the seat in the gap.
    expect(fake.received.some(({ method }) => method === "seat.release")).toBe(false);
    const acts = fake.received.filter(({ method }) => method === "session.act");
    expect(acts.map(({ params }) => params.seatLeaseId)).toEqual([
      "00000000-0000-4000-8000-000000000101",
      "00000000-0000-4000-8000-000000000102",
    ]);
    expect(driver.description()?.seat).toMatchObject({
      holder: { sessionId: act.sessionId },
      consent: { appKey: desktopAppKey(v12WireIdentities.windowsPackaged) },
    });

    await driver.request("session.open", {
      ...v12WireParams["session.open"],
      sessionId: otherSession,
      runId: otherRun,
    });
    await expect(
      driver.request("session.act", { ...appB, sessionId: otherSession }),
    ).rejects.toMatchObject({ code: "busy" });
    expect(fake.received.filter(({ method }) => method === "session.act")).toHaveLength(2);
  });

  it("retires a session the driver expired idle without stopping its Run, freeing its seat", async () => {
    const { driver, fake, sockets } = await fakeDriver();
    const events: unknown[] = [];
    driver.onEvent((event) => events.push(event));
    await driver.request("session.open", v12WireParams["session.open"]);
    // A held seat whose consent has not run out: the fixture's own instants are in the past.
    const sample = v12WireResults["seat.acquire"].seat;
    fake.answer = (method) =>
      method === "seat.acquire"
        ? {
            seat: {
              ...sample,
              consent: {
                ...sample.consent,
                grantedAt: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
              },
              since: new Date().toISOString(),
            },
          }
        : (v12WireResults as Record<string, unknown>)[method];
    await driver.request("session.act", act);
    expect(driver.description()?.seat?.state).toBe("held");
    for (const socket of sockets)
      socket.write(
        encodeDriverFrame({
          event: "session.stopped",
          params: { sessionId: act.sessionId, reason: "idle" },
        }),
      );
    await vi.waitFor(() =>
      expect(events).toContainEqual({
        event: "session.stopped",
        params: { sessionId: act.sessionId, reason: "app-quit" },
      }),
    );
    expect(driver.description()?.seat).toMatchObject({ state: "free", holder: null });
  });

  it("carries admitted and onWireSettled to the bridge method's own frame, never a seat's", async () => {
    const { driver, fake } = await fakeDriver();
    const sample = v12WireResults["seat.acquire"].seat;
    fake.answer = (method) =>
      method === "seat.acquire"
        ? {
            seat: {
              ...sample,
              consent: {
                ...sample.consent,
                grantedAt: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
              },
              since: new Date().toISOString(),
            },
          }
        : (v12WireResults as Record<string, unknown>)[method];
    await driver.request("session.open", v12WireParams["session.open"]);
    const order: string[] = [];
    await driver
      .request("session.act", act, {
        admitted: () => {
          order.push("admitted");
          return true;
        },
        onWireSettled: () => order.push("settled"),
      })
      .then(() => order.push("resolved"));
    // One check before the seat, one in the act frame's write turn; settled once, before resolve.
    expect(order).toEqual(["admitted", "admitted", "settled", "resolved"]);

    // Stopped between the seat and the act's write: the act frame is never written.
    let checks = 0;
    const before = fake.received.filter(({ method }) => method === "session.act").length;
    await expect(
      driver.request("session.act", act, { admitted: () => ++checks < 2 }),
    ).rejects.toMatchObject({ code: "stopped-by-user" });
    expect(fake.received.filter(({ method }) => method === "session.act")).toHaveLength(before);

    // Stopped before anything: not even a seat is taken.
    const acquires = fake.received.filter(({ method }) => method === "seat.acquire").length;
    await expect(
      driver.request("session.act", act, { admitted: () => false }),
    ).rejects.toMatchObject({ code: "stopped-by-user" });
    expect(fake.received.filter(({ method }) => method === "seat.acquire")).toHaveLength(acquires);
  });

  it("announces the driver only when a read says something new, never on a readiness re-read", async () => {
    const { driver, fake } = await fakeDriver();
    const { capabilities, remedies } = v12WireResults.hello;
    let answer: unknown = { capabilities, remedies, session: "interactive" };
    fake.answer = (method) =>
      method === "permissions.get" ? answer : (v12WireResults as Record<string, unknown>)[method];
    await driver.handshake();
    let changes = 0;
    driver.onChanged(() => (changes += 1));
    // Each Runner readiness probe is one of these: none of them is news.
    for (let read = 0; read < 5; read += 1) await driver.request("permissions.get", {});
    // The same answer in another key order is the same answer.
    answer = {
      session: "interactive",
      remedies: remedies.map(({ requestable, detail, blocks, code }) => ({
        requestable,
        detail,
        blocks,
        code,
      })),
      capabilities: Object.fromEntries(Object.entries(capabilities).reverse()),
    };
    await driver.request("permissions.get", {});
    expect(changes).toBe(0);

    answer = { capabilities, remedies: [], session: "interactive" };
    await driver.request("permissions.get", {});
    await driver.request("permissions.get", {});
    await vi.waitFor(() => expect(changes).toBe(1));
    expect(driver.description()?.remedies).toEqual([]);
  });

  it("announces what a permissions read changed only after that read's answer, once", async () => {
    // A first connection: its hello describes the driver, and the read then describes it again.
    const { driver, sockets } = await fakeDriver();
    const order: string[] = [];
    driver.onChanged(() => order.push("changed"));
    await driver.request("permissions.get", {}).then(() => order.push("answered"));
    await vi.waitFor(() => expect(order).toEqual(["answered", "changed"]));
    // A change no read is carrying is announced as the driver reports it.
    order.length = 0;
    for (const socket of sockets)
      socket.write(encodeDriverFrame({ event: "permissions.changed", params: { remedies: [] } }));
    await vi.waitFor(() => expect(order).toEqual(["changed"]));
  });

  it("asks a driver for the prompt that unblocks the pane the setup named", async () => {
    const { driver, fake } = await fakeDriver();
    const screencast = {
      code: "linux-portal-screencast",
      blocks: ["capture"],
      detail: "Allow screen sharing in the desktop's prompt to let Opensteer see apps.",
      requestable: true,
    };
    const remoteDesktop = { ...v12WireResults["permissions.get"].remedies[0] };
    fake.answer = (method) =>
      method === "permissions.get"
        ? { ...v12WireResults["permissions.get"], remedies: [remoteDesktop, screencast] }
        : (v12WireResults as Record<string, unknown>)[method];
    await driver.request("permissions.request", { pane: "screen-recording" });
    await driver.request("permissions.request", { pane: "accessibility" });
    expect(
      fake.received
        .filter(({ method }) => method === "permissions.request")
        .map(({ params }) => params),
    ).toEqual([{ remedy: "linux-portal-screencast" }, { remedy: "linux-portal-remote-desktop" }]);

    // If the specifically requested pane's remedy disappeared, do not prompt for an unrelated one.
    fake.answer = (method) =>
      method === "permissions.get"
        ? { ...v12WireResults["permissions.get"], remedies: [remoteDesktop] }
        : (v12WireResults as Record<string, unknown>)[method];
    const settled = vi.fn();
    await driver.request(
      "permissions.request",
      { pane: "screen-recording" },
      { onWireSettled: settled },
    );
    expect(settled).toHaveBeenCalledOnce();
    expect(
      fake.received
        .filter(({ method }) => method === "permissions.request")
        .map(({ params }) => params),
    ).toEqual([{ remedy: "linux-portal-screencast" }, { remedy: "linux-portal-remote-desktop" }]);
  });

  describe("a seat taken for an act the driver refused", () => {
    const otherSession = "cus_00000000-0000-4000-8000-0000000000ba";
    const otherRun = "run_00000000-0000-4000-8000-0000000000bb";
    const staleMessage = "The window changed since it was observed. Observe it again.";

    /** A driver with one seat: another holder's acquire is busy, and a release frees it. */
    async function seatedDriver() {
      const test = await fakeDriver();
      let seat: Record<string, unknown> = { ...v12WireResults.hello.seat };
      let leases = 0;
      let refuse: "result" | "frame" | "unknown" | null = null;
      test.fake.answer = (method, params) => {
        if (method === "seat.acquire") {
          const asking = params as {
            sessionId: string;
            runId: string | null;
            consent: { appKey: string };
          };
          const holder = seat.holder as { sessionId: string } | null;
          if (seat.state === "held" && holder && holder.sessionId !== asking.sessionId)
            return new Error("busy");
          leases += 1;
          const grantedAt = new Date().toISOString();
          seat = {
            leaseId: `00000000-0000-4000-8000-00000000020${leases}`,
            graphicalSessionId: "windows:1",
            state: "held",
            holder: { sessionId: asking.sessionId, runId: asking.runId },
            consent: {
              scope: "app",
              appKey: asking.consent.appKey,
              grantedAt,
              expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
            },
            since: grantedAt,
          };
          return { seat };
        }
        if (method === "seat.release") {
          if ((params as { leaseId: string }).leaseId === seat.leaseId)
            seat = {
              leaseId: null,
              graphicalSessionId: "windows:1",
              state: "free",
              holder: null,
              consent: null,
              since: new Date().toISOString(),
              reason: "released",
            };
          return { seat };
        }
        if (method === "session.act") {
          const refusal = refuse;
          refuse = null;
          // How a driver refuses a changed window: an answer naming it, nothing performed.
          if (refusal === "result")
            return { error: { code: "stale-observation", message: staleMessage }, performed: [] };
          if (refusal === "frame") return new Error("stale-observation");
          if (refusal === "unknown") return new Error("outcome-unknown");
        }
        return (v12WireResults as Record<string, unknown>)[method];
      };
      await test.driver.request("session.open", v12WireParams["session.open"]);
      await test.driver.request("session.open", {
        ...v12WireParams["session.open"],
        sessionId: otherSession,
        runId: otherRun,
      });
      return {
        ...test,
        refuseNext: (how: "result" | "frame" | "unknown") => (refuse = how),
        releases: () => test.fake.received.filter(({ method }) => method === "seat.release"),
      };
    }

    it.each([
      ["an answer naming a stale observation", "result"],
      ["a stale-observation refusal frame", "frame"],
    ] as const)("is let go for %s, so a second task takes the seat at once", async (_name, how) => {
      const test = await seatedDriver();
      test.refuseNext(how);
      const refused = test.driver.request("session.act", act);
      if (how === "result")
        await expect(refused).resolves.toMatchObject({
          error: { code: "stale-observation" },
          performed: [],
        });
      else await expect(refused).rejects.toMatchObject({ code: "stale-observation" });
      expect(test.releases().map(({ params }) => params)).toEqual([
        { leaseId: "00000000-0000-4000-8000-000000000201" },
      ]);
      expect(test.driver.description()?.seat).toMatchObject({ state: "free", holder: null });

      // The second task is not told `busy`: its take reaches the free seat.
      await expect(
        test.driver.request("session.act", { ...act, sessionId: otherSession }),
      ).resolves.toMatchObject({ error: null });
      expect(test.driver.description()?.seat).toMatchObject({
        state: "held",
        holder: { sessionId: otherSession, runId: otherRun },
      });
    });

    it("is kept when the act may have happened, and a lease an earlier act took is never let go", async () => {
      const test = await seatedDriver();
      test.refuseNext("unknown");
      await expect(test.driver.request("session.act", act)).rejects.toMatchObject({
        code: "outcome-unknown",
      });
      expect(test.releases()).toEqual([]);
      expect(test.driver.description()?.seat).toMatchObject({
        state: "held",
        holder: { sessionId: act.sessionId },
      });

      // This act reuses the lease the last one took: refusing it leaves that lease held.
      test.refuseNext("result");
      await test.driver.request("session.act", act);
      expect(test.releases()).toEqual([]);
      expect(test.fake.received.filter(({ method }) => method === "seat.acquire")).toHaveLength(1);
      await expect(
        test.driver.request("session.act", { ...act, sessionId: otherSession }),
      ).rejects.toMatchObject({ code: "busy" });
    });
  });

  it("refuses what only a Mac offers, and a driver of another protocol", async () => {
    const { driver } = await fakeDriver();
    await expect(driver.request("point.pick", {})).rejects.toMatchObject({ code: "unsupported" });
    await expect(driver.request("data.status", {})).rejects.toMatchObject({
      code: "unsupported",
    });
    const old = await fakeDriver({ ...v12WireResults.hello, protocolVersion: 11 });
    await expect(old.driver.request("permissions.get", {})).rejects.toMatchObject({
      code: "incompatible-version",
    });
  });
});

const videoHello = { ...v12WireResults.hello, media: { wireVersion: 1, codecs: ["h264", "jpeg"] } };
/** SPS (high profile, level 3.1), PPS, then an IDR slice. */
const keyFrame = Uint8Array.from([
  0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0xac, 0, 0, 1, 0x68, 0xeb, 0, 0, 1, 0x65, 0x88,
]);

/** A driver's media pipe: it answers each attachment on `handle` and sends one key frame. */
async function fakeMediaPipe(endpoint: string, handle = 3): Promise<{ received: MediaRecord[] }> {
  const received: MediaRecord[] = [];
  const sockets = new Set<Socket>();
  const send = (socket: Socket, record: Uint8Array) =>
    socket.write(lengthPrefixedMediaRecord(record));
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    const reader = new LengthPrefixedFrameReader(computerUseDriverMaxMediaRecordBytes);
    socket.on("data", (chunk: Buffer) => {
      for (const bytes of reader.push(chunk)) {
        const record = decodeMediaRecord(bytes);
        received.push(record);
        if (record.type !== MediaRecordType.OPEN) continue;
        send(
          socket,
          encodeControlRecord({
            type: MediaRecordType.OPEN,
            stream: handle,
            body: { requestId: record.body.requestId! },
          }),
        );
        send(
          socket,
          encodeFrameRecord(
            {
              flags: MediaFrameFlags.KEY,
              codec: MediaCodec.H264_ANNEX_B,
              stream: handle,
              epoch: 1,
              sequence: 0,
              keySequence: 0,
              ptsMicros: 0,
              width: 1280,
              height: 720,
            },
            keyFrame,
          ),
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(endpoint, resolve));
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { received };
}

describe("window video from a Windows or Linux driver", () => {
  const start = v12WireParams["display.start"];

  it("is offered only when the driver's media pipe carries H.264 this app can relay", async () => {
    const waylandPortalHello = {
      ...videoHello,
      capabilities: {
        ...videoHello.capabilities,
        backend: "linux-wayland" as const,
        capture: {
          scopes: ["display" as const],
          occludedWindows: false,
          video: false,
          consent: "per-session" as const,
        },
        ownerViews: true,
      },
    };
    for (const [hello, video] of [
      [v12WireResults.hello, false],
      [{ ...v12WireResults.hello, media: { wireVersion: 1, codecs: ["jpeg"] } }, false],
      [waylandPortalHello, false],
      [videoHello, true],
    ] as const) {
      const { driver, fake } = await fakeDriver(hello);
      await driver.request("permissions.get", {});
      expect(driver.description()?.capabilities.capture.video).toBe(video);
      expect(driver.streamsWindowVideo).toBe(video);
      expect(driver.videoProfile()).toBe(video ? 1 : undefined);
      if (video) continue;
      await expect(driver.request("display.start", start)).rejects.toMatchObject({
        code: "unsupported",
      });
      expect(fake.received.some(({ method }) => method === "display.start")).toBe(false);
    }
  });

  it("allows owner-selected portal streams on Wayland while keeping task-window streams refused", async () => {
    const waylandPortalHello = {
      ...videoHello,
      capabilities: {
        ...videoHello.capabilities,
        backend: "linux-wayland" as const,
        capture: {
          scopes: ["display" as const],
          occludedWindows: false,
          video: false,
          consent: "per-session" as const,
        },
        ownerViews: true,
      },
    };
    const ownerViewSource = {
      kind: "owner-view" as const,
      viewId: "cvw_00000000-0000-4000-8000-000000000009",
      generation: 1,
    };
    const ownerViewStart = { ...start, sources: [ownerViewSource] };
    const { driver, fake, strategy } = await fakeDriver(waylandPortalHello);
    const media = await fakeMediaPipe(strategy.mediaEndpoint);
    await driver.request("permissions.get", {});
    expect(driver.streamsWindowVideo).toBe(false);
    expect(driver.streamsOwnerViews).toBe(true);
    // Task-session and mixed sources stay refused when task-window capture is off.
    await expect(driver.request("display.start", start)).rejects.toMatchObject({
      code: "unsupported",
    });
    await expect(
      driver.request("display.start", { ...start, sources: [ownerViewSource, ...start.sources] }),
    ).rejects.toMatchObject({ code: "unsupported" });
    expect(fake.received.some(({ method }) => method === "display.start")).toBe(false);

    // Owner-selected portal view starts and attaches over the media pipe.
    const { attachmentToken } = (await driver.request("display.start", ownerViewStart)) as {
      attachmentToken: string;
    };
    expect(fake.received.at(-1)).toEqual({ method: "display.start", params: ownerViewStart });
    const frames: Buffer[] = [];
    const attachment = await driver.attachDisplay(
      attachmentToken,
      (frame) => frames.push(frame),
      () => undefined,
    );
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    attachment.close();
    expect(media.received[0]).toEqual({
      type: MediaRecordType.OPEN,
      stream: 0,
      body: { requestId: attachmentToken },
    });
  });

  it("starts a stream, then attaches it once by the token the driver answered", async () => {
    const { driver, fake, strategy } = await fakeDriver(videoHello);
    const media = await fakeMediaPipe(strategy.mediaEndpoint);
    const { attachmentToken } = (await driver.request("display.start", start)) as {
      attachmentToken: string;
    };
    expect(fake.received.at(-1)).toEqual({ method: "display.start", params: start });
    const frames: Buffer[] = [];
    const admitted = vi.fn();
    const attachment = await driver.attachDisplay(
      attachmentToken,
      (frame) => frames.push(frame),
      () => undefined,
      { admitted },
    );
    expect(admitted).toHaveBeenCalledOnce();
    expect(media.received[0]).toEqual({
      type: MediaRecordType.OPEN,
      stream: 0,
      body: { requestId: attachmentToken },
    });
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(decodeMacVideoAttachmentRecord(frames[0]!)).toMatchObject({
      kind: "frame",
      header: { streamId: start.streamId, generation: 1, key: true, codec: "avc1.64001f" },
    });
    attachment.ack(0);
    await vi.waitFor(() =>
      expect(media.received).toContainEqual({
        type: MediaRecordType.ACK,
        stream: 3,
        epoch: 1,
        sequence: 0,
      }),
    );
    attachment.close();
    await expect(
      driver.attachDisplay(
        attachmentToken,
        () => undefined,
        () => undefined,
      ),
    ).rejects.toMatchObject({ code: "no-session" });
  });

  it("forgets a stream's token when the stream stops", async () => {
    const { driver } = await fakeDriver(videoHello);
    const { attachmentToken } = (await driver.request("display.start", start)) as {
      attachmentToken: string;
    };
    await driver.request("display.stop", v12WireParams["display.stop"]);
    await expect(
      driver.attachDisplay(
        attachmentToken,
        () => undefined,
        () => undefined,
      ),
    ).rejects.toMatchObject({ code: "no-session" });
  });
});

class FakeDriverProcess extends EventEmitter {
  readonly pid = 4_242;
  readonly stderr = null;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;

  kill(): boolean {
    this.killed = true;
    this.exitCode = 0;
    queueMicrotask(() => this.emit("exit", 0, null));
    return true;
  }
}

describe("a driver this desktop launches", () => {
  it("is launched when none is listening, reached once it listens, and asked to exit on quit", async () => {
    const children: FakeDriverProcess[] = [];
    const { driver, fake } = await fakeDriver(v12WireResults.hello, {
      listenLater: true,
      driver: (strategy, listen) => ({
        sidecar: new PortableComputerUseSidecar({
          strategy,
          resolve: () => ({ kind: "found", executable: "/opt/opensteer-computer-use" }),
          prepareEndpoint: async () => undefined,
          spawn: () => {
            const child = new FakeDriverProcess();
            children.push(child);
            queueMicrotask(() => child.emit("spawn"));
            // A real driver listens a moment after it starts.
            setTimeout(() => void listen(), 30);
            return child as unknown as ChildProcess;
          },
        }),
      }),
    });
    await driver.request("permissions.get", {});
    expect(children).toHaveLength(1);
    expect(driver.status()).toEqual({ state: "connected" });
    await driver.close();
    expect(fake.received.map(({ method }) => method)).toContain("helper.exit");
    expect(children[0]!.killed).toBe(true);
  });

  it("says why computer use is off when this build has no driver to launch", async () => {
    const { driver } = await fakeDriver(v12WireResults.hello, {
      listenLater: true,
      driver: (strategy) => ({
        sidecar: new PortableComputerUseSidecar({
          strategy,
          resolve: () => ({ kind: "unavailable", reason: portableComputerUseHelperNotBuilt }),
          prepareEndpoint: async () => undefined,
        }),
      }),
    });
    expect(driver.status()).toEqual({ state: "idle" });
    await expect(driver.request("permissions.get", {})).rejects.toMatchObject({
      code: "unsupported",
      message: portableComputerUseHelperNotBuilt,
    });
    expect(driver.status()).toEqual({
      state: "unavailable",
      reason: portableComputerUseHelperNotBuilt,
    });
  });

  it("reaches the driver again after the connection drops", async () => {
    const { driver, fake, sockets } = await fakeDriver(videoHello, {
      driver: () => ({ reconnectDelaysMs: [10] }),
    });
    await driver.request("permissions.get", {});
    for (const socket of sockets) socket.destroy();
    await vi.waitFor(() =>
      expect(fake.received.filter(({ method }) => method === "hello")).toHaveLength(2),
    );
    await vi.waitFor(() => expect(driver.description()?.capabilities.capture.video).toBe(true));
    expect(driver.streamsWindowVideo).toBe(true);
  });
});
