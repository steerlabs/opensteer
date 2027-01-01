// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { mutationIdempotencyKey, type HostClient } from "@opensteer/client/host";
import type { MachineSummary } from "@opensteer/protocol";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import {
  createMockIphoneSetupPort,
  mockAgentPhoneRunnerId,
  mockGalaxyRunnerId,
  mockIphoneRunnerId,
  mockIphoneScreenDeviceId,
  mockIphoneScreenDriverId,
  mockLabPixelDeviceId,
  type MockHostClient,
} from "@opensteer/client/mock";
import { phoneHasApp } from "@opensteer/client/integrations";
import { client, goTo, history, mount } from "../workspace/workspace.interaction.test-support.js";
import * as here from "../computers/here.js";
import { desktopWithPermissions } from "./device-permissions.test-support.js";
import { deviceRoute, devicesRoute } from "./device-routes.js";

const button = (name: string) =>
  [...document.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === name);
const dialogButton = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(".dialog:not(.dialog--large) button")].find(
    (entry) => entry.textContent?.trim() === name,
  );
const confirm = async (name: string) => {
  await act(async () => dialogButton(name)!.click());
};
/** The phone's own section for its screen. */
const screenControl = () =>
  document.querySelector('[aria-labelledby^="phone-screen-title-"]')?.textContent ?? "";
/** What agents may do with a thing of its own, as its row says. */
const rule = (name: string) =>
  document.querySelector<HTMLSelectElement>(`select[aria-label="${name}"]`);
/** The device page of one of the phones of a Home that serves them whole. */
const unified = (id: string) => (source: MockHostClient) => {
  source.seedUnifiedPhones();
  return deviceRoute(id);
};

async function mountThisMac(
  methods: Partial<OpensteerDesktopBridge>,
  hostClient: (source: MockHostClient) => HostClient = (source) => source,
) {
  const desktopBridge = {
    ...desktopWithPermissions({}).bridge,
    ...methods,
    setBadgeCount: vi.fn(async () => undefined),
  } as OpensteerDesktopBridge;
  const desktopDeployment = {
    access: "owner",
    activeOrigin: "http://127.0.0.1:4310",
    canonicalOrigin: "http://127.0.0.1:4310",
    id: "dep_00000000-0000-4000-8000-000000000001",
    kind: "personal",
    lastUsedAt: null,
    name: "Mac mini",
    onThisComputer: true,
    routes: [],
  } as unknown as NonNullable<
    NonNullable<NonNullable<Parameters<typeof mount>[1]>["shell"]>["desktopDeployment"]
  >;

  await mount(deviceRoute("rnr_11111111-1111-4111-8111-111111111111"), {
    hostClient,
    shell: { desktopBridge, desktopDeployment },
  });
}

/** The refusal a Home gives someone without access. */
const refused = () =>
  Object.assign(new Error("PRIVATE"), { code: "forbidden", status: 403, retryable: false });
const removable = (source: MockHostClient) =>
  source
    .getSnapshot()
    .machines.filter(({ kind, revocable, device }) => revocable && kind !== "phone" && device)
    .map(({ id }) => id);
const askRemoval = () =>
  act(async () => document.querySelector<HTMLElement>(".device-remove .btn--danger")!.click());

it.each(["Enter", "Escape"])("leaves %s to the IME while renaming a device", async (key) => {
  await mount((source) => deviceRoute(removable(source)[0]!));
  const dispatch = vi.spyOn(client, "dispatch");
  await act(async () =>
    document.querySelector<HTMLButtonElement>(".computer-header__rename")!.click(),
  );
  const name = document.querySelector<HTMLInputElement>('[aria-label="Device name"]')!;
  const type = (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, value);
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const press = async (init: KeyboardEventInit) => {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, ...init });
    await act(async () => void name.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    expect(name.isConnected).toBe(true);
    expect(name.value).toBe("研究");
  };

  await type("研究");
  await press({ isComposing: true });
  await act(async () => void name.dispatchEvent(new Event("compositionstart", { bubbles: true })));
  await press({});
  await act(async () => void name.dispatchEvent(new Event("compositionend", { bubbles: true })));
  // Safari can end composition before the candidate's keydown.
  await press({ keyCode: 229 });

  await type("研究室");
  await act(
    async () => void name.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key })),
  );
  expect(name.isConnected).toBe(false);
  expect(document.querySelector(".device-page")).not.toBeNull();
  if (key === "Enter") {
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "machine.rename", name: "研究室" }),
    );
  } else {
    expect(dispatch).not.toHaveBeenCalled();
  }
});

