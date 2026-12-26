// @vitest-environment happy-dom

import {
  AgentPhoneEnrollments,
  agentPhoneAdb,
  setupAgentPhone,
  type AgentPhoneSetupResult,
} from "@opensteer/agent-phone-setup";
import {
  agentPhoneUsb,
  chooseAgentPhone,
  connectAgentPhone,
  grantedAgentPhones,
  type AgentPhoneUsbConnection,
  type AgentPhoneUsbDevice,
} from "@opensteer/agent-phone-setup/webusb";
import { MockHostClient } from "@opensteer/client/mock";
import { createId, DeviceIdSchema, type RunnerId } from "@opensteer/core";
import type { DesktopUsbDeviceChoice, OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadAgentPhoneArtifact } from "../../computers/agent-phone-setup.js";
import { AddPhoneDialog } from "./add-phone-dialog.js";

vi.mock("@opensteer/agent-phone-setup", () => ({
  AgentPhoneEnrollments: vi.fn(),
  agentPhoneAdb: vi.fn(),
  agentPhoneSetupHost: vi.fn(),
  setupAgentPhone: vi.fn(),
}));
vi.mock("@opensteer/agent-phone-setup/webusb", () => ({
  agentPhoneCredentialStore: vi.fn(),
  agentPhoneUsb: vi.fn(),
  chooseAgentPhone: vi.fn(),
  connectAgentPhone: vi.fn(),
  grantedAgentPhones: vi.fn(),
}));
vi.mock("../../computers/agent-phone-setup.js", async (original) => ({
  ...(await original<typeof import("../../computers/agent-phone-setup.js")>()),
  loadAgentPhoneArtifact: vi.fn(),
}));

/**
 * Lifecycle failures, written before changing setup:
 * 1. Stop, the close button, Escape or unmount lets a pending chooser begin ADB/setup later.
 * 2. Closing leaves the desktop's outstanding chooser unanswered.
 * 3. A connection that finishes after cancellation begins setup instead of closing its ADB handle.
 * 4. A pending replug lookup restarts setup after close, or an old connection overtakes its replacement.
 * 5. Cancellation also prevents an open dialog from choosing, completing or resuming a phone normally.
 * 6. A run started by a replug or by "Try again" draws on a new enrollment sequence rather than
 *    the dialog's own, so it can mint while an earlier enrollment is still usable.
 */
