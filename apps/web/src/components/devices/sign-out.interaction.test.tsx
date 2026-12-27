// @vitest-environment happy-dom
import { HostClientRequestError } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { createId } from "@opensteer/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { ShellContext } from "../app-shell.js";
import { SignOutRequestProvider } from "../places/place-account.js";
import { DevicesSection } from "./devices-page.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let host: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host?.dispose();
  host = undefined;
  vi.restoreAllMocks();
  document.body.replaceChildren();
  window.localStorage.clear();
});

/** This browser window, signed in to the Home and bound to no device, as a person's web app is. */
const thisWindow = {
  absoluteExpiresAt: "2026-12-14T00:00:00.000Z",
  createdAt: "2026-11-25T00:00:00.000Z",
  current: true,
  deviceId: null,
  deviceLabel: "Browser on Mac",
  expiresAt: "2026-12-01T00:00:00.000Z",
  form: "computer" as const,
  id: createId("authSession"),
  lastSeenAt: "2026-11-25T00:00:00.000Z",
};

/** Another browser the person signed in on, which this page signs out by its own row. */
const otherWindow = {
  ...thisWindow,
  current: false,
  deviceLabel: "Browser on Windows",
  id: createId("authSession"),
};

const signOutButton = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (element) => element.getAttribute("aria-label") === `Sign out ${label}`,
  ) as HTMLButtonElement | undefined;
const rowButton = () => signOutButton("This browser window");
const otherButton = () =>
  [...document.querySelectorAll("button")].find((element) => {
    const label = element.getAttribute("aria-label") ?? "";
    return label.startsWith("Sign out ") && label !== "Sign out This browser window";
  }) as HTMLButtonElement | undefined;
/** This window's row, once the Devices page has read where the person is signed in. */
const signedInRow = () => vi.waitFor(() => expect(rowButton()).toBeDefined());

function shellOf(
  hostClient: unknown,
  snapshot: unknown,
): NonNullable<React.ContextType<typeof ShellContext>> {
  return {
    hostClient,
    snapshot,
    desktopBridge: null,
    desktopDeployment: null,
    deploymentAccess: { deployments: [] },
  } as unknown as NonNullable<React.ContextType<typeof ShellContext>>;
}

it("signs this browser window out the one way a browser does: the app's own sign-out", async () => {
  host = new MockHostClient({ latencyMs: 0, sessions: [thisWindow] });
  const dispatch = vi.spyOn(host, "dispatch");
  const requestSignOut = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <MemoryRouter>
        <ShellContext value={shellOf(host, host!.getSnapshot())}>
          <SignOutRequestProvider value={requestSignOut}>
            <DevicesSection />
          </SignOutRequestProvider>
        </ShellContext>
      </MemoryRouter>,
    ),
  );
  await signedInRow();
  await act(async () => rowButton()!.click());
  // The app's one dialog asks (Sign out of this browser?): it ends this window's session, clears
  // its drafts and ends its website sign-in. This page asks nothing and revokes nothing itself.
  expect(requestSignOut).toHaveBeenCalledOnce();
  expect(document.body.textContent).not.toContain("Sign out this device?");
  expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "session.revoke" }));
});

it.each([true, false])(
  "keeps Mac sign-out with an account preview available = %s",
  async (preview) => {
    host = new MockHostClient({ latencyMs: 0, sessions: [thisWindow] });
    const requestSignOut = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const shell = { ...shellOf(host, host.getSnapshot()), desktopBridge: {} as never };
    await act(async () =>
      root!.render(
        <MemoryRouter>
          <ShellContext value={shell}>
            <SignOutRequestProvider value={preview ? requestSignOut : null}>
              <DevicesSection />
            </SignOutRequestProvider>
          </ShellContext>
        </MemoryRouter>,
      ),
    );
    await vi.waitFor(() => expect(signOutButton(thisWindow.deviceLabel)).toBeDefined());
    await act(async () => signOutButton(thisWindow.deviceLabel)!.click());
    if (preview) expect(requestSignOut).toHaveBeenCalledOnce();
    else expect(document.body.textContent).toContain("Sign out this device?");
  },
);

