// @vitest-environment happy-dom

import {
  desktopAppKey,
  type MacPermission,
  type Request,
  type RequestSettlement,
} from "@opensteer/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { desktopWithPermissions } from "./devices/device-permissions.test-support.js";

const shell = vi.hoisted(() => ({
  dispatch: vi.fn(async (command: { type: string }) => ({
    type: command.type,
    request: { id: "00000000-0000-4000-8000-000000000009" },
  })),
  desktopBridge: null as object | null,
  hereId: null as string | null,
  machines: [] as unknown[],
}));

vi.mock("./app-shell.js", async () => {
  const { localSession } = await import("./use-action.js");
  const hostClient = { ...localSession, dispatch: shell.dispatch };
  return {
    useShell: () => ({
      desktopBridge: shell.desktopBridge,
      desktopDeployment: null,
      hostClient,
      placements: [],
      snapshot: { machines: shell.machines, removedDevices: [] },
    }),
  };
});
vi.mock("./computers/here.js", () => ({ useHereId: () => shell.hereId }));

const { UnifiedRequestAction } = await import("./unified-request-card.js");

const deviceId = "rnr_11111111-1111-4111-8111-111111111111";
const setupRequestId = "00000000-0000-4000-8000-000000000007";
const notepad = {
  platform: "windows" as const,
  kind: "desktop" as const,
  appUserModelId: null,
  packageFamily: null,
  executableIdentity: "c:\\windows\\system32\\notepad.exe",
  publisherIdentity: "CN=Microsoft Windows",
  displayName: "Notepad",
};
const notes = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null };
const mountedRoots: Root[] = [];
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  for (const root of mountedRoots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  shell.dispatch.mockClear();
  Object.assign(shell, { desktopBridge: null, hereId: null, machines: [] });
});

describe("UnifiedRequestAction app approval", () => {
  it("allows a Windows app in one tap by the identity its own ask carries", async () => {
    const container = await mount(
      request({ app: null, desktopApp: notepad }),
      settlement({ appName: "Notepad", bundleId: null, appKey: desktopAppKey(notepad) }),
    );
    await click(button(container, "Always allow"));
    await vi.waitFor(() => expect(shell.dispatch).toHaveBeenCalledTimes(2));
    expect(shell.dispatch.mock.calls[0]?.[0]).toMatchObject({
      type: "integration.computer.setup.request",
      input: {
        kind: "app",
        runnerId: deviceId,
        definitionId: "macos-app",
        app: null,
        desktopApp: notepad,
        access: "read-write",
      },
    });
    expect(shell.dispatch.mock.calls[1]?.[0]).toMatchObject({
      type: "integration.computer.setup.respond",
      decision: "allow",
    });
  });

  it("still allows a Mac app by its bundle id, exactly as before", async () => {
    const container = await mount(
      request({ app: notes }),
      settlement({ appName: "Notes", bundleId: notes.bundleId }),
    );
    await click(button(container, "Always allow"));
    await vi.waitFor(() => expect(shell.dispatch).toHaveBeenCalledTimes(2));
    const first = shell.dispatch.mock.calls[0]?.[0] as
      { readonly input?: Record<string, unknown> } | undefined;
    const input = first?.input;
    expect(input).toEqual({
      kind: "app",
      runnerId: deviceId,
      definitionId: "macos-app",
      app: { bundleId: notes.bundleId, displayName: "Notes", teamId: null },
      access: "read-write",
    });
    expect(input).not.toHaveProperty("desktopApp");
  });

  it("sends nobody to a guess when the ask does not carry the app it names", async () => {
    const container = await mount(
      request({ app: notes }),
      settlement({ appName: "Notepad", bundleId: null, appKey: desktopAppKey(notepad) }),
    );
    await click(button(container, "Always allow"));
    await vi.waitFor(() =>
      expect(container.textContent).toContain("Allow Notepad from Computer on the Computers page."),
    );
    expect(shell.dispatch).not.toHaveBeenCalled();
  });
});

