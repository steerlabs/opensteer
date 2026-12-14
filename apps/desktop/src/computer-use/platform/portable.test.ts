import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { desktopAppKey } from "@opensteer/integration-core/computer-app";
import { encodeDriverFrame, computerUseDriverMaxFrameBytes } from "@opensteer/protocol";
import {
  v12WireIdentities,
  v12WireParams,
  v12WireResults,
} from "@opensteer/protocol/test-support/computer-use-driver-wire";
import { LengthPrefixedJsonReader } from "@opensteer/shared/lengthPrefixedJson";
import { macHelperParams, macHelperRefusal } from "../helper-client.js";
import {
  ComputerUsePlatformUnavailable,
  PortableComputerUseDriver,
  linuxComputerUseStrategy,
  selectComputerUsePlatform,
} from "./index.js";
import { linuxComputerUseBackend, linuxComputerUseSocketPath } from "./linux.js";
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
});

interface FakeDriver {
  readonly received: { method: string; params: Record<string, unknown> }[];
  answer: (method: string, params: Record<string, unknown>) => unknown;
}

async function fakeDriver(hello: unknown = v12WireResults.hello): Promise<{
  readonly driver: PortableComputerUseDriver;
  readonly fake: FakeDriver;
}> {
  const root = await mkdtemp(path.join(process.platform === "darwin" ? "/tmp" : tmpdir(), "oscd-"));
  const env = { XDG_RUNTIME_DIR: root, XDG_SESSION_TYPE: "wayland" };
  const strategy = linuxComputerUseStrategy(env);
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
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.dirname(strategy.endpoint), { recursive: true });
  await new Promise<void>((resolve) => server.listen(strategy.endpoint, resolve));
  const driver = new PortableComputerUseDriver({ strategy, clientVersion: "0.1.219" });
  cleanups.push(async () => {
    await driver.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  return { driver, fake };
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