describe("AddPhoneDialog setup lifecycle", () => {
  const roots: Root[] = [];
  const usb = new EventTarget() as unknown as USB;
  const chosen = { name: "Pixel", raw: {}, serial: "pixel-serial" } as AgentPhoneUsbDevice;
  const choice: DesktopUsbDeviceChoice = {
    choiceId: "11111111-1111-4111-8111-111111111111",
    devices: [
      { deviceId: "first", name: "Pixel", serialNumber: "first-serial" },
      { deviceId: "second", name: "Pixel", serialNumber: "second-serial" },
    ],
  };
  const done: AgentPhoneSetupResult = {
    deviceId: createId("device"),
    outcome: "done",
    runnerId: createId("runner"),
  };

  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(agentPhoneUsb).mockReturnValue(usb);
    vi.mocked(loadAgentPhoneArtifact).mockResolvedValue({
      bytes: new Uint8Array([1]),
      manifest: {},
    });
    vi.mocked(chooseAgentPhone).mockResolvedValue(chosen);
    vi.mocked(grantedAgentPhones).mockResolvedValue([chosen]);
    vi.mocked(connectAgentPhone).mockResolvedValue(connection());
    vi.mocked(setupAgentPhone).mockReturnValue(
      Promise.withResolvers<AgentPhoneSetupResult>().promise,
    );
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => root.unmount());
    document.body.replaceChildren();
  });

  function connection() {
    const close = vi.fn(async () => undefined);
    return {
      adb: { close } as unknown as Extract<
        AgentPhoneUsbConnection,
        { readonly kind: "connected" }
      >["adb"],
      kind: "connected" as const,
    };
  }

  async function mount(
    desktopBridge: OpensteerDesktopBridge | null = null,
    options: {
      readonly client?: MockHostClient;
      readonly onBack?: () => void;
      readonly phone?: { readonly id: string; readonly name: string };
    } = {},
  ) {
    const client = options.client ?? new MockHostClient({ latencyMs: 0 });
    const refresh = vi.spyOn(client, "refresh").mockResolvedValue(undefined);
    const onClose = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <AddPhoneDialog
            client={client}
            deploymentName="My Opensteer"
            desktopBridge={desktopBridge}
            homeName="Mac mini"
            onClose={onClose}
            {...(options.onBack ? { onBack: options.onBack } : {})}
            {...(options.phone ? { phone: options.phone } : {})}
          />
        </MemoryRouter>,
      );
    });
    // The dialog is drawn after the app, at the end of the document, not in its container.
    return { client, container: document.body, onClose, refresh, root };
  }

  /** Setup as the Home ends it: the helper attached as a phone's screen, with its access. */
  async function attached(
    client: MockHostClient,
    target: { readonly kind: "new" } | { readonly kind: "phone"; readonly deviceId: string } = {
      kind: "new",
    },
  ): Promise<AgentPhoneSetupResult> {
    const runnerId = createId("runner") as RunnerId;
    const result = await client.dispatch({
      access: "read-write",
      idempotencyKey: crypto.randomUUID(),
      runnerId,
      target:
        target.kind === "new"
          ? target
          : { deviceId: DeviceIdSchema.parse(target.deviceId), kind: "phone" },
      type: "phone.screen.attach",
    });
    if (result.type !== "phone.screen.attach") throw new Error("Expected an attach");
    return { deviceId: result.deviceId, outcome: "done", runnerId };
  }

  /** What agents may do with the finished phone's screen. */
  const screenRule = (container: HTMLElement) =>
    container.querySelector<HTMLSelectElement>('select[aria-label="Screen"]');

  /** The finished setup's title, as its live region reads it. */
  function finished(container: HTMLElement): string {
    return container.querySelector(".phone-setup--done .phone-setup__title")?.textContent ?? "";
  }

  function button(container: HTMLElement, name: string): HTMLButtonElement {
    const found = [...container.querySelectorAll("button")].find(
      (candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent) === name,
    );
    if (!found) throw new Error(`No button ${name}: ${container.textContent}`);
    return found;
  }

  /** What the dialog says is happening now, as its live region reads it. */
  function status(container: HTMLElement): string {
    return container.querySelector("[role=status]")?.textContent ?? "";
  }

  function buttonNames(container: HTMLElement): string[] {
    return [...container.querySelectorAll("[role=dialog] button")].map(
      (candidate) => candidate.getAttribute("aria-label") ?? candidate.textContent ?? "",
    );
  }

  async function click(container: HTMLElement, name: string) {
    await act(async () => button(container, name).click());
  }

  async function usbEvent(type: "connect" | "disconnect") {
    await act(async () =>
      usb.dispatchEvent(Object.assign(new Event(type), { device: chosen.raw })),
    );
  }

  it.each(["Stop setup", "Close", "Escape"])(
    "%s invalidates a pending chooser before the parent unmounts",
    async (closeWith) => {
      const selection = Promise.withResolvers<AgentPhoneUsbDevice | null>();
      vi.mocked(chooseAgentPhone).mockReturnValue(selection.promise);
      const page = await mount();
      await click(page.container, "Choose the phone");
      if (closeWith === "Escape") {
        await act(async () => {
          page.container
            .querySelector("[role=dialog]")!
            .dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }));
        });
      } else {
        await click(page.container, closeWith);
      }
      expect(page.onClose).toHaveBeenCalledOnce();
      await act(async () => selection.resolve(chosen));
      expect(connectAgentPhone).not.toHaveBeenCalled();
      expect(setupAgentPhone).not.toHaveBeenCalled();
    },
  );

  it("unmount invalidates a chooser that has no connection to abort yet", async () => {
    const selection = Promise.withResolvers<AgentPhoneUsbDevice | null>();
    vi.mocked(chooseAgentPhone).mockReturnValue(selection.promise);
    const page = await mount();
    await click(page.container, "Choose the phone");
    act(() => page.root.unmount());
    roots.splice(roots.indexOf(page.root), 1);
    await act(async () => selection.resolve(chosen));
    expect(connectAgentPhone).not.toHaveBeenCalled();
    expect(setupAgentPhone).not.toHaveBeenCalled();
  });

  it("Stop declines the known desktop USB choice immediately", async () => {
    const selection = Promise.withResolvers<AgentPhoneUsbDevice | null>();
    vi.mocked(chooseAgentPhone).mockReturnValue(selection.promise);
    let receiveChoice: (value: DesktopUsbDeviceChoice) => void = () => undefined;
    const chooseUsbDevice = vi.fn(async () => selection.resolve(null));
    const bridge = {
      chooseUsbDevice,
      onUsbDeviceChoice: (listener: typeof receiveChoice) => {
        receiveChoice = listener;
        return () => undefined;
      },
    } as unknown as OpensteerDesktopBridge;
    const page = await mount(bridge);
    await click(page.container, "Choose the phone");
    await act(async () => receiveChoice(choice));
    await click(page.container, "Stop setup");
    expect(chooseUsbDevice).toHaveBeenCalledExactlyOnceWith({
      choiceId: choice.choiceId,
      deviceId: null,
    });
    expect(connectAgentPhone).not.toHaveBeenCalled();
    expect(setupAgentPhone).not.toHaveBeenCalled();
  });

  it("closes an ADB connection that resolves after Stop instead of starting setup", async () => {
    const opening = Promise.withResolvers<AgentPhoneUsbConnection>();
    vi.mocked(connectAgentPhone).mockReturnValue(opening.promise);
    const page = await mount();
    await click(page.container, "Choose the phone");
    const signal = vi.mocked(connectAgentPhone).mock.calls[0]![1].signal;
    await click(page.container, "Stop setup");
    expect(signal.aborted).toBe(true);
    const late = connection();
    await act(async () => opening.resolve(late));
    expect(late.adb.close).toHaveBeenCalledOnce();
    expect(agentPhoneAdb).not.toHaveBeenCalled();
    expect(setupAgentPhone).not.toHaveBeenCalled();
    expect(page.refresh).not.toHaveBeenCalled();
  });

  it("closing a pending replug lookup prevents it from reconnecting", async () => {
    const devices = Promise.withResolvers<AgentPhoneUsbDevice[]>();
    vi.mocked(grantedAgentPhones).mockReturnValue(devices.promise);
    const page = await mount();
    await click(page.container, "Choose the phone");
    expect(setupAgentPhone).toHaveBeenCalledOnce();
    await usbEvent("disconnect");
    await usbEvent("connect");
    expect(grantedAgentPhones).toHaveBeenCalledOnce();
    await click(page.container, "Close");
    await act(async () => devices.resolve([chosen]));
    expect(connectAgentPhone).toHaveBeenCalledOnce();
    expect(setupAgentPhone).toHaveBeenCalledOnce();
  });

  it("a newer replug lookup supersedes an older pending lookup", async () => {
    const older = Promise.withResolvers<AgentPhoneUsbDevice[]>();
    const newer = Promise.withResolvers<AgentPhoneUsbDevice[]>();
    vi.mocked(grantedAgentPhones)
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    const page = await mount();
    await click(page.container, "Choose the phone");
    await usbEvent("disconnect");
    await usbEvent("connect");
    await usbEvent("connect");
    await act(async () => older.resolve([chosen]));
    expect(connectAgentPhone).toHaveBeenCalledOnce();
    await act(async () => newer.resolve([chosen]));
    expect(connectAgentPhone).toHaveBeenCalledTimes(2);
    expect(setupAgentPhone).toHaveBeenCalledTimes(2);
  });

  it("a setup result received after Stop cannot refresh the Host or finish the dialog", async () => {
    const setup = Promise.withResolvers<AgentPhoneSetupResult>();
    vi.mocked(setupAgentPhone).mockReturnValue(setup.promise);
    const page = await mount();
    await click(page.container, "Choose the phone");
    const signal = vi.mocked(setupAgentPhone).mock.calls[0]![0].signal;
    await click(page.container, "Stop setup");
    expect(signal.aborted).toBe(true);
    await act(async () => setup.resolve(done));
    expect(page.refresh).not.toHaveBeenCalled();
    expect(page.container.querySelector(".phone-setup--done")).toBeNull();
  });

  it("an old connection cannot start setup after a replug starts its replacement", async () => {
    const first = Promise.withResolvers<AgentPhoneUsbConnection>();
    const second = Promise.withResolvers<AgentPhoneUsbConnection>();
    vi.mocked(connectAgentPhone)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const page = await mount();
    await click(page.container, "Choose the phone");
    await usbEvent("disconnect");
    await usbEvent("connect");
    expect(connectAgentPhone).toHaveBeenCalledTimes(2);
    await act(async () => second.resolve(connection()));
    expect(setupAgentPhone).toHaveBeenCalledOnce();
    const old = connection();
    await act(async () => first.resolve(old));
    expect(old.adb.close).toHaveBeenCalledOnce();
    expect(setupAgentPhone).toHaveBeenCalledOnce();
  });

  it("asks the Home for a new phone's screen in the step that pairs it, and ends on its truth", async () => {
    const page = await mount();
    const dispatch = vi.spyOn(page.client, "dispatch");
    vi.mocked(setupAgentPhone).mockImplementation(() => attached(page.client));
    await click(page.container, "Choose the phone");
    expect(vi.mocked(setupAgentPhone).mock.calls[0]![0].screen).toEqual({
      access: "read-write",
      target: { kind: "new" },
    });
    expect(page.refresh).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(finished(page.container)).toBe("Android phone’s screen is set up"),
    );
    expect(status(page.container)).toContain("Opensteer Screen Control is installed on it.");
    // Setup already gave the access it shows; nothing asks for it a second time.
    expect(
      dispatch.mock.calls.filter(([command]) => command.type !== "phone.screen.attach"),
    ).toEqual([]);
    await vi.waitFor(() => expect(screenRule(page.container)?.value).toBe("allow"));
    // This window has no tabs, so Done is the way out.
    expect(buttonNames(page.container)).toEqual(["Close", "Done"]);
    const phone = page.client
      .getSnapshot()
      .machines.find((machine) => machine.name === "Android phone" && machine.phoneDisplay)!;
    const pageLink = [...page.container.querySelectorAll<HTMLAnchorElement>("a[href]")].find(
      (link) => link.textContent === "Open phone’s page",
    );
    expect(pageLink?.getAttribute("href")).toBe(`/settings/devices/${phone.id}`);
  });

  it("changes what agents may do from the finish", async () => {
    const page = await mount();
    vi.mocked(setupAgentPhone).mockImplementation(() => attached(page.client));
    await click(page.container, "Choose the phone");
    await vi.waitFor(() => expect(screenRule(page.container)?.value).toBe("allow"));
    const dispatch = vi.spyOn(page.client, "dispatch");
    await act(async () => {
      const select = screenRule(page.container)!;
      select.value = "refuse";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "access.set",
        change: expect.objectContaining({ kind: "screen", rule: "refuse" }),
      }),
    );
    await vi.waitFor(() => expect(screenRule(page.container)?.disabled).toBe(false));
    expect(screenRule(page.container)?.value).toBe("refuse");
  });

  it("sets up screen control for the phone it was opened for, and says when another is plugged in", async () => {
    const client = new MockHostClient({ latencyMs: 0 });
    client.seedUnifiedPhones();
    const galaxy = client.getSnapshot().machines.find(({ name }) => name === "Sam’s Galaxy")!;
    const onBack = vi.fn();
    const page = await mount(null, { client, onBack, phone: galaxy });
    expect(status(page.container)).toContain("Plug Sam’s Galaxy into this computer");
    expect(buttonNames(page.container)).toContain("Back");
    vi.mocked(setupAgentPhone).mockResolvedValueOnce({
      issue: {
        code: "different-phone",
        detail: "The phone plugged in is Pixel 7. Plug in Sam’s Galaxy to set up its screen.",
      },
      outcome: "issue",
      runnerId: null,
    });
    await click(page.container, "Choose the phone");
    expect(vi.mocked(setupAgentPhone).mock.calls[0]![0]).toMatchObject({
      runnerName: "Sam’s Galaxy",
      screen: { access: "read-write", target: { deviceId: galaxy.id, kind: "phone" } },
    });
    expect(status(page.container)).toBe(
      "A different phone is plugged inThe phone plugged in is Pixel 7. Plug in Sam’s Galaxy to set up its screen. Or go back and pick the phone you plugged in.",
    );
    await click(page.container, "Back");
    expect(onBack).toHaveBeenCalledOnce();

    vi.mocked(setupAgentPhone).mockImplementationOnce(() =>
      attached(client, { deviceId: galaxy.id, kind: "phone" }),
    );
    await click(page.container, "Try again");
    await vi.waitFor(() =>
      expect(finished(page.container)).toBe("Sam’s Galaxy’s screen is set up"),
    );
  });

  it("an open dialog resumes the selected phone after unplugging and replugging", async () => {
    const page = await mount();
    await click(page.container, "Choose the phone");
    const firstSignal = vi.mocked(setupAgentPhone).mock.calls[0]![0].signal;
    await usbEvent("disconnect");
    expect(firstSignal.aborted).toBe(true);
    expect(status(page.container)).toBe(
      "Your turnPlug the phone back inSetup continues where it stopped.",
    );
    vi.mocked(setupAgentPhone).mockImplementation(() => attached(page.client));
    await usbEvent("connect");
    expect(connectAgentPhone).toHaveBeenCalledTimes(2);
    expect(setupAgentPhone).toHaveBeenCalledTimes(2);
    const [first, resumed] = vi.mocked(setupAgentPhone).mock.calls.map(([options]) => options);
    expect(resumed!.signal.aborted).toBe(false);
    expect(resumed!.enrollments).toBe(first!.enrollments);
    await vi.waitFor(() => expect(finished(page.container)).toContain("Android phone"));
  });

  it("offers no Try again where the company lets no phone be added", async () => {
    const client = new MockHostClient({ latencyMs: 0 });
    client.mockCompany("limited");
    vi.mocked(setupAgentPhone).mockImplementationOnce(async () => {
      await client.dispatch({
        idempotencyKey: "phone",
        name: "Pixel",
        type: "runner.enrollment.createPhone",
      });
      throw new Error("The Home answered.");
    });
    const page = await mount(null, { client });
    await click(page.container, "Choose the phone");
    await vi.waitFor(() => expect(status(page.container)).toContain("Not allowed by Acme."));
    expect(buttonNames(page.container)).not.toContain("Try again");
  });

  it("Try again continues the dialog's enrollments", async () => {
    vi.mocked(setupAgentPhone).mockResolvedValueOnce({
      issue: { code: "host-unreachable", detail: null },
      outcome: "issue",
      runnerId: null,
    });
    const page = await mount();
    await click(page.container, "Choose the phone");
    expect(status(page.container)).toContain("Setup stopped");
    expect(status(page.container)).toContain("The phone can’t reach My Opensteer.");
    vi.mocked(setupAgentPhone).mockImplementationOnce(() => attached(page.client));
    await click(page.container, "Try again");
    const [first, retried] = vi.mocked(setupAgentPhone).mock.calls.map(([options]) => options);
    expect(first!.enrollments).toBeInstanceOf(AgentPhoneEnrollments);
    expect(retried!.enrollments).toBe(first!.enrollments);
    await vi.waitFor(() => expect(finished(page.container)).toContain("Android phone"));
  });
  it("says whose turn it is, and offers nothing to press while Opensteer works", async () => {
    const opening = Promise.withResolvers<AgentPhoneUsbConnection>();
    vi.mocked(connectAgentPhone).mockImplementation(async (_device, options) => {
      options.onAuthorizePrompt?.();
      return opening.promise;
    });
    const setup = Promise.withResolvers<AgentPhoneSetupResult>();
    vi.mocked(setupAgentPhone).mockReturnValue(setup.promise);
    const page = await mount();
    await click(page.container, "Choose the phone");
    expect(status(page.container)).toBe(
      "On the phoneTap Allow on the phoneUnlock it if the screen is off, then allow USB debugging.",
    );
    expect(buttonNames(page.container)).toEqual(["Close", "Stop setup"]);

    await act(async () => opening.resolve(connection()));
    const { onStep } = vi.mocked(setupAgentPhone).mock.calls[0]![0];
    const phone = { manufacturer: "Google", model: "Pixel 8", release: "15", sdk: 35 };
    await act(async () => onStep({ phone: { ...phone, secureLock: true }, step: "inspect" }));
    expect(status(page.container)).toBe("Checking Pixel 8");
    await act(async () => onStep({ step: "install" }));
    expect(status(page.container)).toBe("Installing Opensteer Screen Control");
    expect(buttonNames(page.container)).toEqual(["Close", "Stop setup"]);
    // The lock advice belongs to the finished phone, not to every step on the way.
    expect(page.container.textContent).not.toContain("PIN");

    await act(async () => setup.resolve(await attached(page.client)));
    await vi.waitFor(() =>
      expect(finished(page.container)).toBe("Android phone’s screen is set up"),
    );
    expect(status(page.container)).toContain("Unlock the phone yourself when agents need it.");
  });

  it("asks before erasing or unpairing, keeps by default, and Stop answers no", async () => {
    const page = await mount();
    await click(page.container, "Choose the phone");
    const options = vi.mocked(setupAgentPhone).mock.calls[0]![0];
    await act(async () => options.onStep({ step: "install" }));

    let removal!: Promise<boolean>;
    await act(async () => {
      removal = options.confirmUninstall();
    });
    expect(status(page.container)).toContain(
      "Your turnRemove the other copy of Opensteer Screen Control?",
    );
    expect(document.activeElement?.textContent).toBe("Keep it");
    await click(page.container, "Keep it");
    await expect(removal).resolves.toBe(false);
    expect(status(page.container)).toBe("Installing Opensteer Screen Control");

    await act(async () => options.onStep({ step: "pair" }));
    let unpair!: Promise<boolean>;
    await act(async () => {
      unpair = options.confirmUnpair({ hostUrl: "https://other.example" });
    });
    expect(status(page.container)).toContain("Move this phone to My Opensteer?");
    expect(status(page.container)).toContain("https://other.example");
    await click(page.container, "Stop setup");
    await expect(unpair).resolves.toBe(false);
    expect(options.signal.aborted).toBe(true);
  });

  it("waits on the person only while a chooser is actually open", async () => {
    vi.mocked(chooseAgentPhone).mockReturnValue(
      Promise.withResolvers<AgentPhoneUsbDevice | null>().promise,
    );
    const browser = await mount();
    await click(browser.container, "Choose the phone");
    expect(status(browser.container)).toBe("Your turnChoose the phone in the list that opened");

    // The desktop picks a lone phone itself; it asks the page only when there are several.
    // One dialog at a time: each is drawn at the end of the document.
    act(() => browser.root.unmount());
    const desktop = await mount({
      chooseUsbDevice: vi.fn(),
      onUsbDeviceChoice: () => () => undefined,
    } as unknown as OpensteerDesktopBridge);
    await click(desktop.container, "Choose the phone");
    expect(status(desktop.container)).toBe("Looking for the phone");
  });

  it("a phone that refused USB debugging asks to be chosen again", async () => {
    vi.mocked(connectAgentPhone).mockResolvedValue({ kind: "unauthorized" });
    const page = await mount();
    await click(page.container, "Choose the phone");
    expect(setupAgentPhone).not.toHaveBeenCalled();
    expect(status(page.container)).toContain("The phone didn’t allow USB debugging");
    expect(buttonNames(page.container)).toContain("Choose the phone");
  });

  it("gives honest reachability advice without pointing to Account settings when remote-access-off", async () => {
    vi.mocked(setupAgentPhone).mockResolvedValueOnce({
      issue: { code: "remote-access-off", detail: null },
      outcome: "issue",
      runnerId: null,
    });
    const page = await mount();
    expect(page.container.textContent).not.toContain("Account settings");
    await click(page.container, "Choose the phone");
    await vi.waitFor(() => expect(status(page.container)).toContain("Setup stopped"));
    expect(status(page.container)).toContain("awake and online");
    expect(page.container.textContent).not.toContain("Account settings");
    expect(buttonNames(page.container)).toContain("Try again");
  });
});
