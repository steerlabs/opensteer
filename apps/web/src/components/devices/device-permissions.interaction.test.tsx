// @vitest-environment happy-dom
import type { MachineSummary } from "@opensteer/protocol";
import type { DesktopDevicePermissions } from "@opensteer/protocol/desktop";
import { act, StrictMode, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ShellContext } from "../app-shell.js";
import * as here from "../computers/here.js";
import { PopUpProvider } from "../pop-up.js";
import { desktopWithPermissions } from "./device-permissions.test-support.js";
import {
  TurnOnButton,
  useDesktopPermissions,
  useHereDeviceId,
  useIsHere,
  usePermissionsOf,
} from "./device-permissions.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const laptopId = "rnr_33333333-3333-4333-8333-333333333333";
const runnerId = "rnr_44444444-4444-4444-8444-444444444444";
const mac = {
  device: { platform: "macos" },
  facts: { permissions: { accessibility: "denied", calendars: "denied" } },
  kind: "lent",
  id: laptopId,
  name: "MacBook Air",
  selfRunnerId: laptopId,
} as unknown as MachineSummary;

let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

async function render(
  view: ReactNode,
  shell: {
    readonly desktopBridge: object | null;
    readonly machine?: MachineSummary;
    readonly onThisComputer?: boolean;
  },
) {
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  const value = {
    desktopBridge: shell.desktopBridge,
    desktopDeployment: { onThisComputer: shell.onThisComputer === true },
    snapshot: { machines: [shell.machine ?? mac] },
  } as unknown as ShellContext;
  await act(async () =>
    root!.render(
      <StrictMode>
        <PopUpProvider>
          <ShellContext value={value}>{view}</ShellContext>
        </PopUpProvider>
      </StrictMode>,
    ),
  );
}

const text = () => document.querySelector("output")?.textContent;

function Accessibility() {
  return <output>{useDesktopPermissions()?.permissions.accessibility ?? "not read"}</output>;
}

it("keeps a change it hears while the first read is still on its way", async () => {
  const read = Promise.withResolvers<DesktopDevicePermissions>();
  const desktop = desktopWithPermissions({ accessibility: "denied" });
  desktop.devicePermissions.mockReturnValue(read.promise);
  await render(<Accessibility />, { desktopBridge: desktop.bridge });
  expect(text()).toBe("not read");
  await desktop.say({ accessibility: "granted" });
  expect(text()).toBe("granted");
  await act(async () => read.resolve({ permissions: { accessibility: "denied" } }));
  expect(text()).toBe("granted");
});

it("stops listening with the last row that shows it, and reads again for the next", async () => {
  const desktop = desktopWithPermissions({ accessibility: "denied" });
  await render(
    <>
      <Accessibility />
      <Accessibility />
    </>,
    { desktopBridge: desktop.bridge },
  );
  expect(desktop.listening()).toBe(1);
  await render(null, { desktopBridge: desktop.bridge });
  expect(desktop.listening()).toBe(0);
  await desktop.say({ accessibility: "granted" });
  await render(<Accessibility />, { desktopBridge: desktop.bridge });
  expect(text()).toBe("granted");
});

function Here() {
  return <output>{useIsHere()(laptopId) ? "here" : "elsewhere"}</output>;
}

it.each([
  { at: "a computer lent by this app", hereId: laptopId, expected: "here" },
  {
    at: "a computer this app's Runner serves",
    hereId: runnerId,
    machine: { ...mac, selfRunnerId: runnerId },
    expected: "here",
  },
  {
    at: "the computer Opensteer runs on, from its own app",
    machine: { ...mac, kind: "home" },
    onThisComputer: true,
    expected: "here",
  },
  {
    at: "the computer Opensteer runs on, from another's app",
    machine: { ...mac, kind: "home" },
    expected: "elsewhere",
  },
  { at: "another computer", hereId: runnerId, expected: "elsewhere" },
  { at: "a browser on that very Mac", browser: true, hereId: laptopId, expected: "elsewhere" },
])("is $expected at $at", async ({ browser, expected, hereId = null, machine, onThisComputer }) => {
  vi.spyOn(here, "useHereId").mockReturnValue(hereId);
  await render(<Here />, {
    desktopBridge: browser ? null : desktopWithPermissions({}).bridge,
    ...(machine ? { machine: machine as unknown as MachineSummary } : {}),
    ...(onThisComputer ? { onThisComputer } : {}),
  });
  expect(text()).toBe(expected);
});

function HereDevice() {
  return <output>{useHereDeviceId()}</output>;
}

it("names this Mac as the Home lists it, where its Runner goes by another id", async () => {
  vi.spyOn(here, "useHereId").mockReturnValue(laptopId);
  await render(<HereDevice />, {
    desktopBridge: desktopWithPermissions({}).bridge,
    machine: { ...mac, id: "dev_laptop", selfRunnerId: laptopId } as unknown as MachineSummary,
  });
  expect(text()).toBe("dev_laptop");
});

function Permissions() {
  const permissions = usePermissionsOf()(laptopId);
  return <output>{`${permissions?.accessibility} ${permissions?.calendars}`}</output>;
}

it("takes this Mac's word for itself over what its Home last heard, and the Home's elsewhere", async () => {
  const desktop = desktopWithPermissions({ accessibility: "granted" });
  vi.spyOn(here, "useHereId").mockReturnValue(laptopId);
  await render(<Permissions />, { desktopBridge: desktop.bridge });
  expect(text()).toBe("granted denied");
  vi.spyOn(here, "useHereId").mockReturnValue(runnerId);
  await render(<Permissions />, { desktopBridge: desktop.bridge });
  expect(text()).toBe("denied denied");
});

it("opens nothing until Turn on is pressed, then asks for just what it names", async () => {
  const desktop = desktopWithPermissions({});
  const view = <TurnOnButton name="Calendar" permissions={["calendars"]} />;
  await render(view, { desktopBridge: desktop.bridge });
  expect(desktop.turnOnPermissions).not.toHaveBeenCalled();
  const button = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Turn on Calendar"]',
  )!;
  await act(async () => button.click());
  expect(desktop.turnOnPermissions.mock.calls).toEqual([[{ permissions: ["calendars"] }]]);
});

it("says so when it couldn't open, even once the button has gone", async () => {
  const desktop = desktopWithPermissions({});
  const opening = Promise.withResolvers<undefined>();
  desktop.turnOnPermissions.mockReturnValue(opening.promise);
  await render(<TurnOnButton name="Calendar" permissions={["calendars"]} />, {
    desktopBridge: desktop.bridge,
  });
  await act(async () => document.querySelector("button")!.click());
  await render(null, { desktopBridge: desktop.bridge });
  await act(async () => opening.reject(new Error("The helper is gone.")));
  await vi.waitFor(() =>
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "Couldn't confirm System Settings opened.",
    ),
  );
});