describe("UnifiedRequestAction for what macOS keeps off", () => {
  const permissions = ["screen-recording", "accessibility"] as const;
  const names = (container: HTMLElement) =>
    [...container.querySelectorAll("button")].map(({ textContent }) => textContent);
  const macWith = (on: readonly MacPermission[]) => ({
    access: null,
    facts: {
      permissions: Object.fromEntries(
        permissions.map((key) => [key, on.includes(key) ? "granted" : "denied"]),
      ),
    },
    id: deviceId,
    kind: "lent",
    name: "MacBook Air",
    status: "online",
  });
  const ask = {
    id: "00000000-0000-4000-8000-000000000002",
    kind: "device-needs",
    payload: { kind: "device-needs" },
    reviewedRevision: "0",
  } as unknown as Request;
  const needs = {
    mode: "device-report",
    subjectKind: "device-needs",
    deviceId,
    deviceName: "MacBook Air",
    needs: permissions.map((permission) => ({
      kind: "os-permission",
      deviceId,
      deviceName: "MacBook Air",
      permission,
      settledOn: "device",
      state: "denied",
    })),
  } as unknown as RequestSettlement;

  it("turns on what is still off from a card on that Mac, opening nothing before", async () => {
    const desktop = desktopWithPermissions({});
    Object.assign(shell, {
      desktopBridge: desktop.bridge,
      hereId: deviceId,
      machines: [macWith(["screen-recording"])],
    });
    const container = await mount(ask, needs);
    expect(names(container)).toEqual(["Not now", "Turn on"]);
    expect(desktop.turnOnPermissions).not.toHaveBeenCalled();
    await click(button(container, "Turn on"));
    expect(desktop.turnOnPermissions).toHaveBeenCalledWith({ permissions: ["accessibility"] });
    // Opening System Settings answers nothing: the task waits for what the Mac then says.
    expect(shell.dispatch).not.toHaveBeenCalled();
  });

  it("says where to finish it on any other computer, with no button that opens anything", async () => {
    shell.machines = [macWith([])];
    const container = await mount(ask, needs);
    expect(container.textContent).toContain("Finish this on MacBook Air.");
    expect(names(container)).toEqual(["Not now"]);
  });

  it("has nothing left to do once the Mac says they are on, without another press", async () => {
    shell.machines = [macWith(["screen-recording"])];
    const container = await mount(ask, needs);
    shell.machines = [macWith(permissions)];
    await render(ask, needs);
    expect(container.textContent).not.toContain("Finish this on");
    expect(shell.dispatch).not.toHaveBeenCalled();
  });

  it("declines once, however often Not now is pressed", async () => {
    const answered = Promise.withResolvers<{ type: string; request: { id: string } }>();
    shell.dispatch.mockReturnValueOnce(answered.promise);
    shell.machines = [macWith([])];
    const container = await mount(ask, needs);
    const notNow = button(container, "Not now")!;
    await click(notNow);
    await click(notNow);
    expect(shell.dispatch).toHaveBeenCalledOnce();
    expect(shell.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        response: { kind: "external", value: { decision: "declined" } },
        type: "request.respond",
      }),
    );
    expect(notNow.disabled).toBe(true);
    await act(async () => answered.resolve({ type: "request.respond", request: { id: ask.id } }));
  });

  it("says the task goes on when a sleeping Mac wakes", async () => {
    const container = await mount(ask, {
      ...needs,
      needs: [{ kind: "awake", deviceId, deviceName: "MacBook Air", settledOn: "device" }],
    } as unknown as RequestSettlement);
    expect(container.textContent).toContain("The task goes on when it wakes.");
  });
});

function request(app: {
  readonly app: typeof notes | null;
  readonly desktopApp?: typeof notepad;
}): Request {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    kind: "computer.app.access",
    payload: {
      kind: "computer.app.access",
      access: "read-write",
      definitionId: "macos-app",
      deviceId,
      reason: null,
      setupRequestId,
      ...app,
    },
  } as unknown as Request;
}

function settlement(need: {
  readonly appName: string;
  readonly bundleId: string | null;
  readonly appKey?: string;
}): RequestSettlement {
  return {
    mode: "owner-on-device",
    subjectKind: "device-needs",
    deviceId,
    deviceName: "Computer",
    needs: [
      {
        kind: "app-approval",
        deviceId,
        deviceName: "Computer",
        definitionId: "macos-app",
        offerAlwaysAllow: false,
        settledOn: "device",
        ...need,
      },
    ],
  } as unknown as RequestSettlement;
}

async function mount(value: Request, settled: RequestSettlement): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.append(container);
  mountedRoots.push(createRoot(container));
  await render(value, settled);
  return container;
}

async function render(value: Request, settled: RequestSettlement): Promise<void> {
  await act(async () =>
    mountedRoots.at(-1)!.render(
      <MemoryRouter>
        <UnifiedRequestAction request={value} settlement={settled} />
      </MemoryRouter>,
    ),
  );
}

function button(container: HTMLElement, label: string): HTMLButtonElement | null {
  return (
    [...container.querySelectorAll("button")].find(
      (element) => element.textContent?.trim() === label,
    ) ?? null
  );
}

async function click(element: HTMLElement | null): Promise<void> {
  if (!element) throw new Error("element missing");
  await act(async () => {
    element.click();
  });
}