it("says beside the name that it was refused, and saves one at a time", async () => {
  await mount((source) => deviceRoute(removable(source)[0]!));
  const saving = Promise.withResolvers<never>();
  const dispatch = vi.spyOn(client, "dispatch").mockReturnValue(saving.promise);
  await act(async () =>
    document.querySelector<HTMLButtonElement>(".computer-header__rename")!.click(),
  );
  const name = document.querySelector<HTMLInputElement>('[aria-label="Device name"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Den");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const press = (key: string) =>
    act(async () => void name.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key })));
  await press("Enter");
  await press("Enter");
  expect(dispatch).toHaveBeenCalledOnce();
  // Neither the name nor Settings around it is left before the answer.
  await press("Escape");
  await act(async () => saving.reject(refused()));
  // The page is long: at its foot, nobody at the name would see it.
  expect(document.querySelector(".computer-header + [role=alert]")?.textContent).toContain(
    "Not renamed.",
  );
  await press("Escape");
  expect(document.querySelector('[aria-label="Device name"]')).toBeNull();
  expect(document.querySelector(".device-page")).not.toBeNull();
  expect(document.body.textContent).not.toContain("Not renamed.");
});

it.each(["answers", "fails"])(
  "goes back to Devices once a device is removed, also when the read after it %s late",
  async (end) => {
    await mount((source) => deviceRoute(removable(source)[0]!));
    const id = removable(client)[0]!;
    const read = Promise.withResolvers<void>();
    vi.spyOn(client, "refresh").mockReturnValue(read.promise);
    await askRemoval();
    await confirm("Remove");
    // The row is gone before the read is through, and the page with it.
    await vi.waitFor(() => expect(document.body.textContent).toContain("Device not found"));
    expect(removable(client)).not.toContain(id);
    await act(async () => (end === "fails" ? read.reject(new Error("lost")) : read.resolve()));
    expect(history.at(-1)?.path).toBe(devicesRoute);
  },
);

it.each([
  ["another device", [1]],
  ["another device and back", [1, 0]],
])("leaves alone a person who went to %s while one is being removed", async (_where, visits) => {
  const removed = Promise.withResolvers<void>();
  let ids: string[] = [];
  await mount((source) => {
    ids = removable(source);
    const dispatch = source.dispatch.bind(source);
    vi.spyOn(source, "dispatch").mockImplementation((async (command: never) => {
      await removed.promise;
      return dispatch(command);
    }) as never);
    return deviceRoute(ids[0]!);
  });
  await askRemoval();
  await confirm("Remove");
  for (const at of visits) await act(async () => void goTo!(deviceRoute(ids[at]!)));
  await askRemoval();
  const question = () => document.querySelector(".dialog:not(.dialog--large)")?.textContent ?? "";
  const asked = question();
  expect(asked).toContain("Remove");
  await act(async () => removed.resolve());
  await vi.waitFor(() => expect(removable(client)).not.toContain(ids[0]));
  await act(async () => undefined);
  const here = visits.at(-1)!;
  expect(history.at(-1)?.path).toBe(deviceRoute(ids[here]!));
  // The question about the other device stands; one about the removed device goes with it.
  expect(question()).toBe(here === 1 ? asked : "");
});

it("shows the agent home path without a link to unrelated settings", async () => {
  await mountThisMac({});
  const folder = document.querySelector('[aria-labelledby="device-home-folder"]');
  expect(folder?.textContent).toContain(client.getSnapshot().personalSettings!.agentHome.path);
  expect(folder?.querySelector("a")).toBeNull();
});

it("says on this Mac's page why its plugins are off, and turns one on", async () => {
  window.localStorage.clear();
  const turnOnPermissions = vi.fn(async () => undefined);
  try {
    await mountThisMac({ turnOnPermissions }, (source) => {
      source.enginePlugins.macAppsNotAsked();
      return source;
    });
    const button = await vi.waitFor(() => {
      const found = [...document.querySelectorAll<HTMLButtonElement>(".mac-apps-note button")].find(
        ({ textContent }) => textContent === "Turn on Messages",
      );
      if (!found) throw new Error("The note did not show");
      return found;
    });
    expect(document.querySelector(".mac-apps-note p")?.textContent).toBe(
      "Messages is a small app of its own, so macOS asks for it.",
    );
    await act(async () => button.click());
    expect(turnOnPermissions).toHaveBeenCalledWith({
      permissions: ["full-disk-access", "contacts", "automation"],
      plugin: "com.opensteer.plugin.apple-messages",
    });
  } finally {
    window.localStorage.clear();
  }
});

it.each(["neither", "read only", "write only"])(
  "keeps the device page usable on a desktop with %s Locked Use methods",
  async (capability) => {
    const read = vi.fn(async () => ({ state: "disabled" as const, detail: null }));
    await mountThisMac({
      ...(capability === "read only" ? { computerUseLockedUseStatus: read } : {}),
      ...(capability === "write only" ? { computerUseLockedUseSet: vi.fn() } : {}),
    });
    expect(document.querySelector(".device-page")).not.toBeNull();
    expect(document.querySelector("#device-locked-use-title")).toBeNull();
    expect(read).not.toHaveBeenCalled();
  },
);

