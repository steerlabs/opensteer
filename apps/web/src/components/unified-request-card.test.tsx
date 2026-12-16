// @vitest-environment happy-dom

import { desktopAppKey, type Request, type RequestSettlement } from "@opensteer/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

const shell = vi.hoisted(() => ({
  dispatch: vi.fn(async (command: { type: string }) => ({
    type: command.type,
    request: { id: "00000000-0000-4000-8000-000000000009" },
  })),
}));

vi.mock("./app-shell.js", async () => {
  const { localSession } = await import("./use-action.js");
  const hostClient = { ...localSession, dispatch: shell.dispatch };
  return {
    useShell: () => ({
      desktopBridge: null,
      hostClient,
      placements: [],
      snapshot: { machines: [], removedDevices: [] },
    }),
  };
});
vi.mock("./computers/here.js", () => ({ useHereId: () => null }));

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
  const root = createRoot(container);
  mountedRoots.push(root);
  await act(async () => {
    root.render(
      <MemoryRouter>
        <UnifiedRequestAction request={value} settlement={settled} />
      </MemoryRouter>,
    );
  });
  return container;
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