it("offers no sign-out of this window where the app has none", async () => {
  host = new MockHostClient({ latencyMs: 0, sessions: [thisWindow, otherWindow] });
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <MemoryRouter>
        <ShellContext value={shellOf(host, host!.getSnapshot())}>
          <DevicesSection />
        </ShellContext>
      </MemoryRouter>,
    ),
  );
  await vi.waitFor(() => expect(otherButton()).toBeDefined());
  expect(document.body.textContent).toContain("This browser window");
  expect(rowButton()).toBeUndefined();
});

it("keeps another browser's sign-out confirmation through a re-read of the devices, and signs it out when confirmed", async () => {
  host = new MockHostClient({ latencyMs: 0, sessions: [thisWindow, otherWindow] });
  const dispatch = vi.spyOn(host, "dispatch");
  // The page's client, counting its reads of where the person is signed in.
  let reads = 0;
  const counted = new Proxy(host, {
    get(target, property) {
      if (property === "rpc")
        return new Proxy(target.rpc, {
          get(rpc, name) {
            const value = Reflect.get(rpc, name) as unknown;
            if (name !== "sessions.list" || typeof value !== "function") return value;
            return (...args: unknown[]) => {
              reads++;
              return (value as (...input: unknown[]) => unknown)(...args);
            };
          },
        });
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const assign = vi.fn();
  vi.spyOn(window, "location", "get").mockReturnValue({
    ...window.location,
    assign,
  } as Location);
  const draw = (machineRevision: number) =>
    root!.render(
      <MemoryRouter>
        <ShellContext value={shellOf(counted, { ...host!.getSnapshot(), machineRevision })}>
          <SignOutRequestProvider value={() => undefined}>
            <DevicesSection />
          </SignOutRequestProvider>
        </ShellContext>
      </MemoryRouter>,
    );
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => draw(1));
  await vi.waitFor(() => expect(otherButton()).toBeDefined());
  // The person asks to sign out the other browser and is asked to confirm.
  await act(async () => otherButton()!.click());
  expect(document.body.textContent).toContain("Sign out this device?");
  // Meanwhile the devices are read again, as every machine read and every reconnection does.
  const before = reads;
  await act(async () => draw(2));
  await vi.waitFor(() => expect(reads).toBeGreaterThan(before));
  await act(async () => undefined);
  // The confirmation is still there, and confirming it signs that browser out.
  expect(document.body.textContent).toContain("Sign out this device?");
  const confirm = [...document.querySelectorAll(".dialog button")].find(
    (element) => element.textContent?.trim() === "Sign out",
  ) as HTMLButtonElement | undefined;
  expect(confirm).toBeDefined();
  await act(async () => confirm!.click());
  await vi.waitFor(() =>
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "session.revoke", sessionId: otherWindow.id }),
    ),
  );
  // This window stays where it is, signed in.
  expect(assign).not.toHaveBeenCalled();
  expect(window.localStorage.getItem("opensteer.signed-out-here")).toBeNull();
});

it.each([
  [new TypeError("Failed to fetch"), /sign/iu],
  [
    new HostClientRequestError({
      code: "conflict",
      status: 409,
      reason: "device-sign-out",
      message: "Device",
    }),
    /remove it in Devices/u,
  ],
] as const)("keeps guidance in the sign-out confirmation for %s", async (error, guidance) => {
  host = new MockHostClient({ latencyMs: 0, sessions: [thisWindow, otherWindow] });
  vi.spyOn(host, "dispatch").mockRejectedValue(error);
  const assign = vi.fn();
  vi.spyOn(window, "location", "get").mockReturnValue({
    ...window.location,
    assign,
  } as Location);
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <MemoryRouter>
        <ShellContext value={shellOf(host, host!.getSnapshot())}>
          <SignOutRequestProvider value={() => undefined}>
            <DevicesSection />
          </SignOutRequestProvider>
        </ShellContext>
      </MemoryRouter>,
    ),
  );
  await vi.waitFor(() => expect(otherButton()).toBeDefined());
  await act(async () => otherButton()!.click());
  const confirm = [...document.querySelectorAll(".dialog button")].find(
    (element) => element.textContent?.trim() === "Sign out",
  ) as HTMLButtonElement;
  await act(async () => confirm.click());
  // The confirmation stays, and says it, in the place the person is looking.
  await vi.waitFor(() =>
    expect(document.querySelector('.dialog [role="alert"]')?.textContent).toMatch(guidance),
  );
  expect(assign).not.toHaveBeenCalled();
});