it("offers explicit repair and removal when this Mac's Locked Use install is partial", async () => {
  const computerUseLockedUseSet = vi.fn(async ({ enabled }: { readonly enabled: boolean }) =>
    enabled
      ? { state: "repair-required" as const, detail: "Locked Use still needs repair." }
      : { state: "disabled" as const, detail: "Locked Use is off." },
  );
  await mountThisMac({
    computerUseLockedUseSet,
    computerUseLockedUseStatus: vi.fn(async () => ({
      state: "repair-required" as const,
      detail: "Locked Use is only partly installed.",
    })),
  });
  await vi.waitFor(() => {
    if (!button("Repair") || !button("Remove")) throw new Error("Recovery actions never appeared");
  });
  expect(document.querySelector('[aria-labelledby="device-locked-use"]')).toBeNull();

  await act(async () => button("Repair")!.click());
  expect(computerUseLockedUseSet).toHaveBeenCalledWith({ enabled: true });
  await act(async () => button("Remove")!.click());
  expect(computerUseLockedUseSet).toHaveBeenLastCalledWith({ enabled: false });
  await vi.waitFor(() => {
    const toggle = document.querySelector<HTMLInputElement>(
      'input[aria-labelledby="device-locked-use"]',
    );
    if (!toggle || toggle.checked)
      throw new Error("Disabled state never replaced recovery actions");
  });
});

it("says that the company refuses another computer or a phone, and still removes it", async () => {
  await mount(devicesRoute, {
    hostClient: (source) => {
      source.mockCompany("limited");
      return source;
    },
  });
  expect(button("Add")!.disabled).toBe(true);
  for (const called of ["Alex's MacBook Pro", "Alex's iPhone"]) {
    await act(async () => goTo!(devicesRoute));
    const { id } = client.getSnapshot().machines.find(({ name }) => name === called)!;
    expect(document.querySelector(`[data-device-id="${id}"]`)?.textContent).toContain(
      "Not allowed by Acme.",
    );
    await act(async () => goTo!(deviceRoute(id)));
    expect(document.querySelector(".computer-status")?.textContent).toBe("Not allowed by Acme.");
    expect(document.querySelector(".device-remove button")).not.toBeNull();
  }
});

it("warns about continued Linux charges when removing a connected computer from its page", async () => {
  await mount(devicesRoute);
  const { machines, environments } = client.getSnapshot();
  const computer = machines.find((entry) => entry.name === "Alex's MacBook Pro")!;
  const location = environments.find((entry) => entry.runnerId === computer.selfRunnerId)!;
  location.managedWorkspace = true;
  await act(async () => goTo!(deviceRoute(computer.id)));
  const remove = await vi.waitFor(() => {
    const action = [...document.querySelectorAll<HTMLButtonElement>(".device-remove button")].find(
      (entry) => entry.textContent?.trim() === "Remove",
    );
    if (!action) throw new Error("Device removal was not offered");
    return action;
  });
  await act(async () => remove.click());
  const dialog = document.querySelector(".dialog:not(.dialog--large)");
  expect(dialog?.textContent).toContain("doesn’t stop Linux");
  expect(dialog?.textContent).toContain("cost money");
  expect(dialog?.textContent).toContain("Settings → Account → Opensteer Cloud Computer");
});

it("cancels a device's setup from Devices, so its token can never join", async () => {
  await mount(devicesRoute);
  const minted = await client.dispatch({
    allowedModules: ["browser", "integrations", "messaging", "shell"],
    idempotencyKey: mutationIdempotencyKey("server-add"),
    name: "Build box",
    type: "runner.enrollment.createLocal",
  });
  if (minted.type !== "runner.enrollment.createLocal") throw new Error("Nothing was minted");
  await act(async () => goTo!(deviceRoute(minted.enrollmentId)));
  await vi.waitFor(
    () => {
      if (!document.body.textContent?.includes("Setting up · expires"))
        throw new Error("The pending device never showed its expiry");
    },
    { timeout: 2_000 },
  );
  // Rename and switches act on a runner, which a pending row isn't yet.
  expect(document.querySelector('[aria-label="Rename Build box"]')).toBeNull();
  expect(document.querySelector('[role="switch"]')).toBeNull();

  await act(async () => button("Cancel setup")!.click());
  const confirm = [...document.querySelectorAll(".dialog:not(.dialog--large) button")].find(
    (entry) => entry.textContent?.trim() === "Cancel setup",
  ) as HTMLButtonElement;
  await act(async () => confirm.click());
  await vi.waitFor(
    () => {
      if (client.getSnapshot().machines.some(({ id }) => id === minted.enrollmentId))
        throw new Error("The pending row never left Devices");
    },
    { timeout: 2_000 },
  );
  expect(() => client.connectLocalRunner(minted.token)).toThrow(/not waiting to connect/);
  expect(history.at(-1)?.path).toBe(devicesRoute);
});

it("names the profile and sign-ins lost with the phone app, even when the screen has a different runner", async () => {
  await mount((source) => {
    source.seedUnifiedPhones();
    const phone = source.getSnapshot().machines.find(({ id }) => id === mockAgentPhoneRunnerId)!;
    const app = phone.selfRunnerId!;
    expect(app).not.toBe(phone.id);
    source.setBrowserProfileHomes([app], { Shopping: app });
    expect(
      source.getSnapshot().browserProfiles.filter((profile) => profile.homeRunnerId === app),
    ).toMatchObject([{ name: "Shopping" }]);
    return deviceRoute(phone.id);
  });
  await askRemoval();
  const dialog = document.querySelector(".dialog:not(.dialog--large)")?.textContent ?? "";
  expect(dialog).toContain("Signs the Opensteer app out on Pixel 7 and turns off screen control.");
  expect(dialog).toContain("Opensteer removes the browser profile Shopping");
  expect(dialog).toContain("until the app reconnects");
  expect(dialog).toMatch(/restart the app/i);
  expect(dialog).not.toContain("are deleted");
  expect(dialog).not.toMatch(/Personal|automations|tasks waiting|passwords/i);
});

