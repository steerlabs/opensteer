// @vitest-environment happy-dom

import type { MacPermission, Request, RequestSettlement } from "@opensteer/core";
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
const mountedRoots: Root[] = [];
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  vi.useRealTimers();
  for (const root of mountedRoots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  shell.dispatch.mockClear();
  Object.assign(shell, { desktopBridge: null, hereId: null, machines: [] });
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
    vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
    const answered = Promise.withResolvers<{ type: string; request: { id: string } }>();
    shell.dispatch.mockReturnValueOnce(answered.promise);
    shell.machines = [macWith([])];
    const container = await mount(ask, needs);
    vi.advanceTimersByTime(1_000);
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