it("warns of profile loss when removing a phone with only the app and no known profile names", async () => {
  await mount(unified(mockGalaxyRunnerId));
  await askRemoval();
  const dialog = document.querySelector(".dialog:not(.dialog--large)")?.textContent ?? "";
  expect(dialog).toContain("Signs the Opensteer app out");
  expect(dialog).toContain("browser profiles");
  expect(dialog).toContain("until the app reconnects");
  expect(dialog).toMatch(/restart the app/i);
  expect(dialog).not.toMatch(/screen control|automations|tasks waiting|passwords/i);
});

it("keeps the iPhone pairing warning when removing a disconnected screen-only phone", async () => {
  await mount((source) => {
    source.setIphoneScreenState("detached");
    return deviceRoute(mockIphoneScreenDeviceId);
  });
  await askRemoval();
  const dialog = document.querySelector(".dialog:not(.dialog--large)")?.textContent ?? "";
  expect(dialog).toContain("Developer Mode and Trust");
  expect(dialog).toContain("Removes Work iPhone from");
  expect(dialog).not.toMatch(
    /turns off screen control|signs the Opensteer app out|browser profile/i,
  );
});

it("removes an iPhone of only its screen, and keeps the Mac it went through", async () => {
  const phoneId = mockIphoneScreenDeviceId;
  const macId = mockIphoneScreenDriverId;
  await mount(deviceRoute(phoneId));
  const phone = () => client.getSnapshot().machines.find(({ id }) => id === phoneId);
  await vi.waitFor(() => {
    if (!button("Remove phone")) throw new Error("No way to remove the iPhone");
  });
  expect(screenControl()).toContain("Agents use it through Alex’s MacBook Pro.");
  // Without the Opensteer app on it, turning its screen control off would leave nothing.
  expect(button("Turn off screen control")).toBeUndefined();

  await act(async () => button("Remove phone")!.click());
  const dialog = document.querySelector(".dialog:not(.dialog--large)")?.textContent ?? "";
  expect(dialog).toContain("Remove Work iPhone?");
  expect(dialog).toContain("Turns off screen control and removes Work iPhone from");
  expect(dialog).toContain("Developer Mode and Trust stay on the iPhone");
  expect(dialog).not.toMatch(
    /browser profile|sign-ins|tasks waiting|automations|restart|reconnects/i,
  );
  await confirm("Remove phone");
  await vi.waitFor(
    () => {
      if (phone()) throw new Error("The iPhone was never removed");
    },
    { timeout: 2_000 },
  );
  expect(client.getSnapshot().machines.some(({ id }) => id === macId)).toBe(true);
});

it("turns an Android phone's screen control off and keeps the phone and its app", async () => {
  await mount(unified(mockAgentPhoneRunnerId));
  await vi.waitFor(() => {
    if (!button("Turn off screen control")) throw new Error("No way to turn screen control off");
  });
  expect(screenControl()).toContain("Agents use it through Opensteer Screen Control on the phone.");
  await vi.waitFor(() => expect(rule("Screen")?.value).toBe("allow"));
  await act(async () => {
    rule("Screen")!.value = "ask";
    rule("Screen")!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await vi.waitFor(() => expect(rule("Screen")?.disabled).toBe(false));
  expect(rule("Screen")?.value).toBe("ask");

  await act(async () => button("Remove phone")!.click());
  expect(document.querySelector(".dialog:not(.dialog--large)")?.textContent).toContain(
    "Signs the Opensteer app out on Pixel 7 and turns off screen control.",
  );
  await act(async () => dialogButton("Cancel")!.click());

  await act(async () => button("Turn off screen control")!.click());
  expect(document.querySelector(".dialog:not(.dialog--large)")?.textContent).toContain(
    "The Opensteer app stays signed in on Pixel 7.",
  );
  await confirm("Turn off screen control");
  await vi.waitFor(() => {
    if (!screenControl().includes("Not set up")) throw new Error("Screen control is still on");
  });
  const pixel = client.getSnapshot().machines.find(({ id }) => id === mockAgentPhoneRunnerId)!;
  expect(pixel.phoneDisplay).toBeNull();
  expect(pixel.drivers?.map(({ role }) => role)).toEqual(["self"]);
  expect(button("Set up")).toBeDefined();
  expect(button("Turn off screen control")).toBeUndefined();
  expect(button("Remove phone")).toBeDefined();
});

it.each([true, false])(
  "offers iPhone screen setup on a Cloud Computer with a registered Mac (%s)",
  async (withMac) => {
    await mount((source) => {
      const snapshot = source.getSnapshot();
      vi.spyOn(source, "getSnapshot").mockReturnValue({
        ...snapshot,
        identityConfig: { ...snapshot.identityConfig!, homeKind: "cloud-computer" },
        machines: snapshot.machines.filter((machine) => withMac || machine.kind !== "computer"),
      });
      return deviceRoute(mockIphoneRunnerId);
    });
    await vi.waitFor(() => expect(button("Remove phone")).toBeDefined());
    expect(screenControl().includes("Set it up in Opensteer on a Mac")).toBe(withMac);
  },
);

it("offers screen control on a phone that has only the app, set up from its page", async () => {
  await mount(unified(mockGalaxyRunnerId));
  await vi.waitFor(() => {
    if (!screenControl().includes("Not set up")) throw new Error("No Screen control section");
  });
  expect(screenControl()).toContain("Let agents see and tap this phone’s screen.");
  expect(button("Turn off screen control")).toBeUndefined();
  await act(async () => button("Set up")!.click());
  await act(async () => vi.dynamicImportSettled());
  expect(document.querySelector("#add-phone-title")?.textContent).toBe("Set up screen control");
});

it("removes a phone of only its screen, saying the screen control goes with it", async () => {
  await mount(unified(mockLabPixelDeviceId));
  await vi.waitFor(() => {
    if (!button("Remove phone")) throw new Error("No way to remove Lab Pixel");
  });
  await vi.waitFor(() => expect(rule("Screen")).not.toBeNull());
  expect(button("Turn off screen control")).toBeUndefined();
  await act(async () => button("Remove phone")!.click());
  const dialog = document.querySelector(".dialog:not(.dialog--large)")?.textContent ?? "";
  expect(dialog).toContain("Turns off screen control and removes Lab Pixel from");
  expect(dialog).not.toContain("Developer Mode");
  expect(dialog).not.toMatch(
    /browser profile|sign-ins|tasks waiting|automations|restart|reconnects/i,
  );
});

/** Turns Alex's iPhone's screen control off from its page, with the words Android uses too. */
async function turnOffIphoneScreen() {
  await vi.waitFor(() => {
    if (!button("Turn off screen control")) throw new Error("No way to turn screen control off");
  });
  expect(screenControl()).toContain("Agents use it through Alex’s MacBook Pro.");
  const dispatch = vi.spyOn(client, "dispatch");
  const perMac = vi.spyOn(client, "detachIphoneScreen");
  await act(async () => button("Turn off screen control")!.click());
  expect(document.querySelector(".dialog:not(.dialog--large)")?.textContent).toContain(
    "The Opensteer app stays signed in on Alex's iPhone.",
  );
  await confirm("Turn off screen control");
  const iphone = () => client.getSnapshot().machines.find(({ id }) => id === mockIphoneRunnerId);
  await vi.waitFor(() => {
    if (iphone()?.phoneDisplay?.drivers?.some(({ attached }) => attached) !== false)
      throw new Error("The iPhone still goes through a Mac");
  });
  expect(phoneHasApp(iphone()!)).toBe(true);
  // The iPhone is as its app is: online, though its screen is now not connected.
  const status = document.querySelector(".computer-header__facts .computer-status");
  expect(status?.textContent).toBe("Awake");
  expect(status?.querySelector(".computer-status__dot--online")).not.toBeNull();
  expect(button("Turn off screen control")).toBeUndefined();
  const detached = dispatch.mock.calls.filter(([{ type }]) => type === "phone.screen.detach");
  return { detached, perMac: perMac.mock.calls.length };
}

it("turns an iPhone's screen control off on every Mac in one command, keeping its app", async () => {
  await mount(unified(mockIphoneRunnerId));
  const { detached, perMac } = await turnOffIphoneScreen();
  expect(detached).toEqual([
    [expect.objectContaining({ type: "phone.screen.detach", deviceId: mockIphoneRunnerId })],
  ]);
  expect(perMac).toBe(0);
});

it("sets a disconnected iPhone up again from its page in Opensteer on a Mac", async () => {
  const phoneId = mockIphoneScreenDeviceId;
  const target = { kind: "existing", deviceId: phoneId, expectedGeneration: 2 } as const;
  let port: ReturnType<typeof createMockIphoneSetupPort> | undefined;
  await mount(deviceRoute(phoneId), {
    hostClient: (source) => {
      source.setIphoneScreenState("detached");
      port = createMockIphoneSetupPort({
        start: "wifi",
        driverRunnerId: mockIphoneScreenDriverId,
        dispatch: (command) => source.dispatch(command),
      });
      vi.spyOn(port, "begin");
      vi.spyOn(port, "detach");
      return new Proxy(source, {
        get(held, name) {
          if (name === "iphoneSetup") return port;
          const value: unknown = Reflect.get(held, name, held);
          return typeof value === "function" ? value.bind(held) : value;
        },
      }) as HostClient;
    },
  });
  await vi.waitFor(() => {
    if (!button("Set up again")) throw new Error("A disconnected iPhone offered no way back");
  });
  expect(document.body.textContent).toContain("Set up again on this Mac");

  await act(async () => button("Set up again")!.click());
  expect(port!.begin).toHaveBeenCalledWith({
    deploymentId: client.getSnapshot().deploymentId,
    target,
  });
  await vi.waitFor(() => {
    if (!button("Only when plugged in")) throw new Error("Setup never reached Wi‑Fi");
  });
  await act(async () => button("Only when plugged in")!.click());
  await act(async () => button("Connect it again")!.click());
  await vi.waitFor(
    () => {
      const driver = client.getSnapshot().machines.find(({ id }) => id === phoneId)
        ?.phoneDisplay?.driver;
      if (driver?.attached !== true || driver.generation !== 3)
        throw new Error("The Host never took the iPhone back");
    },
    { timeout: 2_000 },
  );
  expect(port!.detach).not.toHaveBeenCalled();
  expect(client.getSnapshot().machines.find(({ id }) => id === phoneId)?.name).toBe("Work iPhone");
});

it("opens Add this Mac once from a request on the target Mac using the current screen generation", async () => {
  const phoneId = mockIphoneScreenDeviceId;
  const local = vi.spyOn(here, "useHereId");
  let port: ReturnType<typeof createMockIphoneSetupPort> | undefined;
  try {
    await mount(
      (source) => {
        const snapshot = source.getSnapshot();
        const mac = snapshot.machines.find(
          (m) =>
            (m.selfRunnerId ?? m.id) !== mockIphoneScreenDriverId &&
            m.device?.platform === "macos" &&
            m.allowedModules.includes("integrations") &&
            (m.ownership === "mine" || m.kind === "home"),
        )!;
        const driverRunnerId = mac.selfRunnerId ?? mac.id;
        local.mockReturnValue(driverRunnerId);
        port = createMockIphoneSetupPort({
          start: "wifi",
          driverRunnerId: driverRunnerId as typeof mockIphoneScreenDriverId,
          dispatch: (command) => source.dispatch(command),
        });
        vi.spyOn(port, "begin");
        return {
          pathname: deviceRoute(phoneId),
          state: {
            addIphoneMac: {
              deviceId: phoneId,
              driverRunnerId,
              deploymentId: snapshot.deploymentId,
            },
          },
        };
      },
      {
        shell: {
          desktopBridge: {
            ...desktopWithPermissions({}).bridge,
            setBadgeCount: vi.fn(async () => undefined),
          } as unknown as OpensteerDesktopBridge,
        },
        hostClient: (source) =>
          new Proxy(source, {
            get(held, name) {
              if (name === "iphoneSetup") return port;
              const value: unknown = Reflect.get(held, name, held);
              return typeof value === "function" ? value.bind(held) : value;
            },
          }) as HostClient,
      },
    );
    await vi.waitFor(() =>
      expect(port?.begin).toHaveBeenCalledWith({
        deploymentId: client.getSnapshot().deploymentId,
        target: { kind: "existing", deviceId: phoneId, expectedGeneration: 1 },
      }),
    );
    expect(port?.begin).toHaveBeenCalledTimes(1);
    expect(button("Only when plugged in")).toBeDefined();
  } finally {
    local.mockRestore();
  }
});

it("lists paired Macs and disconnects one Mac while keeping the remaining Mac active", async () => {
  const phoneId = mockIphoneScreenDeviceId;
  await mount(deviceRoute(phoneId));
  const secondMac = client
    .getSnapshot()
    .machines.find(
      (machine) =>
        machine.id !== mockIphoneScreenDriverId &&
        machine.device?.platform === "macos" &&
        machine.allowedModules.includes("integrations") &&
        machine.status === "online",
    )!;
  await act(async () => {
    await client.attachIphoneScreen({
      driverRunnerId: secondMac.id as typeof mockIphoneScreenDriverId,
      target: { kind: "existing", deviceId: phoneId, expectedGeneration: 1 },
    });
  });

  await vi.waitFor(() => {
    if (!document.body.textContent?.includes("Macs it connects through"))
      throw new Error("Macs it connects through section never appeared");
  });
  expect(document.body.textContent).toContain("Alex’s MacBook Pro");
  expect(document.body.textContent).toContain(secondMac.name);
  expect(document.body.textContent).toContain("Standby");
  expect(button("Disconnect screen control")).toBeUndefined();

  const disconnectMacA = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Disconnect Alex’s MacBook Pro"]',
  );
  expect(disconnectMacA).not.toBeNull();
  await act(async () => disconnectMacA!.click());
  expect(document.querySelector(".dialog:not(.dialog--large)")?.textContent).toContain(
    `${secondMac.name} can still control it when nearby.`,
  );
  const confirm = [...document.querySelectorAll(".dialog:not(.dialog--large) button")].find(
    (entry) => entry.textContent?.trim() === "Disconnect",
  ) as HTMLButtonElement;
  await act(async () => confirm.click());

  await vi.waitFor(() => {
    const phone = client.getSnapshot().machines.find(({ id }) => id === phoneId);
    if (phone?.phoneDisplay?.driver?.runnerId !== secondMac.id)
      throw new Error("Remaining Mac was not promoted");
  });
  expect(
    client.getSnapshot().machines.find(({ id }) => id === phoneId)?.phoneDisplay?.driver?.attached,
  ).toBe(true);
});

it("explains a traffic rest on Devices and the device page without an Account connection", async () => {
  let id = "";
  await mount(devicesRoute, {
    hostClient(source) {
      const snapshot = source.getSnapshot();
      const main = snapshot.environments.find((env) => env.kind === "main")!;
      const machine = snapshot.machines.find((item) => item.kind === "home")!;
      id = machine.id;
      Object.assign(snapshot.identityConfig!, { homeKind: "cloud-computer" });
      Object.assign(machine, { status: "offline", asleepSince: new Date().toISOString() });
      Object.assign(main, {
        connected: false,
        managedWorkspace: true,
        trafficRestUntil: "2099-01-08T00:00:00Z",
      });
      return source;
    },
  });
  const rest = /traffic.*2099-01-08 00:00 UTC/iu;
  expect(document.querySelector(".devices-row__status")?.textContent).toMatch(rest);
  await act(async () => goTo!(deviceRoute(id)));
  await vi.waitFor(() =>
    expect(document.querySelector(".computer-header")?.textContent).toMatch(rest),
  );
  expect(document.body.textContent).not.toContain("SSH connection wakes it");
});

it("names the matching optional Linux device during a traffic rest", async () => {
  let id = "";
  await mount(devicesRoute, {
    hostClient(source) {
      const snapshot = source.getSnapshot();
      const machine = snapshot.machines.find((item) => item.name === "Alex's MacBook Pro")!;
      id = machine.id;
      const env = snapshot.environments.find(
        (item) => item.runnerId === (machine.selfRunnerId ?? id),
      )!;
      Object.assign(machine, { status: "offline", asleepSince: new Date().toISOString() });
      Object.assign(env, {
        connected: false,
        managedWorkspace: true,
        trafficRestUntil: "2099-01-08T00:00:00Z",
      });
      return source;
    },
  });
  expect(document.body.textContent).toMatch(/Alex's MacBook Pro.*traffic.*2099-01-08 00:00 UTC/iu);
  expect(document.querySelector(".devices-row__status")?.textContent ?? "").not.toMatch(
    /traffic/iu,
  );
  await act(async () => goTo!(deviceRoute(id)));
  await vi.waitFor(() =>
    expect(document.querySelector(".computer-header")?.textContent).toMatch(
      /traffic.*2099-01-08 00:00 UTC/iu,
    ),
  );
});

it("shows Asleep status and calm explanation on Devices list and device page", async () => {
  const asleepSince = new Date(Date.now() - 20 * 60_000).toISOString();
  let targetId = "";
  const withSleepingMac = (source: HostClient) => {
    const base = source.getSnapshot();
    const candidate = base.machines.find((m) => m.kind === "computer" && m.status === "online");
    if (!candidate) throw new Error("Expected a computer machine in mock snapshot");
    targetId = candidate.id;
    const cache = new WeakMap<
      ReturnType<HostClient["getSnapshot"]>,
      ReturnType<HostClient["getSnapshot"]>
    >();
    const patch = (snap: ReturnType<HostClient["getSnapshot"]>) => {
      const cached = cache.get(snap);
      if (cached) return cached;
      const next = {
        ...snap,
        machines: snap.machines.map((m) =>
          m.id === targetId
            ? { ...m, asleepSince, lastSeenAt: asleepSince, status: "offline" as const }
            : m,
        ),
      };
      cache.set(snap, next);
      return next;
    };
    return new Proxy(source, {
      get(held, name) {
        if (name === "getSnapshot") return () => patch(held.getSnapshot());
        const value: unknown = Reflect.get(held, name, held);
        return typeof value === "function" ? value.bind(held) : value;
      },
    }) as HostClient;
  };

  await mount(devicesRoute, { hostClient: withSleepingMac });
  await vi.waitFor(() => {
    if (!document.querySelector(`[data-device-id="${targetId}"]`)?.textContent?.includes("Offline"))
      throw new Error(`Devices list never showed Offline: ${document.body.textContent}`);
  });

  await act(async () => goTo!(deviceRoute(targetId)));
  await vi.waitFor(() => {
    if (
      !document.body.textContent?.includes(
        "Its tabs and apps wait until it wakes. Agents can’t use it meanwhile.",
      )
    )
      throw new Error(`Device page never showed asleep explanation: ${document.body.textContent}`);
  });
  expect(document.querySelector(".computer-status__dot--waiting")).not.toBeNull();
});

it("shows a Mac whose person stopped agents on it as stopped, on Devices and on its page", async () => {
  const agentsStoppedSince = new Date().toISOString();
  let targetId = "";
  let targetName = "";
  const withStoppedMac = (source: HostClient) => {
    const base = source.getSnapshot();
    const candidate = base.machines.find((m) => m.kind === "computer" && m.status === "online");
    if (!candidate) throw new Error("Expected a computer machine in mock snapshot");
    targetId = candidate.id;
    targetName = candidate.name;
    const cache = new WeakMap<
      ReturnType<HostClient["getSnapshot"]>,
      ReturnType<HostClient["getSnapshot"]>
    >();
    const patch = (snap: ReturnType<HostClient["getSnapshot"]>) => {
      const cached = cache.get(snap);
      if (cached) return cached;
      const next = {
        ...snap,
        machines: snap.machines.map((m) => (m.id === targetId ? { ...m, agentsStoppedSince } : m)),
      };
      cache.set(snap, next);
      return next;
    };
    return new Proxy(source, {
      get(held, name) {
        if (name === "getSnapshot") return () => patch(held.getSnapshot());
        const value: unknown = Reflect.get(held, name, held);
        return typeof value === "function" ? value.bind(held) : value;
      },
    }) as HostClient;
  };
  const line = () =>
    `Stopped on ${targetName} · since ${new Date(agentsStoppedSince).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;

  await mount(devicesRoute, { hostClient: withStoppedMac });
  await vi.waitFor(() => {
    if (!document.body.textContent?.includes(line()))
      throw new Error(`Devices list never showed the Stop: ${document.body.textContent}`);
  });
  await act(async () => goTo!(deviceRoute(targetId)));
  await vi.waitFor(() => {
    if (!document.body.textContent?.includes(line()))
      throw new Error(`Device page never showed the Stop: ${document.body.textContent}`);
  });
});

it("shows a Temporary badge in Devices and its one-sentence notice on the device page", async () => {
  await mount(devicesRoute);
  let runnerId = "";
  await act(async () => {
    const minted = await client.dispatch({
      allowedModules: ["agents", "browser", "integrations", "messaging", "shell"],
      ephemeral: true,
      idempotencyKey: mutationIdempotencyKey("temp-server-add"),
      name: "Cloud GPU",
      type: "runner.enrollment.createLocal",
    });
    if (minted.type !== "runner.enrollment.createLocal") throw new Error("Nothing was minted");
    runnerId = client.connectLocalRunner(minted.token);
  });

  await vi.waitFor(
    () => {
      const row = [...document.querySelectorAll(".device-tree__row")].find((entry) =>
        entry.textContent?.includes("Cloud GPU"),
      );
      if (!row?.textContent?.includes("Temporary"))
        throw new Error(`Devices list never showed Temporary badge: ${document.body.textContent}`);
    },
    { timeout: 2_000 },
  );

  await act(async () => goTo!(deviceRoute(runnerId)));
  await vi.waitFor(
    () => {
      if (
        !document.body.textContent?.includes("Temporary") ||
        !document.body.textContent?.includes(
          "This computer is removed once it has been disconnected for 10 minutes. A restart or a short network drop keeps it.",
        )
      )
        throw new Error(
          `Device page never showed Temporary badge and notice: ${document.body.textContent}`,
        );
    },
    { timeout: 2_000 },
  );
});

/** Another computer's own page, with the row that runs the agents on it. */
async function mountOther(patch: Partial<MachineSummary> = {}, homeKind = "mac") {
  let id = "";
  await mount((source: MockHostClient) => {
    source.mockMainComputer("ok");
    const base = source.getSnapshot();
    const other = base.machines.find(({ name }) => name === "Alex's MacBook Pro")!;
    id = other.id;
    const snapshot = {
      ...base,
      identityConfig: { ...base.identityConfig!, homeKind } as typeof base.identityConfig,
      machines: base.machines.map((one) => (one === other ? { ...one, ...patch } : one)),
    };
    vi.spyOn(source, "getSnapshot").mockReturnValue(snapshot);
    return deviceRoute(id);
  });
  return id;
}
const runHere = () =>
  [...document.querySelectorAll(".card__row")]
    .map(({ textContent }) => textContent)
    .find((words) => words?.startsWith("Run your agents here"));

it("runs the agents on this computer on one press, and goes to its row in Devices", async () => {
  const id = await mountOther();
  expect(runHere()).toBe("Run your agents hereSwitch");
  const dispatch = vi.spyOn(client, "dispatch");
  await act(async () => button("Switch")!.click());
  expect(document.querySelector(".dialog:not(.dialog--large)")).toBeNull();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    idempotencyKey: expect.any(String),
    type: "mainComputer.change.start",
    target: { kind: "device", deviceId: id },
  });
  await vi.waitFor(() => expect(document.querySelector(".device-tree")).not.toBeNull());
});

it("says what a computer needs first, with nothing to press", async () => {
  await mountOther({ status: "offline", asleepSince: "2026-12-07T10:00:00.000Z" });
  expect(runHere()).toBe("Run your agents hereWake it to switch");
});

it("explains a switch when the Cloud Computer account is unavailable", async () => {
  await mountOther({}, "cloud-computer");
  const dispatch = vi.spyOn(client, "dispatch");
  await act(async () => button("Switch")!.click());
  const asked = document.querySelector(".dialog:not(.dialog--large)")?.textContent;
  expect(asked).toContain("Switch to Alex's MacBook Pro?");
  expect(asked).toContain("Your Cloud Computer turns off.");
  expect(asked).toContain("We couldn’t check billing.");
  expect(asked).toContain("you may not be able to come back to it");
  expect(asked).not.toMatch(/subscription|refund|nothing to pay/iu);
  await act(async () => dialogButton("Cancel")!.click());
  expect(dispatch).not.toHaveBeenCalled();
  await act(async () => button("Switch")!.click());
  await confirm("Switch");
  expect(dispatch).toHaveBeenCalledOnce();
});
