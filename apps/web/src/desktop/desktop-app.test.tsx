// @vitest-environment happy-dom

import { cantOpenWords, CloudComputerClient } from "@opensteer/client/computers";
import { CloudComputerIdSchema } from "@opensteer/control-plane-protocol";
import { createId } from "@opensteer/core";
import {
  MockCloudComputerAccount,
  mockCloudComputerAddress,
  mockCloudComputerId,
  mockMainComputerStatus,
  mockCloudComputerDeploymentId,
  type MockCloudComputerScene,
} from "@opensteer/client/mock";
import {
  DeploymentAccessSnapshotSchema,
  DesktopDeploymentSummarySchema,
  DesktopPersonalDeploymentStatusSchema,
  desktopRefusal,
  type DeploymentAccessSnapshot,
  type DesktopPersonalDeploymentStatus,
  type DeploymentAccessDeployment,
  type OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import { deploymentStatusFromPersonalStack } from "@opensteer/protocol/deployment-status";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
// Preload the lazy app bundle outside per-test timeouts so fake-timer gate checks run immediately.
import "../app.js";
import { keepWindowStill, showWindow } from "./still-window.js";
import { entryGate } from "../components/places/main-computer-entry.js";
import {
  DesktopApp,
  chooserNotice,
  desktopAccessPresentationFromSnapshot,
  placeAwaitingSignIn,
} from "./desktop-app.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("keeps confirmation fenced while exposing its failure, retry and leave", async () => {
  const selected = accessDeployment("needs-sign-in");
  const access = snapshot({ deployments: [selected], selectedDeploymentId: selected.id });
  const retryGate = Promise.withResolvers<void>();
  const retryDeviceConnection = vi.fn(async () => retryGate.promise);
  const leaveDeployment = vi.fn(async () => undefined);
  const setUpDevice = vi.fn();
  const bridge = {
    retryDeviceConnection,
    leaveDeployment,
    setUpDevice,
    checkDeployments: async () => undefined,
    getDeploymentAccessSnapshot: async () => access,
    getLocalExecutionStatus: async () => ({
      deploymentId: selected.id,
      runner: {
        state: "failed",
        detail: "Home is offline; runner route refused the connection.",
        enrolled: true,
        runnerId: createId("runner"),
        environmentId: null,
      },
      membership: {
        state: "active",
        sessionState: "confirming",
        runnerId: createId("runner"),
        generation: 3,
      },
    }),
    onHostWebSocketEvent: () => () => undefined,
    onDeploymentAccessSnapshotChanged: () => () => undefined,
    onNotificationActivated: () => () => undefined,
    onLocalExecutionStatusChanged: () => () => undefined,
  } as unknown as OpensteerDesktopBridge;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<DesktopApp bridge={bridge} />));
    await vi.waitFor(() => expect(container.textContent).toContain("Home is offline"));
    const click = async (label: string) => {
      const button = [...container.querySelectorAll("button")].find(
        (item) => item.textContent?.trim() === label,
      );
      expect(button, label).toBeDefined();
      await act(async () => button!.click());
    };
    await click("Try again");
    expect(retryDeviceConnection).toHaveBeenCalledWith({ deploymentId: selected.id });
    await click("Leave this Opensteer");
    expect(leaveDeployment).toHaveBeenCalledWith({ deploymentId: selected.id });
    await act(async () => retryGate.resolve());
    // The account's one Opensteer: there is no other to choose instead.
    expect(container.textContent).not.toContain("Choose which Opensteer to open");
    expect(setUpDevice).not.toHaveBeenCalled();
  } finally {
    retryGate.resolve();
    await act(async () => root.unmount());
    container.remove();
  }
});

it("lets a connecting place go back and shows cancellation failures", async () => {
  const cancel = vi.fn(async () => {
    throw new Error("The connection could not be cancelled.");
  });
  const connecting = accessDeployment("connecting");
  const access = snapshot({
    deployments: [connecting],
    selectedDeploymentId: connecting.id,
  });
  const bridge = {
    cancel,
    getDeploymentAccessSnapshot: async () => access,
    onHostWebSocketEvent: () => () => undefined,
    onDeploymentAccessSnapshotChanged: () => () => undefined,
    onNotificationActivated: () => () => undefined,
    getLocalExecutionStatus: async () => {
      throw new Error("No local execution in this test.");
    },
    onLocalExecutionStatusChanged: () => () => undefined,
  } as unknown as OpensteerDesktopBridge;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  await act(async () => root.render(<DesktopApp bridge={bridge} />));
  await vi.waitFor(() => {
    expect(container.textContent).toContain("Back");
  });

  const button = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === "Back",
  );
  expect(button).toBeDefined();
  await act(async () => button?.click());

  expect(cancel).toHaveBeenCalledOnce();
  // The failure is said in the app's words, never the exception's own text.
  await vi.waitFor(() => {
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "That didn’t work. Try again.",
    );
  });
  expect(container.textContent).not.toContain("The connection could not be cancelled.");

  await act(async () => root.unmount());
  container.remove();
});

it("carries setup from creating this computer straight into the app it opens", async () => {
  let access = snapshot({
    account: { available: false, status: "signed-out" },
    personalSetup: personalStatus({
      canStart: true,
      deploymentId: null,
      name: "Studio Mac",
      state: "stopped",
      step: null,
    }),
  });
  const listeners = new Set<(next: DeploymentAccessSnapshot) => void>();
  const emit = (next: DeploymentAccessSnapshot) => {
    access = next;
    for (const listener of listeners) listener(next);
  };
  const createPersonalDeployment = vi.fn(async () => undefined);
  const bridge = {
    createPersonalDeployment,
    getDeploymentAccessSnapshot: async () => access,
    onHostWebSocketEvent: () => () => undefined,
    onDeploymentAccessSnapshotChanged: (listener: (next: DeploymentAccessSnapshot) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onNotificationActivated: () => () => undefined,
    getLocalExecutionStatus: async () => {
      throw new Error("No local execution in this test.");
    },
    onLocalExecutionStatusChanged: () => () => undefined,
  } as unknown as OpensteerDesktopBridge;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<DesktopApp bridge={bridge} />));
  await vi.waitFor(() => expect(container.textContent).toContain("Welcome to Opensteer"));

  // Setup asks nothing before it starts: the computer keeps its own name, renamed later in Devices.
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((candidate) =>
      candidate.textContent?.startsWith(label),
    )!;
  await act(async () => button("Start Opensteer on this").click());
  expect(createPersonalDeployment).toHaveBeenCalledExactlyOnceWith({});

  // What the supervisor sends: the Deployment's id from the first step, long
  // before the list has it, and then listed before it attaches. Neither may
  // bring back the screens from before setup began.
  const personalId = createId("deployment");
  const steps = [
    { deployments: [], step: "checking-computer" as const },
    { deployments: [], step: "starting-host" as const },
    {
      deployments: [{ ...accessDeployment("idle"), ...personalSummary(personalId) }],
      step: "preparing-agent-home" as const,
    },
  ];
  for (const [index, { deployments, step }] of steps.entries()) {
    await act(async () =>
      emit(
        snapshot({
          account: { available: false, status: "signed-out" },
          deployments,
          personalSetup: personalStatus({ deploymentId: personalId, name: "Workshop", step }),
          revision: index + 2,
          selectedDeploymentId: deployments.length ? personalId : null,
        }),
      ),
    );
    await vi.waitFor(() => expect(container.textContent).toContain("Setting up Opensteer"));
    expect(container.textContent).toContain("Workshop");
    expect(container.textContent).not.toContain("Welcome to Opensteer");
    expect(container.textContent).not.toContain("Open Opensteer");
  }

  // Ready, and the app is still attaching: setup's own frame stays up rather
  // than a separate loading screen.
  await act(async () =>
    emit(
      snapshot({
        account: { available: false, status: "signed-out" },
        deployments: [{ ...accessDeployment("connecting"), ...personalSummary(personalId) }],
        personalSetup: personalStatus({
          deploymentId: personalId,
          name: "Workshop",
          state: "ready",
          step: "ready",
        }),
        revision: 10,
        selectedDeploymentId: personalId,
      }),
    ),
  );
  await vi.waitFor(() =>
    expect(container.textContent).toContain("What can agents use on this computer?"),
  );
  expect(container.textContent).not.toContain("Opening Opensteer…");

  await act(async () => root.unmount());
  container.remove();
});

it("starts this computer's Opensteer from This computer while signed in, and asks for nothing about reaching it", async () => {
  localStorage.clear();
  const personalId = createId("deployment");
  const account = {
    available: true,
    issuer: "https://accounts.opensteer.test",
    status: "signed-in",
    subject: "acct_a",
  } as never;
  let access = snapshot({
    account,
    personalSetup: personalStatus({
      canStart: true,
      deploymentId: null,
      name: "Studio Mac",
      state: "stopped",
      step: null,
    }),
  });
  const listeners = new Set<(next: DeploymentAccessSnapshot) => void>();
  const createPersonalDeployment = vi.fn(async () => undefined);
  const linkPersonal = vi.fn(async () => undefined);
  const bridge = {
    checkDeployments: vi.fn(async () => undefined),
    cloudComputerRead: vi.fn(async () => ({
      ok: false,
      failure: { kind: "unavailable", message: "None in this test." },
    })),
    createPersonalDeployment,
    getDeploymentAccessSnapshot: async () => access,
    linkPersonal,
    onHostWebSocketEvent: () => () => undefined,
    onDeploymentAccessSnapshotChanged: (listener: (next: DeploymentAccessSnapshot) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onNotificationActivated: () => () => undefined,
    getLocalExecutionStatus: async () => {
      throw new Error("No local execution in this test.");
    },
    onLocalExecutionStatusChanged: () => () => undefined,
  } as unknown as OpensteerDesktopBridge;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<DesktopApp bridge={bridge} />));
  // This computer is already the choice: its button starts it.
  const start = await vi.waitFor(() => {
    const found = [...container.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === "Use this computer",
    );
    if (!found) throw new Error(`No Use this computer in ${container.textContent ?? ""}`);
    return found;
  });
  await act(async () => start.click());
  expect(createPersonalDeployment).toHaveBeenCalledTimes(1);
  access = snapshot({
    account,
    deployments: [{ ...accessDeployment("connecting"), ...personalSummary(personalId) }],
    personalSetup: personalStatus({ deploymentId: personalId, name: "Studio Mac", step: "ready" }),
    revision: 5,
    selectedDeploymentId: personalId,
  });
  await act(async () => {
    for (const listener of listeners) listener(access);
  });
  // Desktop main links it and keeps it reachable by itself; the screens ask for neither.
  expect(linkPersonal).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("Remote access");
  expect(localStorage.getItem(`opensteer.setup.remote-access.v1:${personalId}`)).toBeNull();
  await act(async () => root.unmount());
  container.remove();
});

describe("the front door", () => {
  /** The desktop app on a Mac with nothing on it yet, in the given account state. */
  async function door(input: {
    readonly account: DeploymentAccessSnapshot["account"];
    readonly cloud?: MockCloudComputerScene;
  }) {
    localStorage.clear();
    let access = snapshot({
      account: input.account,
      personalSetup: personalStatus({
        canStart: true,
        deploymentId: null,
        name: "Studio Mac",
        state: "stopped",
        step: null,
      }),
    });
    const listeners = new Set<(next: DeploymentAccessSnapshot) => void>();
    const cloud = new MockCloudComputerAccount(input.cloud ?? "none");
    const bridge = {
      cancel: vi.fn(async () => undefined),
      checkDeployments: vi.fn(async () => undefined),
      refreshDirectory: vi.fn(async (): Promise<void> => undefined),
      cloudComputerAct: vi.fn((command: never) => cloud.act(command)),
      cloudComputerRead: vi.fn(() => cloud.read()),
      createPersonalDeployment: vi.fn(async () => undefined),
      getDeploymentAccessSnapshot: async () => access,
      linkPersonal: vi.fn(async () => undefined),
      onHostWebSocketEvent: () => () => undefined,
      onDeploymentAccessSnapshotChanged: (listener: (next: DeploymentAccessSnapshot) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      onNotificationActivated: () => () => undefined,
      getLocalExecutionStatus: async () => {
        throw new Error("No local execution in this test.");
      },
      onLocalExecutionStatusChanged: () => () => undefined,
      openExternalUrl: vi.fn(async () => ({ opened: true })),
      select: vi.fn(async () => undefined),
      signIn: vi.fn(async () => undefined),
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () =>
      root.render(<DesktopApp bridge={bridge as unknown as OpensteerDesktopBridge} />),
    );
    await vi.waitFor(() => expect(container.textContent).not.toContain("Opening Opensteer…"));
    for (let flush = 0; flush < 3; flush += 1) await act(async () => undefined);
    const buttons = () => [...container.querySelectorAll("button")];
    const button = (label: string) => {
      const found = buttons().find((candidate) => candidate.textContent?.startsWith(label));
      if (!found) throw new Error(`No ${label} in ${container.textContent ?? ""}`);
      return found;
    };
    const emit = async (next: DeploymentAccessSnapshot) => {
      access = next;
      await act(async () => {
        for (const listener of listeners) listener(next);
      });
    };
    const close = async () => {
      await act(async () => root.unmount());
      container.remove();
    };
    // "Where should your agents run?": each answer is a radio card, by the title it starts with.
    const choice = (title: string) => {
      const card = [...container.querySelectorAll("label.where-choice")].find((candidate) =>
        candidate.querySelector(".where-choice__title")?.textContent?.startsWith(title),
      );
      if (!card) throw new Error(`No ${title} choice in ${container.textContent ?? ""}`);
      return card.querySelector("input")!;
    };
    const checkout = async () => {
      await act(async () => choice("Cloud Computer").click());
      await act(async () => button("Continue to checkout").click());
    };
    const useThisComputer = async () => {
      await act(async () => choice("This computer").click());
      await act(async () => button("Use this computer").click());
    };
    return { bridge, button, buttons, checkout, choice, close, container, emit, useThisComputer };
  }

  it("leads with signing in, the one way in, and no way around it", async () => {
    const app = await door({ account: { available: true, status: "signed-out" } });
    expect(app.container.textContent).toContain("Welcome to Opensteer");
    expect(app.container.textContent).toContain(
      "Sign in so your phone and other computers can reach your agents.",
    );
    // The only actions are the ways to sign in: two buttons, and a company's own as a quiet link.
    expect(app.buttons().map((candidate) => candidate.textContent)).toEqual([
      "Continue with Apple",
      "Continue with Google",
      "Use your company sign-in",
    ]);
    for (const gone of [
      "Use without an account",
      "Other ways in",
      "Start a separate Opensteer",
      "Start Opensteer on",
      "pairing code",
    ])
      expect(app.container.textContent).not.toContain(gone);
    await act(async () => app.button("Continue with Google").click());
    expect(app.bridge.signIn).toHaveBeenCalledExactlyOnceWith({ provider: "google" });
    expect(app.bridge.createPersonalDeployment).not.toHaveBeenCalled();
    await app.close();
  });

  it("keeps the keyless welcome without pairing codes in a build with no account to sign in to", async () => {
    const app = await door({ account: { available: false, status: "signed-out" } });
    expect(app.container.textContent).toContain("Your AI agent, working on your computer.");
    expect(app.button("Start Opensteer on this")).toBeTruthy();
    expect(app.button("Open a computer by address")).toBeTruthy();
    expect(app.container.textContent).not.toContain("pairing code");
    expect(app.container.textContent).not.toContain("Use without an account");
    await app.close();
  });

  it("offers neither computer while what this computer already keeps can’t be read", async () => {
    const app = await door({
      account: {
        available: true,
        email: "ada@example.test",
        portalOrigin: "https://app.opensteer.example",
        status: "signed-in",
      },
      cloud: "checkout",
    });
    await app.emit(
      snapshot({
        account: {
          available: true,
          email: "ada@example.test",
          portalOrigin: "https://app.opensteer.example",
          status: "signed-in",
        },
        personalSetup: personalStatus({
          canStart: false,
          deploymentId: null,
          issue: {
            code: "directory-invalid",
            component: "desktop",
            detail: "Opensteer couldn’t read its files on this Mac.",
            repairAction: "restore-permissions",
          },
          state: "repair-required",
          step: null,
        }),
        revision: 2,
      }),
    );
    expect(app.container.textContent).toContain("Opensteer on this computer couldn’t be loaded");
    expect(app.container.textContent).toContain("Opensteer couldn’t read its files on this Mac.");
    expect(app.container.textContent).not.toContain("Where should your agents run?");
    expect(app.container.textContent).not.toContain("Cloud Computer");
    await act(async () => app.button("Try again").click());
    expect(app.bridge.checkDeployments).toHaveBeenCalled();
    expect(app.button("Switch account")).toBeTruthy();
    await app.close();
  });

  it("asks where an account with no Opensteer should have it, with the price checkout sells", async () => {
    const app = await door({
      account: {
        available: true,
        email: "ada@example.test",
        portalOrigin: "https://app.opensteer.example",
        status: "signed-in",
      },
      cloud: "checkout",
    });
    await vi.waitFor(() => expect(app.container.textContent).toContain("$20.00 a month"));
    expect(app.container.textContent).toContain("Where should your agents run?");
    expect(app.container.textContent).toContain("Your phone and other computers reach them there.");
    expect(app.container.textContent).toContain("ada@example.test");
    // Free, on this computer, is already chosen; the paid one never is.
    expect(app.choice("This computer").checked).toBe(true);
    expect(app.choice("Cloud Computer").checked).toBe(false);
    expect(app.choice("This computer").closest("label")!.textContent).toContain(
      "FreeRunsWhile this computer is awake",
    );
    expect(app.choice("Cloud Computer").closest("label")!.textContent).toContain(
      "$20.00 a monthRunsAlways on",
    );
    await app.checkout();
    expect(app.bridge.openExternalUrl).toHaveBeenCalledWith({
      url: "https://app.opensteer.example/cloud-computer/checkout",
    });
    await vi.waitFor(() =>
      expect(app.container.textContent).toContain("Finish checkout in your browser"),
    );
    // Back from the browser, the account reports the Cloud Computer it set up for them...
    for (let read = 0; read < 6; read += 1)
      await act(async () => window.dispatchEvent(new Event("focus")));
    // ...and once the account lists it, it opens by itself.
    const cloudHome: DeploymentAccessDeployment = {
      ...accessDeployment("idle"),
      id: mockCloudComputerDeploymentId,
      source: "account",
    };
    await app.emit(
      snapshot({
        account: { available: true, status: "signed-in" },
        deployments: [cloudHome],
        revision: 9,
      }),
    );
    await vi.waitFor(() =>
      expect(app.bridge.select).toHaveBeenCalledWith({ deploymentId: cloudHome.id }),
    );
    await app.close();
  });

  it("lets a person turn back from checkout to both choices, and opens nothing", async () => {
    const app = await door({
      account: {
        available: true,
        portalOrigin: "https://app.opensteer.example",
        status: "signed-in",
      },
    });
    await vi.waitFor(() => expect(app.choice("Cloud Computer")).toBeTruthy());
    await app.checkout();
    await vi.waitFor(() =>
      expect(app.container.textContent).toContain("Finish checkout in your browser"),
    );
    await act(async () => app.button("Choose something else").click());
    expect(app.container.textContent).not.toContain("Finish checkout in your browser");
    expect(app.choice("This computer")).toBeTruthy();
    expect(app.choice("Cloud Computer")).toBeTruthy();
    const reads = app.bridge.cloudComputerRead.mock.calls.length;
    await act(async () => undefined);
    expect(app.bridge.cloudComputerRead.mock.calls.length).toBe(reads);
    expect(app.bridge.select).not.toHaveBeenCalled();
    await app.close();
  });

  it("honors This computer if the browser opens after local setup starts", async () => {
    const app = await door({ account: checkoutOwner("acct_a") });
    try {
      const handoff = Promise.withResolvers<{ opened: boolean }>();
      app.bridge.openExternalUrl.mockReturnValueOnce(handoff.promise);
      await app.checkout();
      await app.useThisComputer();
      expect(app.bridge.createPersonalDeployment).toHaveBeenCalledOnce();
      const reads = app.bridge.cloudComputerRead.mock.calls.length;
      await act(async () => handoff.resolve({ opened: true }));
      expect(app.bridge.cloudComputerRead).toHaveBeenCalledTimes(reads);
      expect(app.container.textContent).not.toContain("Finish checkout in your browser");
      expect(app.bridge.select).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it.each(["resolves", "rejects"])(
    "honors Choose something else when a pending checkout handoff %s",
    async (outcome) => {
      const account = checkoutOwner("acct_a");
      const app = await door({ account });
      try {
        await app.checkout();
        const handoff = Promise.withResolvers<{ opened: boolean }>();
        app.bridge.openExternalUrl.mockReturnValueOnce(handoff.promise);
        await act(async () => app.button("Open checkout again").click());
        expect(app.bridge.openExternalUrl).toHaveBeenCalledTimes(2);
        await act(async () => app.button("Choose something else").click());
        const reads = app.bridge.cloudComputerRead.mock.calls.length;
        await act(async () => {
          if (outcome === "resolves") handoff.resolve({ opened: true });
          else handoff.reject(new Error("Canceled handoff"));
        });
        expect(app.container.textContent).not.toContain("Finish checkout in your browser");
        expect(app.container.textContent).not.toContain("couldn’t open the Opensteer website");
        expect(app.choice("This computer")).toBeTruthy();
        expect(app.bridge.cloudComputerRead).toHaveBeenCalledTimes(reads);
        // A later Account update can still list the Home. It must not open it.
        app.bridge.cloudComputerRead.mockResolvedValue(
          await new MockCloudComputerAccount("ready").read(),
        );
        await act(async () => window.dispatchEvent(new Event("focus")));
        await app.emit(
          snapshot({
            account,
            deployments: [
              { ...accessDeployment("idle"), id: mockCloudComputerDeploymentId, source: "account" },
            ],
            revision: 9,
          }),
        );
        expect(app.bridge.select).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    },
  );

  it("ends following checkout when its account signs out, so the next account sees both choices", async () => {
    vi.useFakeTimers();
    try {
      const accountA = {
        available: true,
        issuer: "https://accounts.opensteer.test",
        portalOrigin: "https://app.opensteer.example",
        status: "signed-in",
        subject: "acct_a",
      } as never;
      const app = await door({ account: accountA });
      await vi.waitFor(() => expect(app.choice("Cloud Computer")).toBeTruthy());
      await app.checkout();
      await vi.waitFor(() =>
        expect(app.container.textContent).toContain("Finish checkout in your browser"),
      );
      // A signs out in this window, and B, whose account has no Opensteer, signs in.
      const personalSetup = personalStatus({
        canStart: true,
        deploymentId: null,
        name: "Studio Mac",
        state: "stopped",
        step: null,
      });
      await app.emit(
        snapshot({
          account: { available: true, status: "signed-out" },
          personalSetup,
          revision: 7,
        }),
      );
      await app.emit(
        snapshot({
          personalSetup,
          account: {
            available: true,
            issuer: "https://accounts.opensteer.test",
            portalOrigin: "https://app.opensteer.example",
            status: "signed-in",
            subject: "acct_b",
          } as never,
          revision: 8,
        }),
      );
      await vi.waitFor(() => expect(app.choice("This computer")).toBeTruthy());
      expect(app.container.textContent).not.toContain("Finish checkout in your browser");
      expect(app.choice("Cloud Computer")).toBeTruthy();
      // Nothing keeps reading for A's checkout.
      const reads = app.bridge.cloudComputerRead.mock.calls.length;
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(app.bridge.cloudComputerRead.mock.calls.length).toBe(reads);
      await app.close();
    } finally {
      vi.useRealTimers();
    }
  });

  const checkoutOwner = (subject: string) => ({
    available: true,
    issuer: "https://accounts.opensteer.test",
    portalOrigin: "https://app.opensteer.example",
    status: "signed-in" as const,
    subject,
  });

  it("refreshes a ready Home once and lets the owner retry a delayed listing", async () => {
    const app = await door({ account: checkoutOwner("acct_a"), cloud: "ready" });
    try {
      expect(app.container.textContent).toContain("Cloud Computer is ready");
      expect(app.bridge.refreshDirectory).toHaveBeenCalledOnce();
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(app.bridge.refreshDirectory).toHaveBeenCalledOnce();
      app.bridge.refreshDirectory.mockRejectedValueOnce(new Error("Offline"));
      await act(async () => app.button("Refresh list").click());
      expect(app.container.textContent).toContain("Couldn’t refresh your Opensteer list");
      await act(async () => app.button("Refresh list").click());
      expect(app.bridge.refreshDirectory).toHaveBeenCalledTimes(3);
      expect(app.container.textContent).not.toContain("Couldn’t refresh your Opensteer list");
      expect(app.bridge.select).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it.each([
    ["waiting", "It’s ready. Opensteer goes on running where it is until you switch, in Devices."],
    ["attention", "The computer didn’t start in time."],
    ["suspended", "Suspended by you."],
  ] as const)("explains a %s Cloud Computer on a new Mac", async (scene, reason) => {
    const app = await door({ account: checkoutOwner("acct_a"), cloud: scene });
    try {
      expect(app.container.textContent).toContain(reason);
      expect(app.container.textContent).not.toContain("Cloud Computer is ready");
      expect(app.container.textContent).not.toContain("Where should your agents run?");
      const reads = app.bridge.cloudComputerRead.mock.calls.length;
      await act(async () => app.button("Check status").click());
      expect(app.bridge.cloudComputerRead).toHaveBeenCalledTimes(reads + 1);
      expect(app.bridge.refreshDirectory).not.toHaveBeenCalled();
      expect(app.bridge.cloudComputerAct).not.toHaveBeenCalled();
      expect(app.bridge.select).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("resumes only when asked and reports any refusal before retry", async () => {
    const app = await door({ account: checkoutOwner("acct_a"), cloud: "suspended" });
    try {
      app.bridge.cloudComputerAct.mockResolvedValueOnce({
        ok: false,
        failure: { kind: "refused", message: "Please try again later." },
      });
      await act(async () => app.button("Resume").click());
      expect(app.container.textContent).toContain("Please try again later.");
      expect(app.bridge.refreshDirectory).not.toHaveBeenCalled();
      await act(async () => app.button("Resume").click());
      expect(app.bridge.cloudComputerAct).toHaveBeenLastCalledWith(
        expect.objectContaining({ action: "resume" }),
      );
      expect(app.container.textContent).toContain("Cloud Computer is ready");
      expect(app.container.textContent).not.toContain("Please try again later.");
      expect(app.bridge.refreshDirectory).toHaveBeenCalledOnce();
      expect(app.bridge.select).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("opens the computer page for an ended gift on a new Mac", async () => {
    const app = await door({ account: checkoutOwner("acct_a"), cloud: "lapsed" });
    try {
      const read = await new MockCloudComputerAccount("lapsed").read();
      if (!read.ok) throw new Error("Expected a lapsed computer");
      app.bridge.cloudComputerRead.mockResolvedValue({
        ok: true,
        data: {
          ...read.data,
          computers: read.data.computers.map((view) => ({
            ...view,
            given: true as const,
            reason: "Opensteer ended this Cloud Computer.",
          })),
        },
      });
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(app.container.textContent).toContain("Opensteer ended this Cloud Computer.");
      expect(app.container.textContent).not.toMatch(/Manage billing|payment|subscription/iu);
      await act(async () => app.button("Open the Opensteer website").click());
      expect(app.bridge.openExternalUrl).toHaveBeenCalledWith({
        url: "https://app.opensteer.example/cloud-computer",
      });
    } finally {
      await app.close();
    }
  });

  it("explains the retention deadline and offers billing recovery on a new Mac", async () => {
    const app = await door({ account: checkoutOwner("acct_a"), cloud: "lapsed" });
    try {
      expect(app.container.textContent).toContain("Unless the payment is fixed");
      await act(async () => app.button("Manage billing").click());
      expect(app.bridge.openExternalUrl).toHaveBeenCalledWith({
        url: "https://app.opensteer.example/cloud-computer/billing",
      });
      expect(app.bridge.cloudComputerAct).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("follows checkout past a stale same-ID Mac and lets the owner retry a failed Open", async () => {
    const account = checkoutOwner("acct_a");
    const app = await door({ account, cloud: "checkout" });
    try {
      await app.checkout();
      app.bridge.cloudComputerRead.mockResolvedValue(
        await new MockCloudComputerAccount("ready").read(),
      );
      await act(async () => window.dispatchEvent(new Event("focus")));
      app.bridge.refreshDirectory.mockClear();
      const row: DeploymentAccessDeployment = {
        ...accessDeployment("idle"),
        id: mockCloudComputerDeploymentId,
        name: "Cloud Home",
        availableActions: ["select"],
        source: "account",
        activeOrigin: mockCloudComputerAddress,
        routes: [{ kind: "direct", origin: mockCloudComputerAddress, selected: true }],
      };
      const mac = { ...row, canonicalOrigin: "http://127.0.0.1:7612" };
      await app.emit(snapshot({ account, deployments: [mac], revision: 8 }));
      await app.emit(snapshot({ account, deployments: [mac], revision: 9 }));
      expect(app.bridge.select).not.toHaveBeenCalled();
      expect(app.bridge.refreshDirectory).toHaveBeenCalledOnce();

      app.bridge.select.mockRejectedValueOnce(new Error("private failure"));
      await app.emit(snapshot({ account, deployments: [row], revision: 10 }));
      expect(app.bridge.select).toHaveBeenCalledExactlyOnceWith({ deploymentId: row.id });
      expect(app.container.textContent).toContain("Couldn’t open your Cloud Computer");
      expect(app.container.textContent).not.toContain("private failure");
      await app.emit(snapshot({ account, deployments: [row], revision: 11 }));
      expect(app.bridge.select).toHaveBeenCalledOnce();
      // One place is never a list: the window names it and offers Open again.
      expect(app.container.querySelector(".place-list")).toBeNull();
      await act(async () => app.button("Open").click());
      expect(app.bridge.select).toHaveBeenCalledTimes(2);
      expect(app.bridge.select).toHaveBeenLastCalledWith({ deploymentId: row.id });
      await app.emit(
        snapshot({ account, deployments: [row], selectedDeploymentId: row.id, revision: 12 }),
      );
      await app.emit(snapshot({ account, deployments: [row], revision: 13 }));
      expect(app.container.textContent).not.toContain("Couldn’t open your Cloud Computer");
      expect(app.bridge.select).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it("drops a late checkout failure after switching accounts", async () => {
    const account = checkoutOwner("acct_a");
    const app = await door({ account, cloud: "checkout" });
    try {
      await app.checkout();
      app.bridge.cloudComputerRead.mockResolvedValue(
        await new MockCloudComputerAccount("ready").read(),
      );
      await act(async () => window.dispatchEvent(new Event("focus")));
      const selected = Promise.withResolvers<undefined>();
      app.bridge.select.mockReturnValueOnce(selected.promise);
      const row = {
        ...accessDeployment("idle"),
        id: mockCloudComputerDeploymentId,
        source: "account" as const,
      };
      await app.emit(snapshot({ account, deployments: [row], revision: 8 }));
      expect(app.bridge.select).toHaveBeenCalledOnce();
      await app.emit(
        snapshot({ account: checkoutOwner("acct_b"), deployments: [row], revision: 9 }),
      );
      await act(async () => selected.reject(new Error("private failure")));
      expect(app.container.textContent).not.toContain("Couldn’t open your Cloud Computer");
      expect(app.bridge.select).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });

  it("waits for a running Home when the directory includes it during checkout", async () => {
    const account = checkoutOwner("acct_a");
    const app = await door({ account, cloud: "checkout" });
    try {
      await app.checkout();
      const suspended = await new MockCloudComputerAccount("suspended").read();
      if (!suspended.ok) throw new Error("Missing account fixture");
      app.bridge.cloudComputerRead.mockResolvedValue({
        ok: true,
        data: {
          ...suspended.data,
          computers: suspended.data.computers.map((view) => ({
            ...view,
            deploymentId: mockCloudComputerDeploymentId,
          })),
        },
      });
      await act(async () => window.dispatchEvent(new Event("focus")));
      await app.emit(
        snapshot({
          account,
          deployments: [
            { ...accessDeployment("idle"), id: mockCloudComputerDeploymentId, source: "account" },
          ],
          revision: 9,
        }),
      );
      expect(app.bridge.select).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("keeps checkout while the same owner signs in again", async () => {
    const account = checkoutOwner("acct_a");
    const app = await door({ account });
    const personalSetup = personalStatus({ canStart: true, state: "stopped", step: null });
    try {
      await app.checkout();
      expect(app.container.textContent).toContain("Finish checkout in your browser");
      await app.emit(
        snapshot({
          account: { available: true, status: "authorizing" },
          personalSetup,
          revision: 7,
        }),
      );
      await app.emit(snapshot({ account: { ...account }, personalSetup, revision: 8 }));
      expect(app.container.textContent).toContain("Finish checkout in your browser");
      expect(app.bridge.openExternalUrl).toHaveBeenCalledOnce();
      expect(app.bridge.select).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("never opens the last checkout's Home on a new account's first snapshot", async () => {
    const app = await door({ account: checkoutOwner("acct_a"), cloud: "checkout" });
    try {
      await app.checkout();
      for (let read = 0; read < 6; read += 1)
        await act(async () => window.dispatchEvent(new Event("focus")));
      expect(app.container.textContent).toContain("Cloud Computer is ready");
      const reads = app.bridge.cloudComputerRead.mock.calls.length;
      app.bridge.cloudComputerRead.mockResolvedValue(
        await new MockCloudComputerAccount("none").read(),
      );
      // The Account publishes its new identity before its directory refresh can replace the list.
      await app.emit(
        snapshot({
          account: checkoutOwner("acct_b"),
          deployments: [
            { ...accessDeployment("idle"), id: mockCloudComputerDeploymentId, source: "account" },
          ],
          revision: 7,
        }),
      );
      expect(app.bridge.select).not.toHaveBeenCalled();
      expect(app.bridge.cloudComputerRead.mock.calls.length).toBeGreaterThan(reads);
      await app.emit(
        snapshot({
          account: checkoutOwner("acct_b"),
          personalSetup: personalStatus({ canStart: true, state: "stopped", step: null }),
          revision: 8,
        }),
      );
      expect(app.container.textContent).not.toContain("Cloud Computer is ready");
      expect(app.choice("Cloud Computer")).toBeTruthy();
    } finally {
      await app.close();
    }
  });

  it("ignores the browser accepting checkout after the owner has signed out", async () => {
    const app = await door({ account: checkoutOwner("acct_a") });
    const browser = Promise.withResolvers<{ opened: boolean }>();
    const personalSetup = personalStatus({ canStart: true, state: "stopped", step: null });
    try {
      app.bridge.openExternalUrl.mockReturnValueOnce(browser.promise);
      await app.checkout();
      expect(app.bridge.openExternalUrl).toHaveBeenCalledOnce();
      await app.emit(snapshot({ personalSetup, revision: 7 }));
      await app.emit(snapshot({ account: checkoutOwner("acct_b"), personalSetup, revision: 8 }));
      expect(app.choice("Cloud Computer")).toBeTruthy();
      const reads = app.bridge.cloudComputerRead.mock.calls.length;
      await act(async () => browser.resolve({ opened: true }));
      expect(app.container.textContent).not.toContain("Finish checkout in your browser");
      expect(app.bridge.cloudComputerRead).toHaveBeenCalledTimes(reads);
      expect(app.bridge.select).not.toHaveBeenCalled();
    } finally {
      browser.resolve({ opened: true });
      await app.close();
    }
  });

  it("waits on nothing when the system browser refuses the address", async () => {
    const app = await door({
      account: {
        available: true,
        portalOrigin: "https://app.opensteer.example",
        status: "signed-in",
      },
    });
    app.bridge.openExternalUrl.mockRejectedValueOnce(new Error("External links must use HTTPS"));
    await vi.waitFor(() => expect(app.choice("Cloud Computer")).toBeTruthy());
    await app.checkout();
    await vi.waitFor(() =>
      expect(app.container.textContent).toContain(
        "Your browser couldn’t open the Opensteer website. Try again.",
      ),
    );
    expect(app.container.textContent).not.toContain("Finish checkout in your browser");
    expect(app.choice("This computer")).toBeTruthy();
    await app.close();
  });

  it("offers no Cloud Computer to buy while checkout sells none", async () => {
    const app = await door({
      account: {
        available: true,
        portalOrigin: "https://app.opensteer.example",
        status: "signed-in",
      },
      cloud: "not-for-sale",
    });
    await vi.waitFor(() =>
      expect(app.choice("Cloud Computer").closest("label")!.textContent).toContain(
        "Not available yet",
      ),
    );
    expect(app.choice("Cloud Computer").disabled).toBe(true);
    expect(app.container.textContent).not.toContain("$20.00");
    await app.close();
  });

  it("lets the person check the cloud offer again when the Account could not be reached", async () => {
    const app = await door({ account: checkoutOwner("acct_a"), cloud: "unreachable" });
    try {
      expect(app.container.textContent).toContain("We couldn’t reach Opensteer");
      expect(app.container.textContent).not.toContain("Not available yet");
      expect(app.choice("This computer").checked).toBe(true);
      expect(app.choice("Cloud Computer").disabled).toBe(true);
      app.bridge.cloudComputerRead.mockResolvedValue(
        await new MockCloudComputerAccount("none").read(),
      );
      await act(async () => app.button("Try again").click());
      expect(app.choice("Cloud Computer").disabled).toBe(false);
      expect(app.choice("Cloud Computer").checked).toBe(false);
      expect(app.container.textContent).toContain("$20.00 a month");
      expect(app.bridge.openExternalUrl).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("keeps the checkout wait on screen when the Account stops answering", async () => {
    const app = await door({ account: checkoutOwner("acct_a") });
    try {
      await app.checkout();
      app.bridge.cloudComputerRead.mockResolvedValueOnce(
        await new MockCloudComputerAccount("unreachable").read(),
      );
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(app.container.textContent).not.toContain("Where should your agents run?");
      expect(app.container.textContent).toContain("We couldn’t reach Opensteer");
      expect(app.bridge.openExternalUrl).toHaveBeenCalledOnce();
      await act(async () => app.button("Try again").click());
      expect(app.container.textContent).toContain("Finish checkout in your browser");
      expect(app.bridge.openExternalUrl).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });

  it("offers the other computer first when the person turns back from checkout", async () => {
    const app = await door({ account: checkoutOwner("acct_a") });
    try {
      await app.checkout();
      await act(async () => app.button("Choose something else").click());
      expect(app.choice("This computer").checked).toBe(true);
      expect(app.choice("Cloud Computer").checked).toBe(false);
      expect(app.bridge.createPersonalDeployment).not.toHaveBeenCalled();
      await act(async () => app.button("Use this computer").click());
      expect(app.bridge.createPersonalDeployment).toHaveBeenCalledOnce();
      expect(app.bridge.openExternalUrl).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });
});

it("opens this computer's Host only once main has attached it", async () => {
  const personalId = createId("deployment");
  const restarting = {
    canStart: true,
    issue: {
      code: "host-unavailable" as const,
      component: "host" as const,
      detail: "Restarting Host in 2 seconds.",
      repairAction: "restart-opensteer" as const,
    },
  };
  const local = (
    status: DeploymentAccessDeployment["status"],
    attachmentKey: string,
    state: DesktopPersonalDeploymentStatus["state"],
    revision: number,
  ) =>
    snapshot({
      deployments: [{ ...accessDeployment(status), ...personalSummary(personalId), attachmentKey }],
      personalSetup: personalStatus({
        deploymentId: personalId,
        state,
        step: null,
        ...(state === "degraded" ? restarting : {}),
      }),
      revision,
      selectedDeploymentId: personalId,
    });
  let access = local("idle", "loopback", "starting", 1);
  const listeners = new Set<(next: DeploymentAccessSnapshot) => void>();
  const retry = vi.fn(async () => undefined);
  const cancel = vi.fn(async () => undefined);
  // The place list's own badge read (attention) is not the window's connection.
  const placeListReads = ["/v1/rpc/attention.get"];
  // The window opens its Host by attaching its socket, then reading over HTTP: both count.
  const hostRequests: string[] = [];
  const bridge = {
    cancel,
    cancelHostRequest: async () => undefined,
    checkDeployments: async () => undefined,
    retry,
    getDeploymentAccessSnapshot: async () => access,
    openHostWebSocket: async (input: { path: string; expectedDeploymentId: string }) => {
      hostRequests.push(`/host/${input.expectedDeploymentId}${input.path}`);
      return new Promise<never>(() => undefined);
    },
    onHostWebSocketEvent: () => () => undefined,
    onDeploymentAccessSnapshotChanged: (listener: (next: DeploymentAccessSnapshot) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onNotificationActivated: () => () => undefined,
    onLocalExecutionStatusChanged: () => () => undefined,
  } as unknown as OpensteerDesktopBridge;
  const emit = async (next: DeploymentAccessSnapshot) => {
    access = next;
    await act(async () => {
      for (const listener of listeners) listener(next);
    });
  };
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    const path = url.startsWith("app://opensteer/host/") ? new URL(url).pathname : null;
    if (path && !placeListReads.some((read) => path.endsWith(read))) hostRequests.push(path);
    return new Promise<Response>(() => undefined);
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<DesktopApp bridge={bridge} />));
    await vi.waitFor(() => expect(container.textContent).toContain("Starting Opensteer"));

    // The Host came up and main is attaching it: nothing here is the window's to open yet.
    await emit(local("idle", "owner", "ready", 2));
    await emit(local("connecting", "owner", "ready", 3));
    expect(hostRequests).toEqual([]);

    await emit(local("connected", "owner", "ready", 4));
    await vi.waitFor(() => expect(hostRequests.length).toBeGreaterThan(0));
    expect(hostRequests.every((path) => path.startsWith(`/host/${personalId}/`))).toBe(true);

    // The Host restarts and comes back as the same identity: still main's to attach first.
    const beforeRestart = hostRequests.length;
    await emit(local("connecting", "loopback", "degraded", 5));
    // The restart says what it is doing and can be tried again by hand.
    expect(container.textContent).toContain("Restarting Host in 2 seconds.");
    const tryAgain = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Try again",
    );
    await act(async () => tryAgain!.click());
    expect(retry).toHaveBeenCalledOnce();
    // Back stops waiting; a row main no longer holds goes back to the places.
    const back = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Back",
    );
    await act(async () => back!.click());
    expect(cancel).toHaveBeenCalledOnce();
    await emit(local("idle", "loopback", "degraded", 6));
    expect(container.textContent).not.toContain("Restarting Host in 2 seconds.");
    await emit(local("connecting", "owner", "degraded", 7));
    await emit(local("connecting", "owner", "ready", 8));
    expect(hostRequests.length).toBe(beforeRestart);
    await emit(local("connected", "owner", "ready", 9));
    await vi.waitFor(() => expect(hostRequests.length).toBeGreaterThan(beforeRestart));
  } finally {
    await act(async () => root.unmount());
    container.remove();
    fetch.mockRestore();
  }
});

it("keeps a verified local owner client connecting while the browser reports offline, unlike a remote place", async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  const onLineDescriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, "onLine");
  Object.defineProperty(Navigator.prototype, "onLine", { configurable: true, get: () => false });

  const localId = createId("deployment");
  const remoteId = createId("deployment");
  const placeListReads = ["/v1/rpc/attention.get"];
  const hostRequests: string[] = [];
  const makeBridge = (access: DeploymentAccessSnapshot) =>
    ({
      cancel: async () => undefined,
      cancelHostRequest: async () => undefined,
      checkDeployments: async () => undefined,
      retry: async () => undefined,
      getDeploymentAccessSnapshot: async () => access,
      getLocalExecutionStatus: async ({ deploymentId }: { readonly deploymentId: string }) => ({
        deploymentId,
        runner: { enrolled: false, runnerId: null },
      }),
      openHostWebSocket: async (input: { path: string; expectedDeploymentId: string }) => {
        hostRequests.push(`/host/${input.expectedDeploymentId}${input.path}`);
        return new Promise<never>(() => undefined);
      },
      onHostWebSocketEvent: () => () => undefined,
      onDeploymentAccessSnapshotChanged: () => () => undefined,
      onNotificationActivated: () => () => undefined,
      onLocalExecutionStatusChanged: () => () => undefined,
    }) as unknown as OpensteerDesktopBridge;

  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    const path = url.startsWith("app://opensteer/host/") ? new URL(url).pathname : null;
    if (path && !placeListReads.some((read) => path.endsWith(read))) hostRequests.push(path);
    return new Promise<Response>(() => undefined);
  });

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    // Verified local owner route ignores navigator.onLine === false and external offline events,
    // and stays honestly connecting past the 5 s hold. Signed out, there is no other way to offer.
    const localAccess = snapshot({
      deployments: [
        {
          ...accessDeployment("connected"),
          ...personalSummary(localId),
          access: "owner",
          attachmentKey: "owner",
        },
      ],
      personalSetup: personalStatus({ deploymentId: localId, state: "ready", step: null }),
      revision: 1,
      selectedDeploymentId: localId,
    });
    await act(async () => {
      root.render(<DesktopApp bridge={makeBridge(localAccess)} />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(hostRequests.some((path) => path.startsWith(`/host/${localId}/`))).toBe(true);
    await act(async () => {
      window.dispatchEvent(new Event("offline"));
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(container.textContent).toContain("Connecting to Workshop…");
    expect(container.textContent).toContain(
      "Opensteer on this computer is taking longer than usual to respond.",
    );
    expect(container.textContent).not.toContain("You're offline");
    expect([...container.querySelectorAll("button")].map((b) => b.textContent)).toEqual([]);

    // Remote Connect place respects navigator.onLine === false as an offline hint: it still
    // probes in the foreground in case the browser signal is stale, while showing offline
    // after the 5 s hold and omitting Try again.
    await act(async () => root.unmount());
    hostRequests.length = 0;
    const remoteRoot = createRoot(container);
    try {
      const remoteAccess = snapshot({
        deployments: [
          {
            ...accessDeployment("connected"),
            id: remoteId,
            access: "connect",
            attachmentKey: "connect",
            onThisComputer: false,
          },
        ],
        revision: 1,
        selectedDeploymentId: remoteId,
      });
      await act(async () => {
        remoteRoot.render(<DesktopApp bridge={makeBridge(remoteAccess)} />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(container.textContent).toContain("Connecting to Server…");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(hostRequests.some((path) => path.startsWith(`/host/${remoteId}/`))).toBe(true);
      expect(container.textContent).toContain("You're offline");
      expect([...container.querySelectorAll("button")].map((b) => b.textContent)).toEqual([]);
    } finally {
      await act(async () => remoteRoot.unmount());
    }

    // Signed in, the computer unreachable: signing out is offered here. The Account page is behind this screen.
    const onlyRoot = createRoot(container);
    try {
      const onlyAccess = snapshot({
        account: { available: true, email: "alex@example.com", status: "signed-in" },
        deployments: [
          {
            ...accessDeployment("connected"),
            id: remoteId,
            access: "connect",
            attachmentKey: "connect",
            onThisComputer: false,
          },
        ],
        revision: 1,
        selectedDeploymentId: remoteId,
      });
      await act(async () => {
        onlyRoot.render(<DesktopApp bridge={makeBridge(onlyAccess)} />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(container.textContent).toContain("You're offline");
      const signOut = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Sign out…",
      );
      expect(signOut).toBeDefined();
      await act(async () => signOut?.click());
      expect(document.body.textContent).toContain("Sign out of Opensteer?");
      expect(document.body.textContent).toContain("You’re signed in as alex@example.com.");
    } finally {
      await act(async () => onlyRoot.unmount());
    }
  } finally {
    container.remove();
    fetch.mockRestore();
    if (onLineDescriptor) Object.defineProperty(Navigator.prototype, "onLine", onLineDescriptor);
    vi.useRealTimers();
  }
});

it.each([
  ["listed", () => ({ deployments: [{ ...accessDeployment("idle"), computer: "Studio" }] })],
  [
    "listed but unavailable",
    () => ({
      deployments: [],
      unavailable: [
        {
          deploymentId: createId("deployment"),
          computer: "Studio",
          name: "Its first computer",
          reason: "host-too-old" as const,
        },
      ],
    }),
  ],
])("offers no separate Opensteer when the person already has one %s", async (_, rows) => {
  const access = snapshot({
    ...rows(),
    personalSetup: personalStatus({ canStart: true, state: "stopped", step: null }),
  });
  const createPersonalDeployment = vi.fn(async () => undefined);
  const bridge = {
    checkDeployments: async () => undefined,
    createPersonalDeployment,
    getDeploymentAccessSnapshot: async () => access,
    onHostWebSocketEvent: () => () => undefined,
    onDeploymentAccessSnapshotChanged: () => () => undefined,
    onNotificationActivated: () => () => undefined,
    onLocalExecutionStatusChanged: () => () => undefined,
  } as unknown as OpensteerDesktopBridge;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (label: string) =>
    [...document.querySelectorAll("button")].find((candidate) =>
      candidate.textContent?.startsWith(label),
    );
  try {
    await act(async () => root.render(<DesktopApp bridge={bridge} />));
    await vi.waitFor(() => expect(container.textContent).toContain("Studio"));
    expect(button("Start Opensteer on")).toBeUndefined();
    expect(button("Start a separate Opensteer")).toBeUndefined();

    // One account has one Opensteer: no way to start another one here.
    expect(button("Other ways in")).toBeUndefined();
    expect(container.textContent).not.toContain("separate Opensteer");
    expect(createPersonalDeployment).not.toHaveBeenCalled();

    // A list that couldn't be read may hold one too: nothing offers Start until it's read.
    await act(async () => root.unmount());
    const failed = snapshot({
      ...access,
      directoryFailure: { code: "directory-unavailable", detail: "Offline.", retryable: true },
    });
    const again = createRoot(container);
    await act(async () =>
      again.render(
        <DesktopApp bridge={{ ...bridge, getDeploymentAccessSnapshot: async () => failed }} />,
      ),
    );
    await vi.waitFor(() => expect(container.textContent).toContain("Studio"));
    expect(button("Start")).toBeUndefined();
    await act(async () => again.unmount());
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("gives a computer whose saved sign-in can't be read a way to try again", async () => {
  const joined: DeploymentAccessDeployment = {
    ...accessDeployment("idle"),
    name: "Studio",
    source: "account",
  };
  const access = snapshot({ deployments: [joined] });
  const unread = {
    ...access,
    account: { ...access.account, available: false, status: "error" as const },
  };
  const signIn = vi.fn(async () => undefined);
  const nothing = async () => undefined;
  const bridge = { cancel: nothing, checkDeployments: nothing, select: nothing, signIn };

  // Failure mode: "Sign in again to keep using Studio", with nothing to press.
  const notice = chooserNotice(placeAwaitingSignIn(unread), unread, bridge);
  expect(notice?.title).toBe("Couldn’t read your sign-in");
  expect(notice?.action?.label).toBe("Try again");
  await notice?.action?.run();
  expect(signIn).toHaveBeenCalledOnce();

  // This computer's own Opensteer needs no sign-in, so nothing stands in front of opening it.
  const own = { ...accessDeployment("idle"), source: "this-device" as const };
  expect(chooserNotice(own, unread, bridge)).toBeNull();
});

it("never tells the person to wake this Mac when the Cloud Computer Opensteer moved to is silent", () => {
  // The place still has the name of the Mac it began on.
  const place: DeploymentAccessDeployment = {
    ...accessDeployment("offline"),
    name: "Studio Mac",
    source: "account",
    statusInfo: { reason: "Studio Mac is asleep. Wake it up.", status: "offline" },
  };
  const nothing = async () => undefined;
  const bridge = { cancel: nothing, checkDeployments: nothing, select: nothing, signIn: nothing };
  const silent = (kind: "cloud" | "computer") =>
    chooserNotice(
      place,
      snapshot({
        account: { available: true, email: "a@example.test", status: "signed-in" } as never,
        mainComputer: {
          accountKnown: true,
          elsewhere: { deploymentId: place.id, kind, name: "Studio Mac" },
          here: "none",
          hereName: null,
          online: true,
        } as never,
      }),
      bridge,
    );
  expect(silent("cloud")?.title).toBe("Your Cloud Computer isn’t responding");
  expect(`${silent("cloud")?.title} ${silent("cloud")?.body}`).not.toMatch(/Studio Mac|wake/iu);
  expect(silent("computer")?.title).toBe("Studio Mac is asleep");
});

it("asks a Mac that joined an Opensteer to sign in again, then reopens that one", async () => {
  const joined: DeploymentAccessDeployment = {
    ...accessDeployment("idle"),
    name: "Studio",
    source: "account",
  };
  const access = snapshot({ deployments: [joined] });
  const calls: string[] = [];
  const bridge = {
    cancel: async () => undefined,
    checkDeployments: async () => undefined,
    select: async ({ deploymentId }: { deploymentId: string }) => {
      calls.push(`select ${deploymentId}`);
    },
    signIn: async () => {
      calls.push("sign in");
    },
  };

  const notice = chooserNotice(placeAwaitingSignIn(access), access, bridge);
  expect(notice?.title).toBe("Sign in again to keep using Studio");
  await notice?.action?.run();
  expect(calls).toEqual([`select ${joined.id}`, "sign in"]);

  // While the browser sign-in is out, there is always a way to stop waiting.
  const authorizing = {
    ...access,
    account: { ...access.account, status: "authorizing" as const },
  };
  expect(chooserNotice(placeAwaitingSignIn(authorizing), authorizing, bridge)?.action?.label).toBe(
    "Cancel",
  );

  // Signed in, or with another place already on screen, there is nothing to reopen.
  expect(placeAwaitingSignIn({ ...access, selectedDeploymentId: joined.id })).toBeUndefined();
  expect(
    placeAwaitingSignIn({ ...access, account: { ...access.account, status: "signed-in" } }),
  ).toBeUndefined();
});

function personalSummary(id: string) {
  return DesktopDeploymentSummarySchema.parse({
    ...deployment,
    activeOrigin: "http://127.0.0.1:45000",
    canonicalOrigin: "http://127.0.0.1:45000",
    id,
    kind: "personal",
    name: "Workshop",
    onThisComputer: true,
    routes: [{ kind: "canonical", origin: "http://127.0.0.1:45000", selected: true }],
  });
}

function personalStatus(
  overrides: Partial<DesktopPersonalDeploymentStatus> = {},
): DesktopPersonalDeploymentStatus {
  return DesktopPersonalDeploymentStatusSchema.parse({
    canStart: false,
    components: {
      browser: { state: "stopped", version: null },
      host: { state: "starting", version: null },
      messaging: { state: "stopped", version: null },
      postgresql: { state: "ready", version: "18" },
      runner: { state: "stopped", version: null },
    },
    deploymentId: null,
    environmentId: null,
    issue: null,
    schemaVersion: 1,
    state: "starting",
    step: "checking-computer",
    ...overrides,
  });
}

const deployment = DesktopDeploymentSummarySchema.parse({
  activeOrigin: "https://server.example.test",
  canonicalOrigin: "https://server.example.test",
  id: createId("deployment"),
  kind: "personal",
  lastUsedAt: "2026-08-20T10:00:00.000Z",
  name: "Server",
  onThisComputer: false,
  access: "native",
  routes: [{ kind: "canonical", origin: "https://server.example.test", selected: true }],
});

function snapshot(overrides: Partial<DeploymentAccessSnapshot> = {}): DeploymentAccessSnapshot {
  return DeploymentAccessSnapshotSchema.parse({
    account: { available: true, status: "signed-out" },
    deployments: [],
    personalAccountLink: {
      account: null,
      deploymentId: null,
      displayName: null,
      status: "unavailable",
      unlinkStep: null,
    },
    personalSetup: null,
    revision: 1,
    selectedDeploymentId: null,
    ...overrides,
  });
}

describe("Desktop snapshot presentation", () => {
  it("maps fresh, picker, authorization, blocked, and ready snapshots without orchestration", () => {
    // With nothing open, the list of places (or, when there are none, the
    // welcome that shows in its place) is where a person starts.
    expect(desktopAccessPresentationFromSnapshot(snapshot())).toBe("picker");
    // A setup that failed before its Deployment was listed keeps its own
    // screen, with its reason and Try again; Welcome could not retry it.
    const unlisted = personalStatus({
      canStart: true,
      deploymentId: createId("deployment"),
      issue: {
        code: "database-unavailable",
        component: "postgresql",
        detail: "Another app is using port 5432. Quit it, then try again.",
        repairAction: "restart-opensteer",
      },
      state: "repair-required",
      step: null,
    });
    expect(desktopAccessPresentationFromSnapshot(snapshot({ personalSetup: unlisted }))).toBe(
      "personal",
    );
    // Once listed, the list's own retry and cancel apply, as for any place.
    expect(
      desktopAccessPresentationFromSnapshot(
        snapshot({
          deployments: [{ ...accessDeployment("idle"), id: unlisted.deploymentId! }],
          personalSetup: unlisted,
          selectedDeploymentId: unlisted.deploymentId!,
        }),
      ),
    ).toBe("picker");
    expect(
      desktopAccessPresentationFromSnapshot(
        snapshot({
          account: { available: true, status: "signed-in" },
        }),
      ),
    ).toBe("picker");
    expect(
      desktopAccessPresentationFromSnapshot(
        snapshot({
          deployments: [accessDeployment("connected")],
        }),
      ),
    ).toBe("picker");
    expect(
      desktopAccessPresentationFromSnapshot(
        snapshot({
          deployments: [accessDeployment("needs-sign-in")],
          selectedDeploymentId: deployment.id,
        }),
      ),
    ).toBe("verified");
    // Waiting on this Host's own browser sign-in belongs on the screen that
    // says so and offers a way out, never on the bare connecting spinner.
    expect(
      desktopAccessPresentationFromSnapshot(
        snapshot({
          deployments: [accessDeployment("authorizing")],
          selectedDeploymentId: deployment.id,
        }),
      ),
    ).toBe("verified");
    expect(
      desktopAccessPresentationFromSnapshot(
        snapshot({
          deployments: [accessDeployment("connecting")],
          selectedDeploymentId: deployment.id,
        }),
      ),
    ).toBe("waiting");
    expect(
      desktopAccessPresentationFromSnapshot(
        snapshot({
          deployments: [accessDeployment("offline")],
          selectedDeploymentId: deployment.id,
        }),
      ),
    ).toBe("blocked");
    // A cancelled attachment leaves the selected row idle, and the Directory is
    // where a person picks up again — never a spinner with nothing behind it.
    expect(
      desktopAccessPresentationFromSnapshot(
        snapshot({
          deployments: [accessDeployment("idle")],
          selectedDeploymentId: deployment.id,
        }),
      ),
    ).toBe("picker");
    expect(
      desktopAccessPresentationFromSnapshot(
        snapshot({
          deployments: [accessDeployment("needs-remote-access")],
          selectedDeploymentId: deployment.id,
        }),
      ),
    ).toBe("picker");
    expect(
      desktopAccessPresentationFromSnapshot(
        snapshot({
          deployments: [accessDeployment("connected")],
          selectedDeploymentId: deployment.id,
        }),
      ),
    ).toBe("ready");
    // An Account place whose sign-in ended waits in the list for that sign-in,
    // never on a server's own sign-in page it could not satisfy.
    expect(
      desktopAccessPresentationFromSnapshot(
        snapshot({
          account: { available: true, status: "error" },
          deployments: [{ ...accessDeployment("needs-sign-in"), source: "account" }],
          selectedDeploymentId: deployment.id,
        }),
      ),
    ).toBe("picker");
  });
});

/**
 * Only states the real attachment observer can publish. A row waiting to sign
 * in always carries the retryable failure the supervisor attaches to it, and a
 * row this Desktop is not attached to is `idle` with nothing wrong.
 */
function accessDeployment(
  status: DeploymentAccessDeployment["status"],
): DeploymentAccessDeployment {
  const summary = deployment;
  const failure =
    status === "needs-sign-in"
      ? {
          code: "host-sign-in-required" as const,
          detail: "Sign in to this Opensteer to continue.",
          retryable: true,
        }
      : status === "offline"
        ? {
            code: "host-access-blocked" as const,
            detail: "This connection was refused.",
            retryable: false,
          }
        : null;
  return {
    ...summary,
    availableActions:
      status === "connecting"
        ? ["cancel"]
        : status === "authorizing"
          ? ["retry", "cancel"]
          : status === "connected" || status === "needs-remote-access"
            ? []
            : ["retry"],
    failure,
    source: "manual" as const,
    status,
    statusInfo:
      status === "needs-remote-access"
        ? { reason: `Turn on remote access on ${summary.name}.`, status: "offline" }
        : { reason: null, status: "ready" },
  };
}

describe("the main computer's entry screens", () => {
  const ada = {
    available: true,
    email: "ada@example.test",
    issuer: "https://accounts.opensteer.test",
    status: "signed-in",
    subject: "acct_a",
  } as const;
  const bea = { ...ada, email: "bea@example.test", subject: "acct_b" } as const;
  type Standing = NonNullable<DeploymentAccessSnapshot["mainComputer"]>;
  const standing = (overrides: Partial<Standing> = {}) =>
    ({
      accountKnown: true,
      elsewhere: null,
      here: "none",
      hereName: null,
      online: true,
      ...overrides,
    }) as Standing;

  async function app(first: DeploymentAccessSnapshot, more: Partial<OpensteerDesktopBridge> = {}) {
    localStorage.clear();
    let access = first;
    const listeners = new Set<(next: DeploymentAccessSnapshot) => void>();
    const bridge = {
      accountSignOutPreview: vi.fn(async () => []),
      addThisMac: vi.fn(async () => ({ opened: false })),
      cancel: vi.fn(async () => undefined),
      retryMoveHere: vi.fn(async () => undefined),
      cancelMoveHere: vi.fn(async () => undefined),
      dismissMainComputerNotice: vi.fn(async () => undefined),
      reauthorize: vi.fn(async () => undefined),
      startNewHere: vi.fn(
        async (): Promise<
          { outcome: "started" | "cancelled" } | { outcome: "lease-active"; leaseEndsAt: string }
        > => ({ outcome: "started" }),
      ),
      checkDeployments: vi.fn(async () => undefined),
      cloudComputerRead: vi.fn(async () => ({
        ok: false,
        failure: { kind: "unavailable", message: "None in this test." },
      })),
      createPersonalDeployment: vi.fn(async () => undefined),
      getDeploymentAccessSnapshot: async () => access,
      onHostWebSocketEvent: () => () => undefined,
      onDeploymentAccessSnapshotChanged: (listener: (next: DeploymentAccessSnapshot) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      onNotificationActivated: () => () => undefined,
      getLocalExecutionStatus: async () => {
        throw new Error("No local execution in this test.");
      },
      onLocalExecutionStatusChanged: () => () => undefined,
      personalDataReset: {
        prepareErase: vi.fn(async () => ({
          entries: [{ destination: "/data/opensteer-old-1", source: "/data/opensteer" }],
        })),
        cancelErase: vi.fn(async () => undefined),
        startFresh: vi.fn(async () => undefined),
      },
      select: vi.fn(async () => undefined),
      signIn: vi.fn(async () => undefined),
      signOut: vi.fn(async () => undefined),
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () =>
      root.render(
        <DesktopApp bridge={{ ...bridge, ...more } as unknown as OpensteerDesktopBridge} />,
      ),
    );
    for (let flush = 0; flush < 3; flush += 1) await act(async () => undefined);
    const text = () => document.body.textContent ?? "";
    const button = (label: string) => {
      const found = [...document.querySelectorAll("button")].find(
        (candidate) => candidate.textContent === label,
      );
      if (!found) throw new Error(`No ${label} in ${text()}`);
      return found;
    };
    const emit = async (next: DeploymentAccessSnapshot) => {
      access = next;
      await act(async () => {
        for (const listener of listeners) listener(next);
      });
    };
    const close = async () => {
      await act(async () => root.unmount());
      container.remove();
    };
    return { bridge, button, close, container, emit, text };
  }

  describe("what a step's own button failed with", () => {
    const openable = (name: string): DeploymentAccessDeployment => ({
      ...accessDeployment("idle"),
      availableActions: ["select"],
      id: createId("deployment"),
      name,
    });
    const failure = "That didn’t work. Try again.";
    const noAccount = {
      account: { available: false, status: "signed-out" } as const,
      personalSetup: personalStatus({ canStart: true, state: "stopped", step: null }),
    };

    it("goes with the step, and no longer keeps another place from opening", async () => {
      const connecting = accessDeployment("connecting");
      const other = openable("Studio");
      const mac = await app(
        snapshot({ deployments: [connecting, other], selectedDeploymentId: connecting.id }),
      );
      mac.bridge.cancel.mockRejectedValueOnce(new Error("Refused."));
      await act(async () => mac.button("Back").click());
      expect(mac.text()).toContain(failure);
      await mac.emit(snapshot({ deployments: [other], revision: 2 }));
      expect(mac.text()).not.toContain(failure);
      expect(mac.bridge.select).toHaveBeenCalledWith({ deploymentId: other.id });
      // The same place again is another try, not the old one.
      await mac.emit(
        snapshot({ deployments: [connecting], revision: 3, selectedDeploymentId: connecting.id }),
      );
      expect(mac.text()).not.toContain(failure);
      await mac.close();
    });

    it("leaves a notification's own failure to a pop-up over whatever is shown", async () => {
      let notify!: (target: never) => void;
      const connecting = accessDeployment("connecting");
      const other = openable("Studio");
      const mac = await app(
        snapshot({ deployments: [connecting, other], selectedDeploymentId: connecting.id }),
        {
          onNotificationActivated: (listener) => {
            notify = listener as typeof notify;
            return () => undefined;
          },
        },
      );
      mac.bridge.select.mockRejectedValueOnce(new Error("Refused."));
      await act(async () => notify({ deploymentId: other.id } as never));
      expect(document.querySelector(".pop-up--failed")?.textContent).toContain(
        "Opensteer on that computer couldn’t be opened.",
      );
      await mac.close();
    });

    it("says that a choice was refused where it was made", async () => {
      const here = { ...accessDeployment("needs-sign-in"), name: "Here" };
      const other = openable("Studio");
      const mac = await app(
        snapshot({ deployments: [here, other], selectedDeploymentId: here.id }),
        {
          getLocalExecutionStatus: async () =>
            ({
              deploymentId: here.id,
              membership: {
                generation: 3,
                runnerId: createId("runner"),
                sessionState: "sign-in-again",
                state: "active",
              },
              runner: {
                detail: null,
                enrolled: true,
                environmentId: null,
                runnerId: null,
                state: "ready",
              },
            }) as never,
        },
      );
      await act(async () => mac.button("Choose which Opensteer to open").click());
      mac.bridge.select.mockRejectedValueOnce(new Error("Refused."));
      const row = [...document.querySelectorAll<HTMLButtonElement>(".place-row")].find((found) =>
        found.textContent?.includes("Studio"),
      )!;
      await act(async () => row.click());
      // Still the list, not the sign-in it was opened from.
      expect(document.querySelector("h1")?.textContent).toBe("Choose which Opensteer to open");
      expect(document.querySelector('[role="alert"]')?.textContent).toBe(
        "Couldn't confirm this change.",
      );
      await mac.close();
    });

    it("goes with the place it is about, so the one that is left opens", async () => {
      const [gone, left] = [openable("Gone"), openable("Left")];
      const mac = await app(snapshot({ deployments: [gone, left] }));
      mac.bridge.select.mockRejectedValueOnce(new Error("Refused."));
      const row = [...document.querySelectorAll<HTMLButtonElement>(".place-row")].find((found) =>
        found.textContent?.includes("Gone"),
      )!;
      await act(async () => row.click());
      expect(document.querySelector('[role="alert"]')).not.toBeNull();
      await mac.emit(snapshot({ deployments: [left], revision: 2 }));
      expect(mac.bridge.select).toHaveBeenLastCalledWith({ deploymentId: left.id });
      await mac.close();
    });

    it("keeps the list waiting for its own place while another one goes", async () => {
      const [asked, other, gone] = [openable("Asked"), openable("Other"), openable("Gone")];
      const mac = await app(snapshot({ deployments: [asked, other, gone] }));
      const answer = Promise.withResolvers<never>();
      mac.bridge.select.mockReturnValueOnce(answer.promise);
      const row = (name: string) =>
        [...document.querySelectorAll<HTMLButtonElement>(".place-row")].find((found) =>
          found.textContent?.includes(name),
        )!;
      await act(async () => row("Asked").click());
      await mac.emit(snapshot({ deployments: [asked, other], revision: 2 }));
      expect(row("Asked").disabled).toBe(true);
      await act(async () => answer.reject(new Error("Refused.")));
      expect(document.querySelector('[role="alert"]')).not.toBeNull();
      await mac.close();
    });

    it("of a first start stays on the welcome, so a place that comes opens", async () => {
      const mac = await app(snapshot(noAccount));
      mac.bridge.createPersonalDeployment.mockRejectedValueOnce(new Error("Refused."));
      await act(async () => mac.button("Start Opensteer on this computer").click());
      expect(mac.text()).toContain(failure);
      const come = openable("Studio");
      await mac.emit(snapshot({ ...noAccount, deployments: [come], revision: 2 }));
      expect(mac.bridge.select).toHaveBeenCalledWith({ deploymentId: come.id });
      await mac.close();
    });

    it("stands beside why the place doesn't open", async () => {
      const place = accessDeployment("needs-sign-in");
      const mac = await app(snapshot({ deployments: [place], selectedDeploymentId: place.id }), {
        retry: vi.fn(() => Promise.reject(new Error("Refused."))),
      });
      await act(async () => mac.button("Try sign-in again").click());
      expect(mac.text()).toContain(`${place.failure!.detail} ${failure}`);
      await mac.close();
    });

    it("never reaches an address form opened again", async () => {
      const first = Promise.withResolvers<never>();
      const mac = await app(snapshot(noAccount), { connectPrivate: vi.fn(() => first.promise) });
      await act(async () => mac.button("Open a computer by address").click());
      const address = document.querySelector("input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          address,
          "https://server.example.test",
        );
        address.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => mac.button("Connect").click());
      expect(mac.button("Verifying…").disabled).toBe(true);
      await act(async () => mac.button("Back").click());
      await act(async () => mac.button("Open a computer by address").click());
      await act(async () => first.reject(new Error("late")));
      expect(mac.text()).not.toContain("That couldn’t be connected.");
      expect(mac.button("Connect").disabled).toBe(false);
      await mac.close();
    });

    it("gives way to what main says of a setup that failed after its place was listed", async () => {
      const mac = await app(snapshot(noAccount), { personalDataReset: undefined as never });
      const started = Promise.withResolvers<undefined>();
      mac.bridge.createPersonalDeployment.mockReturnValueOnce(started.promise);
      await act(async () => mac.button("Start Opensteer on this computer").click());
      const deploymentId = createId("deployment");
      const personalSetup = personalStatus({
        canStart: true,
        deploymentId,
        issue: {
          code: "database-unavailable",
          component: "postgresql",
          detail: "Another app is using port 5432. Quit it, then try again.",
          repairAction: "restart-opensteer",
        },
        state: "repair-required",
        step: null,
      });
      await mac.emit(
        snapshot({
          ...noAccount,
          deployments: [
            {
              ...accessDeployment("idle"),
              ...personalSummary(deploymentId),
              statusInfo: deploymentStatusFromPersonalStack(personalSetup),
            },
          ],
          personalSetup,
          revision: 2,
          selectedDeploymentId: deploymentId,
        }),
      );
      await act(async () => started.reject(new Error("late")));
      expect(mac.text()).toContain("Another app is using port 5432.");
      await mac.close();
    });
  });

  const cloudRow = (status: "idle" | "offline" = "idle"): DeploymentAccessDeployment => ({
    ...accessDeployment(status),
    name: "Cloud Computer",
    source: "account",
    statusInfo:
      status === "offline"
        ? { reason: "Cloud Computer is asleep.", status: "offline" }
        : { reason: null, status: "ready" },
  });

  it("waits for device cleanup and offers a retry before another sign-in", async () => {
    const stopped = {
      account: { available: true, status: "signed-out" } as const,
      mainComputer: standing({ here: "parked" }),
    };
    const mac = await app(snapshot({ ...stopped, signOutState: "finishing" }));
    expect(mac.text()).toContain("Signing out…");
    expect(mac.container.querySelector("button")).toBeNull();
    await mac.emit(snapshot({ ...stopped, signOutState: "incomplete", revision: 2 }));
    expect(mac.text()).toContain("Sign-out didn’t finish");
    await act(async () => mac.button("Try again").click());
    expect(mac.bridge.signOut).toHaveBeenCalledOnce();
    expect(mac.bridge.signIn).not.toHaveBeenCalled();
    await mac.emit(snapshot({ ...stopped, revision: 3 }));
    expect(mac.text()).toContain("Welcome to Opensteer");
    expect(mac.button("Continue with Google")).toBeTruthy();
    await mac.close();
  });

  it("opens on the same welcome as a first launch once the main computer signed out, naming no one", async () => {
    const parked = standing({ here: "parked", hereName: "Ada’s Studio" });
    const account = { available: true, status: "signed-out" } as const;
    const mac = await app(snapshot({ account, mainComputer: { ...parked, online: false } }));
    expect(mac.text()).toContain("Signing in needs the internet");
    expect(mac.text()).toContain("Connect this computer to the internet, then try again.");
    await mac.emit(snapshot({ account, mainComputer: parked, revision: 2 }));
    expect(mac.text()).toContain("Welcome to Opensteer");
    expect(mac.text()).toContain(
      "Sign in so your phone and other computers can reach your agents.",
    );
    for (const gone of ["stopped", "resume", ada.email, "Ada’s Studio"])
      expect(mac.text()).not.toContain(gone);
    expect(mac.bridge.signIn).not.toHaveBeenCalled();
    await act(async () => mac.button("Continue with Apple").click());
    expect(mac.bridge.signIn).toHaveBeenCalledExactlyOnceWith({ provider: "apple" });
    await mac.close();
  });

  it("welcomes a new Mac with one way in, signing in, and says why when it didn't finish", async () => {
    const signedOut = { available: true, status: "signed-out" } as const;
    const mac = await app(snapshot({ account: signedOut, mainComputer: standing() }));
    expect(mac.text()).toContain("Welcome to Opensteer");
    expect(mac.text()).toContain(
      "Sign in so your phone and other computers can reach your agents.",
    );
    // Two ways in, each the provider's own, and nothing else to press.
    const ways = [...mac.container.querySelectorAll(".sign-in-providers button")];
    expect(ways.map((button) => button.textContent)).toEqual([
      "Continue with Apple",
      "Continue with Google",
      "Use your company sign-in",
    ]);
    expect(mac.container.querySelectorAll(".setup-frame button")).toHaveLength(3);
    expect(mac.text()).not.toContain("without an account");
    await act(async () => mac.button("Continue with Google").click());
    expect(mac.bridge.signIn).toHaveBeenCalledExactlyOnceWith({ provider: "google" });

    await mac.emit(
      snapshot({
        account: { available: true, status: "authorizing" },
        mainComputer: standing(),
        revision: 2,
      }),
    );
    expect(mac.text()).toContain("Continue in your browser");
    expect(mac.text()).toContain("Pick your Google account there, then come back.");
    await mac.emit(snapshot({ account: signedOut, mainComputer: standing(), revision: 3 }));
    expect(mac.text()).toContain("Signing in didn’t finish. Try again.");

    await mac.emit(
      snapshot({
        account: { available: true, status: "authorizing" },
        mainComputer: standing(),
        revision: 4,
      }),
    );
    await act(async () => mac.button("Cancel").click());
    expect(mac.bridge.cancel).toHaveBeenCalledTimes(1);
    await mac.emit(snapshot({ account: signedOut, mainComputer: standing(), revision: 5 }));
    // Cancelled here: back to the welcome, with nothing to explain.
    expect(mac.text()).not.toContain("didn’t finish");
    expect(mac.button("Continue with Apple")).toBeTruthy();
    await mac.close();
  });

  it("asks for the internet, calmly, when signing in can't reach it", async () => {
    const mac = await app(
      snapshot({
        account: { available: true, status: "signed-out" },
        mainComputer: standing({ online: false }),
      }),
    );
    expect(mac.text()).toContain("Signing in needs the internet");
    expect(mac.text()).toContain("Connect this computer to the internet, then try again.");
    await act(async () => mac.button("Try again").click());
    expect(mac.bridge.checkDeployments).toHaveBeenCalled();
    expect(mac.bridge.signIn).not.toHaveBeenCalled();
    await mac.close();
  });

  it("asks a Mac with its own Opensteer from before accounts to sign in to keep using it, deleting nothing", async () => {
    const mac = await app(
      snapshot({
        account: { available: true, status: "signed-out" },
        mainComputer: standing({ here: "unlinked", hereName: "Studio Mac" }),
      }),
    );
    expect(mac.text()).toContain("Sign in to keep using Opensteer");
    expect(mac.text()).toContain(
      "Opensteer now works with your account. Nothing on this computer is deleted.",
    );
    await act(async () => mac.button("Continue with Google").click());
    expect(mac.bridge.signIn).toHaveBeenCalledTimes(1);
    await mac.close();
  });

  it("opens the account’s Opensteer by itself on a new computer, choosing nothing here first", async () => {
    const cloud = cloudRow();
    const mac = await app(
      snapshot({
        account: ada as never,
        deployments: [cloud],
        mainComputer: standing({ elsewhere: { deploymentId: cloud.id, name: "Cloud Computer" } }),
      }),
    );
    // The account's list names the Opensteer, not the computer it runs on: without the
    // computer's own name the screen says "your other computer", never the Opensteer's name.
    expect(mac.text()).toContain("Opening Opensteer…");
    expect(mac.text()).toContain("Your agents run on your other computer.");
    expect(mac.text()).not.toContain("runs on Cloud Computer");
    expect(mac.container.querySelector('input[role="switch"]')).toBeNull();
    expect(mac.bridge.addThisMac).toHaveBeenCalledExactlyOnceWith({ deploymentId: cloud.id });
    expect(JSON.parse(localStorage.getItem("opensteer.add-this-mac.v1")!)).toEqual({
      deploymentId: cloud.id,
      issuer: ada.issuer,
      subject: ada.subject,
    });
    await mac.close();
  });

  it("goes back, with nothing waiting, when this computer may not join the account’s Opensteer", async () => {
    const cloud = cloudRow();
    localStorage.clear();
    const mac = await app(
      snapshot({
        account: ada as never,
        deployments: [cloud],
        mainComputer: standing({
          here: "unlinked",
          hereName: "Studio Mac",
          elsewhere: { deploymentId: cloud.id, name: "Cloud Computer" },
        }),
      }),
    );
    const sentence = "This computer belongs to the company at opensteer.acme.com.";
    mac.bridge.addThisMac.mockRejectedValueOnce(desktopRefusal(sentence, true));
    await act(async () => mac.button("Continue").click());
    await vi.waitFor(() => expect(mac.text()).toContain(sentence));
    expect(mac.text()).toContain("This Opensteer can’t be used here");
    expect(mac.text()).not.toContain("Try again");
    expect(localStorage.getItem("opensteer.add-this-mac.v1")).toBeNull();
    await act(async () => mac.button("Back").click());
    expect(mac.text()).toContain("the Opensteer already on this computer, stops");
    expect(mac.bridge.addThisMac).toHaveBeenCalledOnce();
    await mac.close();
  });

  it("says when opening the account’s Opensteer failed, and tries again only when asked", async () => {
    const cloud = cloudRow();
    const first = snapshot({
      account: ada as never,
      deployments: [cloud],
      mainComputer: standing({ elsewhere: { deploymentId: cloud.id, name: "Cloud Computer" } }),
    });
    localStorage.clear();
    const mac = await app(first);
    mac.bridge.addThisMac.mockRejectedValueOnce(new Error("Nope."));
    await mac.emit(snapshot({ ...first, deployments: [cloudRow("offline")], revision: 2 }));
    await mac.emit(snapshot({ ...first, revision: 3 }));
    await vi.waitFor(() => expect(mac.text()).toContain("Opensteer couldn’t open"));
    expect(mac.bridge.addThisMac).toHaveBeenCalledTimes(2);
    await mac.emit(snapshot({ ...first, revision: 4 }));
    expect(mac.bridge.addThisMac).toHaveBeenCalledTimes(2);
    await act(async () => mac.button("Try again").click());
    expect(mac.bridge.addThisMac).toHaveBeenCalledTimes(3);
    await mac.close();
  });

  it("offers a new Opensteer here only behind Can’t wake it, once the computer hasn't been heard from, confirmed first", async () => {
    const cloud = cloudRow("offline");
    const leaseEndsAt = "2026-12-07T15:42:00.000Z";
    const mac = await app(
      snapshot({
        account: ada as never,
        deployments: [cloud],
        mainComputer: standing({
          startNew: {
            deploymentId: cloud.id,
            computerName: "Studio Mac",
            computerKind: "mac",
            lastSeenAt: "2026-12-01T12:00:00.000Z",
          },
        }),
      }),
    );
    // Waking it is the way back; starting new is there, but never looks like the way on.
    expect(mac.text()).toContain("Studio Mac is asleep");
    expect(mac.text()).toContain("Wake it to use your agents.");
    expect(mac.text()).toContain("Last seen December 1");
    expect(mac.text()).not.toMatch(/restor|back(ed)? ?up/iu);
    expect(mac.text()).not.toContain("Start new");
    expect(mac.bridge.addThisMac).not.toHaveBeenCalled();
    await act(async () => mac.button("Try again").click());
    expect(mac.bridge.checkDeployments).toHaveBeenCalled();
    await act(async () => mac.button("Can’t wake it?").click());
    // The help every app shares for an asleep computer, in the desktop app's dialog.
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("Can’t wake it?");
    const shared = cantOpenWords("Studio Mac", { kind: "computer" });
    expect(shared.case).toBe("asleep");
    for (const tip of shared.help.tips) expect(dialog?.textContent).toContain(tip);
    const opener = mac.button("Start new on this computer…");
    expect(opener.className).not.toContain("btn--primary");
    await act(async () => opener.click());
    expect(mac.bridge.startNewHere).not.toHaveBeenCalled();
    // It takes over from the help in place: one dialog at a time.
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(mac.text()).toContain("Start a new, empty Opensteer here?");
    expect(mac.text()).toContain(
      "The Opensteer on Studio Mac is deleted from your account, with its tasks, automations and files.",
    );
    expect(mac.text()).toContain(
      "To keep a copy, export it on Studio Mac first, if you still can.",
    );
    expect(mac.text()).toContain(
      "Its files stay on Studio Mac’s disk, but Opensteer won’t show them anymore.",
    );
    expect(mac.text()).not.toContain("subscription");
    // Only the button that deletes is red.
    expect(mac.button("Delete and start new").className).toContain("btn--destructive");
    // Cancelled: nothing is asked of the Account.
    await act(async () => mac.button("Cancel").click());
    expect(mac.text()).not.toContain("Start a new, empty Opensteer here?");
    expect(mac.bridge.startNewHere).not.toHaveBeenCalled();
    // Heard from after all: the Account says when it can be asked again.
    mac.bridge.startNewHere.mockResolvedValueOnce({ outcome: "lease-active", leaseEndsAt });
    await act(async () => mac.button("Can’t wake it?").click());
    await act(async () => mac.button("Start new on this computer…").click());
    await act(async () => mac.button("Delete and start new").click());
    await vi.waitFor(() =>
      expect(mac.text()).toContain(
        `You can start new at ${new Date(leaseEndsAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`,
      ),
    );
    expect(mac.bridge.startNewHere).toHaveBeenCalledExactlyOnceWith({ deploymentId: cloud.id });
    const message =
      "Starting a new Opensteer isn't available while yours is on this Cloud Computer.";
    mac.bridge.startNewHere.mockRejectedValueOnce(desktopRefusal(message));
    await act(async () => mac.button("Delete and start new").click());
    await vi.waitFor(() => expect(mac.text()).toContain(message));
    expect(mac.text()).not.toContain("Couldn't confirm this change.");
    expect(mac.bridge.addThisMac).not.toHaveBeenCalled();
    await mac.close();
  });

  it("offers to go on from what this computer kept, and says what comes back and what is lost", async () => {
    // As the move left this computer: a device of that Opensteer, with it still selected.
    const cloud = { ...cloudRow("offline"), status: "needs-remote-access" as const };
    const keptFrom = "2026-12-20T15:04:00.000Z";
    const leaseEndsAt = "2026-12-26T10:10:00.000Z";
    const mac = await app(
      snapshot({
        account: ada as never,
        deployments: [cloud],
        selectedDeploymentId: cloud.id,
        mainComputer: standing({
          joined: true,
          startNew: {
            deploymentId: cloud.id,
            computerName: "k7q2",
            computerKind: "cloud-computer",
            lastSeenAt: "2026-12-26T09:10:00.000Z",
            keptFrom,
          },
        }),
      }),
    );
    await act(async () => mac.button("Still not working?").click());
    expect(mac.text()).toContain("This computer still has your Opensteer as it was on December 20");
    await act(async () => mac.button("Go on from there…").click());
    expect(mac.text()).toContain("Your files are the ones on this computer now.");
    expect(mac.text()).toContain("What happened on your Cloud Computer since then is lost.");
    expect(mac.text()).toContain("Nothing runs until you press Resume.");
    expect(mac.text()).not.toContain("is deleted from your account");
    mac.bridge.startNewHere.mockResolvedValueOnce({ outcome: "lease-active", leaseEndsAt });
    await act(async () => mac.button("Go on here").click());
    await vi.waitFor(() => expect(mac.text()).toContain("an hour after its last answer"));
    expect(mac.bridge.startNewHere).toHaveBeenCalledExactlyOnceWith({
      deploymentId: cloud.id,
      fromKept: true,
    });
    await mac.close();
  });

  const browserLoss =
    "If you start new and later switch to your Cloud Computer, the browser on it is deleted, with its sign-ins.";

  it.each(["left", "given", "waiting", "recovered", "changed", "late"] as const)(
    "warns before replacing a Mac only for a Cloud Computer it left (%s)",
    async (kind) => {
      const old = cloudRow("offline");
      const read = await new MockCloudComputerAccount(
        kind === "waiting" ? "waiting" : "lapsed",
        old.id,
      ).read();
      if (!read.ok) throw new Error("Expected the Cloud Computer list");
      const listed = Promise.withResolvers<void>();
      let first = true;
      const mac = await app(
        snapshot({
          account: ada as never,
          deployments: [old],
          mainComputer: standing({
            startNew: {
              deploymentId: old.id,
              computerName: "Studio Mac",
              computerKind: "mac",
              lastSeenAt: "2026-12-01T12:00:00.000Z",
            },
          }),
        }),
        {
          cloudComputerRead: async () => {
            if (first) {
              first = false;
              if (kind === "recovered")
                return { ok: false, failure: { kind: "unavailable", message: "Unavailable" } };
              if (kind === "changed") return { ok: true, data: { ...read.data, computers: [] } };
            } else if (kind === "late") {
              throw new Error("The dialog read failed before the window answered");
            }
            await listed.promise;
            return {
              ok: true,
              data: {
                ...read.data,
                computers: read.data.computers.map((view) =>
                  kind === "waiting"
                    ? view
                    : {
                        ...view,
                        left: true as const,
                        ...(kind === "given" ? { given: true as const } : {}),
                      },
                ),
              },
            };
          },
          cloudComputerAct: async () => {
            throw new Error("Unexpected action");
          },
        },
      );
      try {
        await act(async () => mac.button("Can’t wake it?").click());
        await act(async () => mac.button("Start new on this computer…").click());
        if (kind === "late") {
          expect(mac.text()).not.toContain(browserLoss);
        } else {
          expect.soft(mac.button("Delete and start new").disabled).toBe(true);
          expect.soft(mac.text()).toContain("Checking Cloud Computer settings…");
        }
        await act(async () => listed.resolve());
        const dialog = document.querySelector('[role="dialog"]');
        expect(dialog?.textContent?.includes(browserLoss)).toBe(
          kind !== "given" && kind !== "waiting" && kind !== "late",
        );
        if (kind === "waiting") {
          expect(dialog?.textContent).toContain(
            "Your Cloud Computer isn’t deleted, and its subscription goes on until you delete it in Cloud Computer settings.",
          );
          expect(dialog?.textContent).toContain(
            "Any browser and sign-ins on your Cloud Computer will be deleted.",
          );
          expect(dialog?.textContent).not.toContain("sets it up as your new");
          expect(dialog?.textContent).not.toContain("files on it outside Opensteer");
        }
        if (kind === "late") {
          expect(dialog?.textContent).toContain("couldn’t check");
          expect(dialog?.textContent).toContain("could delete its browser and sign-ins");
        }
        expect(mac.button("Delete and start new").disabled).toBe(false);
        expect(mac.bridge.startNewHere).not.toHaveBeenCalled();
      } finally {
        listed.resolve();
        await mac.close();
      }
    },
  );

  const endedComputer = (deploymentId: DeploymentAccessDeployment["id"]) =>
    ({
      id: mockCloudComputerId,
      deploymentId,
      egress: "assigned",
      status: "suspended",
      reason: "Your subscription ended.",
      reasonCode: "cloud-computer-billing-problem",
      canResubscribe: true,
      lapseDeletesAt: "2027-01-27T00:00:00.000Z",
    }) as const;

  const deletionNotice =
    "This Cloud Computer is already marked for deletion. Starting new won’t change that.";
  const deletingComputer = (deploymentId: DeploymentAccessDeployment["id"], started: boolean) =>
    ({
      id: mockCloudComputerId,
      deploymentId,
      egress: "assigned",
      status: "needs_attention",
      reason: started
        ? "Cloud Computer deletion is in progress."
        : "Deletion is waiting for Stripe cancellation.",
      reasonCode: "cloud-computer-deletion-pending",
      deletion: {
        requestedAt: "2026-12-28T00:00:10.000Z",
        startedAt: started ? "2026-12-28T00:00:11.000Z" : null,
        computerDestroyedAt: null,
        backupsUnreadableAt: null,
        storedBackupDataRemovedAt: null,
      },
    }) as const;

  it.each([
    ["failed", "before", "active"],
    ["failed", "after", "active"],
    ["failed", "before", "ended"],
    ["failed", "after", "ended"],
    ["active", "before", "ended"],
    ["active", "after", "ended"],
    ["ended", "before", "active"],
    ["ended", "after", "active"],
    ["ended", "before", "requested"],
    ["ended", "after", "requested"],
    ["ended", "before", "deleting"],
    ["ended", "after", "deleting"],
    ["failed", "before", "requested"],
    ["failed", "after", "deleting"],
    ["active", "before", "deleting"],
    ["active", "after", "requested"],
  ])(
    "updates billing when the %s Start new answer arrives %s the later poll (%s)",
    async (answer, order, state) => {
      const deleting = state === "requested" || state === "deleting";
      const cloud = cloudRow("offline");
      const read = await new MockCloudComputerAccount("ready", cloud.id).read();
      if (!read.ok) throw new Error("Expected a ready computer");
      const ended = {
        ok: true as const,
        data: { ...read.data, computers: [endedComputer(cloud.id)] },
      };
      const check = Promise.withResolvers<void>();
      let reads = 0;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const mac = await app(
        snapshot({
          account: ada as never,
          deployments: [cloud],
          mainComputer: standing({
            startNew: {
              deploymentId: cloud.id,
              computerName: "k7q2",
              computerKind: "cloud-computer",
              lastSeenAt: "2026-12-01T12:00:00.000Z",
            },
          }),
        }),
        {
          cloudComputerRead: async () => {
            if (++reads === 2) {
              await check.promise;
              if (answer === "active") return read;
              if (answer === "ended") return ended;
              return { ok: false, failure: { kind: "unavailable", message: "Unavailable" } };
            }
            if (reads === 3 && state === "ended") return ended;
            if (reads === 3 && deleting)
              return {
                ok: true,
                data: {
                  ...read.data,
                  computers: [deletingComputer(cloud.id, state === "deleting")],
                },
              };
            return {
              ok: true,
              data: {
                ...read.data,
                computers: read.data.computers.map((view) => ({ ...view, silent: true as const })),
              },
            };
          },
          cloudComputerAct: async () => {
            throw new Error("Unexpected action");
          },
        },
      );
      try {
        await act(async () => mac.button("Still not working?").click());
        await act(async () => mac.button("Start new on this computer…").click());
        expect(reads).toBe(2);
        expect(mac.button("Delete and start new").disabled).toBe(true);
        if (order === "before") {
          await act(async () => check.resolve());
          expect(mac.text().includes("couldn’t check billing")).toBe(answer === "failed");
          expect(mac.text().includes(browserLoss)).toBe(answer !== "failed");
          expect(mac.text().includes("subscription goes on")).toBe(answer === "active");
          expect(mac.text().includes("Your subscription ended.")).toBe(answer === "ended");
        }
        await act(async () => vi.advanceTimersByTimeAsync(30_000));
        expect(reads).toBe(3);
        if (order === "after") {
          expect(mac.button("Delete and start new").disabled).toBe(true);
          await act(async () => check.resolve());
        }
        expect.soft(mac.text().includes("subscription goes on")).toBe(state === "active");
        expect.soft(mac.text().includes(deletionNotice)).toBe(deleting);
        expect.soft(mac.text().includes(browserLoss)).toBe(!deleting);
        expect(mac.text()).not.toContain("couldn’t check billing");
        expect(mac.text().includes("Your subscription ended.")).toBe(state === "ended");
        expect(mac.button("Delete and start new").disabled).toBe(false);
        expect(mac.bridge.startNewHere).not.toHaveBeenCalled();
      } finally {
        check.resolve();
        vi.useRealTimers();
        await mac.close();
      }
    },
  );

  it.each(["before", "after"])(
    "keeps billing unknown if a Settings action fails %s the Start new read",
    async (order) => {
      const cloud = cloudRow("offline");
      const previous = await new MockCloudComputerAccount("ready", cloud.id).read();
      if (!previous.ok) throw new Error("Expected a ready computer");
      const check = Promise.withResolvers<void>();
      const action = Promise.withResolvers<void>();
      const failure = {
        ok: false,
        failure: { kind: "unavailable", message: "Unavailable" },
      } as const;
      let reads = 0;
      // Drive the same window client as Settings, even after the away screen takes over.
      const started = vi.spyOn(CloudComputerClient.prototype, "start");
      const mac = await app(
        snapshot({
          account: ada as never,
          deployments: [cloud],
          mainComputer: standing({
            startNew: {
              deploymentId: cloud.id,
              computerName: "Cloud Computer",
              computerKind: "cloud-computer",
              lastSeenAt: "2026-12-01T12:00:00.000Z",
            },
          }),
        }),
        {
          cloudComputerRead: async () => {
            if (++reads !== 2) return previous;
            await check.promise;
            return failure;
          },
          cloudComputerAct: async () => {
            await action.promise;
            return failure;
          },
        },
      );
      try {
        const store = started.mock.contexts[0];
        if (!(store instanceof CloudComputerClient)) throw new Error("Expected the window client");
        let work: Promise<boolean>;
        await act(async () => {
          work = store.act({
            id: mockCloudComputerId,
            action: "workspace",
            request: { revision: 1, change: { kind: "start" } },
          });
        });
        expect(store.getSnapshot().pending).toBe("workspace");
        await act(async () => mac.button("Still not working?").click());
        await act(async () => mac.button("Start new on this computer…").click());
        if (order === "after") await act(async () => check.resolve());
        await act(async () => {
          action.resolve();
          expect(await work).toBe(false);
        });
        if (order === "before") await act(async () => check.resolve());
        expect(reads).toBe(2);
        expect(mac.text()).toContain("couldn’t check billing");
        expect(mac.text()).not.toContain("subscription goes on");
        expect(mac.text()).not.toContain(browserLoss);
        // A real list read can legitimately return the very same array.
        await act(async () => store.refresh());
        expect(reads).toBe(3);
        expect(mac.text()).toContain(browserLoss);
        expect(mac.text()).toContain("subscription goes on");
        expect(mac.bridge.startNewHere).not.toHaveBeenCalled();
      } finally {
        started.mockRestore();
        action.resolve();
        check.resolve();
        await mac.close();
      }
    },
  );

  it.each(["paid", "ended", "given", "own browser", "unavailable", "requested", "deleting"])(
    "describes the %s Cloud Computer when starting new",
    async (kind) => {
      const cloud = cloudRow("offline");
      const read = await new MockCloudComputerAccount("ready", cloud.id).read();
      if (!read.ok) throw new Error("Expected a ready computer");
      const initial = Promise.withResolvers<void>();
      let first = true;
      const mac = await app(
        snapshot({
          account: ada as never,
          deployments: [cloud],
          mainComputer: standing({
            startNew: {
              deploymentId: cloud.id,
              computerName: "k7q2",
              computerKind: "cloud-computer",
              lastSeenAt: "2026-12-01T12:00:00.000Z",
            },
          }),
        }),
        {
          cloudComputerRead: async () => {
            // An older window read may still be on the way when the dialog checks billing.
            if (kind === "ended" && first) {
              first = false;
              await initial.promise;
              return read;
            }
            if (kind === "requested" || kind === "deleting")
              return {
                ok: true,
                data: {
                  ...read.data,
                  computers: [deletingComputer(cloud.id, kind === "deleting")],
                },
              };
            return kind === "unavailable"
              ? { ok: false, failure: { kind: "unavailable", message: "Unavailable" } }
              : {
                  ok: true,
                  data: {
                    ...read.data,
                    computers:
                      kind === "ended"
                        ? [endedComputer(cloud.id)]
                        : read.data.computers.map((view) => ({
                            ...view,
                            deploymentId: cloud.id,
                            ...(kind === "given" ? { given: true as const } : {}),
                            ...(kind === "own browser" ? { ownBrowser: true as const } : {}),
                          })),
                  },
                };
          },
          cloudComputerAct: async () => {
            throw new Error("Unexpected action");
          },
        },
      );
      // A Cloud Computer never sleeps: it isn't responding, and its help says what does help.
      expect(mac.text()).toContain("Your Cloud Computer isn’t responding");
      expect(mac.text()).not.toContain("Can’t wake it?");
      await act(async () => mac.button("Still not working?").click());
      expect.soft(mac.text()).toContain("We haven’t checked your latest files yet.");
      await act(async () => mac.button("Start new on this computer…").click());
      expect(mac.text()).toContain(
        "The Opensteer on your Cloud Computer is deleted from your account, with its tasks, automations and files.",
      );
      const dialog = document.querySelector('[role="dialog"]');
      expect
        .soft(dialog?.textContent?.includes(browserLoss))
        .toBe(kind === "paid" || kind === "ended");
      if (kind === "ended") {
        expect(dialog?.textContent).toContain("Your subscription ended.");
        await act(async () => initial.resolve());
        expect.soft(dialog?.textContent).not.toContain("subscription goes on");
        expect
          .soft(dialog?.textContent)
          .toContain(
            "Your subscription ended. Starting new won’t restart it or delete the Cloud Computer itself.",
          );
      } else if (kind === "requested" || kind === "deleting") {
        expect.soft(dialog?.textContent).not.toMatch(/subscription|isn’t deleted/iu);
        expect.soft(dialog?.textContent).toContain(deletionNotice);
      } else if (kind === "paid" || kind === "own browser") {
        expect(mac.text()).toContain(
          "The Cloud Computer itself isn’t deleted, and its subscription goes on until you delete it in Cloud Computer settings.",
        );
      } else if (kind === "unavailable") {
        expect(mac.text()).not.toContain("isn’t deleted");
        expect(mac.text()).not.toMatch(/subscription|nothing to pay/iu);
        expect(mac.text()).toContain(
          "We couldn’t check billing or whether this Cloud Computer is deleted.",
        );
        expect(mac.text()).toContain("could be deleted");
      } else {
        expect(mac.text()).toContain("The Cloud Computer itself isn’t deleted.");
        expect(mac.text()).not.toMatch(/subscription|nothing to pay/iu);
      }
      expect(mac.text()).not.toContain("disk");
      expect(mac.bridge.startNewHere).not.toHaveBeenCalled();
      await mac.close();
    },
  );

  it.each(["vm-destroyed", "already-deleted", "empty-list"] as const)(
    "reader hole 1: Cloud static %s never claims isn’t deleted or couldn’t check billing",
    async (kind) => {
      const cloud = cloudRow("offline");
      const base = await new MockCloudComputerAccount("ready", cloud.id).read();
      if (!base.ok) throw new Error("Expected a ready computer");
      const computers =
        kind === "empty-list"
          ? []
          : kind === "already-deleted"
            ? [
                {
                  id: mockCloudComputerId,
                  egress: "unavailable" as const,
                  status: "deleted" as const,
                },
              ]
            : [
                {
                  id: mockCloudComputerId,
                  egress: "unavailable" as const,
                  status: "needs_attention" as const,
                  reason: "Cloud Computer deletion is in progress.",
                  reasonCode: "cloud-computer-deletion-pending" as const,
                  deletion: {
                    requestedAt: "2026-12-28T00:00:10.000Z",
                    startedAt: "2026-12-28T00:00:11.000Z",
                    computerDestroyedAt: "2026-12-28T00:01:00.000Z",
                    backupsUnreadableAt: null,
                    storedBackupDataRemovedAt: null,
                  },
                },
              ];
      const mac = await app(
        snapshot({
          account: ada as never,
          deployments: [cloud],
          mainComputer: standing({
            startNew: {
              deploymentId: cloud.id,
              computerName: "k7q2",
              computerKind: "cloud-computer",
              lastSeenAt: "2026-12-01T12:00:00.000Z",
            },
          }),
        }),
        {
          cloudComputerRead: async () => ({ ok: true, data: { ...base.data, computers } }),
          cloudComputerAct: async () => {
            throw new Error("Unexpected action");
          },
        },
      );
      try {
        await act(async () => mac.button("Still not working?").click());
        await act(async () => mac.button("Start new on this computer…").click());
        const text = document.querySelector('[role="dialog"]')?.textContent ?? "";
        expect(text).not.toContain("isn’t deleted");
        expect(text).not.toContain("couldn’t check");
        expect(text).not.toContain(browserLoss);
        expect(text).toContain(
          kind === "vm-destroyed"
            ? deletionNotice
            : kind === "already-deleted"
              ? "This Cloud Computer is already deleted."
              : "No Cloud Computer is on your account.",
        );
      } finally {
        await mac.close();
      }
    },
  );

  it.each([
    ["vm-destroyed", "before"],
    ["vm-destroyed", "after"],
    ["already-deleted", "before"],
    ["already-deleted", "after"],
    ["left", "before"],
    ["left", "after"],
  ] as const)(
    "reader hole 1: Cloud follows the computer by id to %s when deploymentId clears (%s)",
    async (next, order) => {
      const cloud = cloudRow("offline");
      const base = await new MockCloudComputerAccount("ready", cloud.id).read();
      if (!base.ok) throw new Error("Expected a ready computer");
      const nextComputers =
        next === "already-deleted"
          ? [
              {
                id: mockCloudComputerId,
                egress: "unavailable" as const,
                status: "deleted" as const,
              },
            ]
          : next === "left"
            ? [
                {
                  id: mockCloudComputerId,
                  egress: "assigned" as const,
                  status: "suspended" as const,
                  reason: "Opensteer moved to another computer.",
                  reasonCode: "cloud-computer-billing-problem" as const,
                  left: true as const,
                },
              ]
            : [
                {
                  id: mockCloudComputerId,
                  egress: "unavailable" as const,
                  status: "needs_attention" as const,
                  reason: "Cloud Computer deletion is in progress.",
                  reasonCode: "cloud-computer-deletion-pending" as const,
                  deletion: {
                    requestedAt: "2026-12-28T00:00:10.000Z",
                    startedAt: "2026-12-28T00:00:11.000Z",
                    computerDestroyedAt: "2026-12-28T00:01:00.000Z",
                    backupsUnreadableAt: null,
                    storedBackupDataRemovedAt: null,
                  },
                },
              ];
      const dialogGate = Promise.withResolvers<void>();
      const started = vi.spyOn(CloudComputerClient.prototype, "start");
      let reads = 0;
      const mac = await app(
        snapshot({
          account: ada as never,
          deployments: [cloud],
          mainComputer: standing({
            startNew: {
              deploymentId: cloud.id,
              computerName: "k7q2",
              computerKind: "cloud-computer",
              lastSeenAt: "2026-12-01T12:00:00.000Z",
            },
          }),
        }),
        {
          cloudComputerRead: async () => {
            reads++;
            if (reads === 2) {
              await dialogGate.promise;
              return base;
            }
            if (reads === 3) return { ok: true, data: { ...base.data, computers: nextComputers } };
            return base;
          },
          cloudComputerAct: async () => {
            throw new Error("Unexpected action");
          },
        },
      );
      try {
        const store = started.mock.contexts[0];
        if (!(store instanceof CloudComputerClient)) throw new Error("Expected the window client");
        await act(async () => mac.button("Still not working?").click());
        await act(async () => mac.button("Start new on this computer…").click());
        if (order === "before") await act(async () => dialogGate.resolve());
        await act(async () => store.refresh());
        if (order === "after") await act(async () => dialogGate.resolve());
        const text = document.querySelector('[role="dialog"]')?.textContent ?? "";
        expect(text).not.toContain("subscription goes on");
        expect(text.includes(browserLoss)).toBe(next === "left");
        expect(text).toContain(
          next === "vm-destroyed"
            ? deletionNotice
            : next === "already-deleted"
              ? "This Cloud Computer is already deleted."
              : "Your subscription ended. Starting new won’t restart it or delete the Cloud Computer itself.",
        );
      } finally {
        started.mockRestore();
        dialogGate.resolve();
        await mac.close();
      }
    },
  );

  it("reader hole 2: Mac warns that checking failed and a Cloud Computer browser could go when Account does not answer", async () => {
    const old = cloudRow("offline");
    const mac = await app(
      snapshot({
        account: ada as never,
        deployments: [old],
        mainComputer: standing({
          startNew: {
            deploymentId: old.id,
            computerName: "Studio Mac",
            computerKind: "mac",
            lastSeenAt: "2026-12-01T12:00:00.000Z",
          },
        }),
      }),
      {
        cloudComputerRead: async () => ({
          ok: false,
          failure: { kind: "unavailable", message: "Unavailable" },
        }),
        cloudComputerAct: async () => {
          throw new Error("Unexpected action");
        },
      },
    );
    try {
      await act(async () => mac.button("Can’t wake it?").click());
      await act(async () => mac.button("Start new on this computer…").click());
      const text = document.querySelector('[role="dialog"]')?.textContent ?? "";
      expect(text).toContain(
        "We couldn’t check whether you have a Cloud Computer. Check Cloud Computer settings before you continue.",
      );
      expect(text).toContain(
        "If you have a Cloud Computer, starting new could delete its browser and sign-ins.",
      );
      expect(text).not.toContain("isn’t deleted");
      expect(mac.button("Delete and start new").disabled).toBe(false);
    } finally {
      await mac.close();
    }
  });

  it("reader hole 3: Cloud never claims isn’t deleted and warns browser could go when Account does not answer", async () => {
    const cloud = cloudRow("offline");
    const mac = await app(
      snapshot({
        account: ada as never,
        deployments: [cloud],
        mainComputer: standing({
          startNew: {
            deploymentId: cloud.id,
            computerName: "k7q2",
            computerKind: "cloud-computer",
            lastSeenAt: "2026-12-01T12:00:00.000Z",
          },
        }),
      }),
      {
        cloudComputerRead: async () => ({
          ok: false,
          failure: { kind: "unavailable", message: "Unavailable" },
        }),
        cloudComputerAct: async () => {
          throw new Error("Unexpected action");
        },
      },
    );
    try {
      await act(async () => mac.button("Still not working?").click());
      await act(async () => mac.button("Start new on this computer…").click());
      const text = document.querySelector('[role="dialog"]')?.textContent ?? "";
      expect(text).not.toContain("isn’t deleted");
      expect(text).toContain(
        "We couldn’t check billing or whether this Cloud Computer is deleted. Check Cloud Computer settings before you continue.",
      );
      expect(text).toContain(
        "If you start new and later switch to your Cloud Computer, its browser and sign-ins could be deleted.",
      );
      expect(mac.button("Delete and start new").disabled).toBe(false);
    } finally {
      await mac.close();
    }
  });

  it.each(["waiting-for-opensteer", "preparing", "own-browser", "given"] as const)(
    "reader hole 4: Mac warns about a waiting Cloud Computer (%s)",
    async (kind) => {
      const old = cloudRow("offline");
      const base = await new MockCloudComputerAccount("waiting", old.id).read();
      if (!base.ok) throw new Error("Expected a waiting computer");
      const computers =
        kind === "preparing"
          ? [
              {
                id: mockCloudComputerId,
                egress: "pending" as const,
                status: "preparing" as const,
                adoptsDeploymentId: old.id,
              },
            ]
          : base.data.computers.map((view) => ({
              ...view,
              ...(kind === "own-browser" ? { ownBrowser: true as const } : {}),
              ...(kind === "given" ? { given: true as const } : {}),
            }));
      const mac = await app(
        snapshot({
          account: ada as never,
          deployments: [old],
          mainComputer: standing({
            startNew: {
              deploymentId: old.id,
              computerName: "Studio Mac",
              computerKind: "mac",
              lastSeenAt: "2026-12-01T12:00:00.000Z",
            },
          }),
        }),
        {
          cloudComputerRead: async () => ({ ok: true, data: { ...base.data, computers } }),
          cloudComputerAct: async () => {
            throw new Error("Unexpected action");
          },
        },
      );
      try {
        await act(async () => mac.button("Can’t wake it?").click());
        await act(async () => mac.button("Start new on this computer…").click());
        const text = document.querySelector('[role="dialog"]')?.textContent ?? "";
        expect(text).toContain(
          kind === "given"
            ? "Your Cloud Computer isn’t deleted."
            : "Your Cloud Computer isn’t deleted, and its subscription goes on until you delete it in Cloud Computer settings.",
        );
        expect(text).not.toContain("sets it up as your new");
        expect(text).not.toContain("files on it outside Opensteer");
        expect(text.includes("subscription goes on")).toBe(kind !== "given");
        expect(
          text.includes("Any browser and sign-ins on your Cloud Computer will be deleted."),
        ).toBe(kind === "waiting-for-opensteer" || kind === "preparing");
        expect(text).not.toContain(browserLoss);
      } finally {
        await mac.close();
      }
    },
  );

  it.each([
    ["ended-to-given", "before"],
    ["ended-to-given", "after"],
    ["given-to-paid", "before"],
    ["given-to-paid", "after"],
  ] as const)(
    "reader hole 5: Cloud updates %s transition cleanly (%s)",
    async (transition, order) => {
      const cloud = cloudRow("offline");
      const base = await new MockCloudComputerAccount("ready", cloud.id).read();
      if (!base.ok) throw new Error("Expected a ready computer");
      const paidView = base.data.computers[0]!;
      const givenView = { ...paidView, given: true as const };
      const firstComputers =
        transition === "ended-to-given" ? [endedComputer(cloud.id)] : [givenView];
      const nextComputers = transition === "ended-to-given" ? [givenView] : [paidView];
      const dialogGate = Promise.withResolvers<void>();
      const started = vi.spyOn(CloudComputerClient.prototype, "start");
      let reads = 0;
      const mac = await app(
        snapshot({
          account: ada as never,
          deployments: [cloud],
          mainComputer: standing({
            startNew: {
              deploymentId: cloud.id,
              computerName: "k7q2",
              computerKind: "cloud-computer",
              lastSeenAt: "2026-12-01T12:00:00.000Z",
            },
          }),
        }),
        {
          cloudComputerRead: async () => {
            reads++;
            if (reads === 2) {
              await dialogGate.promise;
              return { ok: true, data: { ...base.data, computers: firstComputers } };
            }
            if (reads === 3) return { ok: true, data: { ...base.data, computers: nextComputers } };
            return { ok: true, data: { ...base.data, computers: firstComputers } };
          },
          cloudComputerAct: async () => {
            throw new Error("Unexpected action");
          },
        },
      );
      try {
        const store = started.mock.contexts[0];
        if (!(store instanceof CloudComputerClient)) throw new Error("Expected the window client");
        await act(async () => mac.button("Still not working?").click());
        await act(async () => mac.button("Start new on this computer…").click());
        if (order === "before") await act(async () => dialogGate.resolve());
        await act(async () => store.refresh());
        if (order === "after") await act(async () => dialogGate.resolve());
        const text = document.querySelector('[role="dialog"]')?.textContent ?? "";
        if (transition === "ended-to-given") {
          expect(text).toContain("The Cloud Computer itself isn’t deleted.");
          expect(text).not.toContain("subscription goes on");
          expect(text).not.toContain("Your subscription ended.");
          expect(text).not.toContain(browserLoss);
        } else {
          expect(text).toContain(
            "The Cloud Computer itself isn’t deleted, and its subscription goes on until you delete it in Cloud Computer settings.",
          );
          expect(text).toContain(browserLoss);
        }
      } finally {
        started.mockRestore();
        dialogGate.resolve();
        await mac.close();
      }
    },
  );

  it.each([
    ["mac-left-to-deleted", "before"],
    ["mac-left-to-deleted", "after"],
    ["mac-empty-to-left", "before"],
    ["mac-empty-to-left", "after"],
    ["mac-empty-to-waiting", "before"],
    ["mac-empty-to-waiting", "after"],
    ["cloud-empty-to-paid", "before"],
    ["cloud-empty-to-paid", "after"],
  ] as const)(
    "reader hole 6: applies newer window poll after a succeeded dialog read (%s, %s)",
    async (scenario, order) => {
      const target = cloudRow("offline");
      const readyBase = await new MockCloudComputerAccount("ready", target.id).read();
      const lapsedBase = await new MockCloudComputerAccount("lapsed", target.id).read();
      const waitingBase = await new MockCloudComputerAccount("waiting", target.id).read();
      if (!readyBase.ok || !lapsedBase.ok || !waitingBase.ok)
        throw new Error("Expected mock Cloud Computer lists");
      const isCloud = scenario.startsWith("cloud-");
      const leftList = lapsedBase.data.computers.map((view) => ({ ...view, left: true as const }));
      const firstComputers = scenario === "mac-left-to-deleted" ? leftList : [];
      const nextComputers =
        scenario === "mac-left-to-deleted"
          ? [
              {
                id: mockCloudComputerId,
                egress: "unavailable" as const,
                status: "deleted" as const,
              },
            ]
          : scenario === "mac-empty-to-left"
            ? leftList
            : scenario === "mac-empty-to-waiting"
              ? waitingBase.data.computers
              : readyBase.data.computers;
      const dialogGate = Promise.withResolvers<void>();
      const started = vi.spyOn(CloudComputerClient.prototype, "start");
      let reads = 0;
      const mac = await app(
        snapshot({
          account: ada as never,
          deployments: [target],
          mainComputer: standing({
            startNew: {
              deploymentId: target.id,
              computerName: isCloud ? "k7q2" : "Studio Mac",
              computerKind: isCloud ? "cloud-computer" : "mac",
              lastSeenAt: "2026-12-01T12:00:00.000Z",
            },
          }),
        }),
        {
          cloudComputerRead: async () => {
            reads++;
            if (reads === 2) {
              await dialogGate.promise;
              return { ok: true, data: { ...readyBase.data, computers: firstComputers } };
            }
            if (reads === 3)
              return { ok: true, data: { ...readyBase.data, computers: nextComputers } };
            return { ok: true, data: { ...readyBase.data, computers: firstComputers } };
          },
          cloudComputerAct: async () => {
            throw new Error("Unexpected action");
          },
        },
      );
      try {
        const store = started.mock.contexts[0];
        if (!(store instanceof CloudComputerClient)) throw new Error("Expected the window client");
        await act(async () =>
          mac.button(isCloud ? "Still not working?" : "Can’t wake it?").click(),
        );
        await act(async () => mac.button("Start new on this computer…").click());
        if (order === "before") await act(async () => dialogGate.resolve());
        await act(async () => store.refresh());
        if (order === "after") await act(async () => dialogGate.resolve());
        const text = document.querySelector('[role="dialog"]')?.textContent ?? "";
        if (scenario === "mac-left-to-deleted") {
          expect(text).not.toContain(browserLoss);
        } else if (scenario === "mac-empty-to-left") {
          expect(text).toContain(browserLoss);
        } else if (scenario === "mac-empty-to-waiting") {
          expect(text).toContain(
            "Your Cloud Computer isn’t deleted, and its subscription goes on until you delete it in Cloud Computer settings.",
          );
          expect(text).toContain(
            "Any browser and sign-ins on your Cloud Computer will be deleted.",
          );
          expect(text).not.toContain("sets it up as your new");
          expect(text).not.toContain("files on it outside Opensteer");
        } else {
          expect(text).toContain("subscription goes on");
          expect(text).toContain(browserLoss);
          expect(text).not.toContain("couldn’t check");
        }
      } finally {
        started.mockRestore();
        dialogGate.resolve();
        await mac.close();
      }
    },
  );

  it.each(["cloud", "mac"] as const)(
    "reader hole 7: failed dialog read ignores a stale pre-dialog window poll (%s)",
    async (kind) => {
      const target = cloudRow("offline");
      const readyBase = await new MockCloudComputerAccount("ready", target.id).read();
      const lapsedBase = await new MockCloudComputerAccount("lapsed", target.id).read();
      if (!readyBase.ok || !lapsedBase.ok) throw new Error("Expected mock Cloud Computer lists");
      const staleComputers =
        kind === "cloud"
          ? readyBase.data.computers
          : lapsedBase.data.computers.map((view) => ({ ...view, left: true as const }));
      const preDialogPoll = Promise.withResolvers<void>();
      const started = vi.spyOn(CloudComputerClient.prototype, "start");
      let reads = 0;
      const mac = await app(
        snapshot({
          account: ada as never,
          deployments: [target],
          mainComputer: standing({
            startNew: {
              deploymentId: target.id,
              computerName: kind === "cloud" ? "k7q2" : "Studio Mac",
              computerKind: kind === "cloud" ? "cloud-computer" : "mac",
              lastSeenAt: "2026-12-01T12:00:00.000Z",
            },
          }),
        }),
        {
          cloudComputerRead: async () => {
            reads++;
            if (reads === 1) {
              await preDialogPoll.promise;
              return { ok: true, data: { ...readyBase.data, computers: staleComputers } };
            }
            if (reads === 2) {
              return { ok: false, failure: { kind: "unavailable", message: "Unavailable" } };
            }
            return { ok: true, data: { ...readyBase.data, computers: staleComputers } };
          },
          cloudComputerAct: async () => {
            throw new Error("Unexpected action");
          },
        },
      );
      try {
        const store = started.mock.contexts[0];
        if (!(store instanceof CloudComputerClient)) throw new Error("Expected the window client");
        await act(async () =>
          mac.button(kind === "cloud" ? "Still not working?" : "Can’t wake it?").click(),
        );
        await act(async () => mac.button("Start new on this computer…").click());
        // Pre-dialog in-flight poll resolves with newer === false: must be ignored!
        await act(async () => preDialogPoll.resolve());
        const text = document.querySelector('[role="dialog"]')?.textContent ?? "";
        expect(text).toContain("couldn’t check");
        expect(text).not.toContain("isn’t deleted");
        expect(text).not.toContain("subscription goes on");
        expect(text).not.toContain(browserLoss);
        expect(text).toContain("could");
        // A genuinely newer poll (started after subscribe) DOES update the dialog.
        await act(async () => store.refresh());
        const updated = document.querySelector('[role="dialog"]')?.textContent ?? "";
        expect(updated).toContain(browserLoss);
        expect(updated).not.toContain("couldn’t check");
      } finally {
        started.mockRestore();
        preDialogPoll.resolve();
        await mac.close();
      }
    },
  );

  it.each([
    ["waiting", "before", "deleted-first"],
    ["waiting", "after", "deleted-first"],
    ["waiting", "before", "live-first"],
    ["waiting", "after", "live-first"],
    ["unmatched", "before", "deleted-first"],
    ["unmatched", "after", "deleted-first"],
    ["unmatched", "before", "live-first"],
    ["unmatched", "after", "live-first"],
  ] as const)(
    "reader round 2 sure 1: deleted tracked Cloud Computer never hides a live second computer (%s, %s, %s)",
    async (secondKind, order, listOrder) => {
      const cloud = cloudRow("offline");
      const otherDeployment = createId("deployment");
      const secondId = CloudComputerIdSchema.parse("cc_00000000-0000-4000-8000-0000000000c2");
      const readyBase = await new MockCloudComputerAccount("ready", cloud.id).read();
      const waitingBase = await new MockCloudComputerAccount("waiting", cloud.id).read();
      if (!readyBase.ok || !waitingBase.ok) throw new Error("Expected mock Cloud Computer lists");
      const deletedFirst = {
        id: mockCloudComputerId,
        egress: "unavailable" as const,
        status: "deleted" as const,
      };
      const liveSecond =
        secondKind === "waiting"
          ? { ...waitingBase.data.computers[0]!, id: secondId }
          : { ...readyBase.data.computers[0]!, id: secondId, deploymentId: otherDeployment };
      const nextComputers =
        listOrder === "deleted-first" ? [deletedFirst, liveSecond] : [liveSecond, deletedFirst];
      const dialogGate = Promise.withResolvers<void>();
      const started = vi.spyOn(CloudComputerClient.prototype, "start");
      let reads = 0;
      const mac = await app(
        snapshot({
          account: ada as never,
          deployments: [cloud],
          mainComputer: standing({
            startNew: {
              deploymentId: cloud.id,
              computerName: "k7q2",
              computerKind: "cloud-computer",
              lastSeenAt: "2026-12-01T12:00:00.000Z",
            },
          }),
        }),
        {
          cloudComputerRead: async () => {
            reads++;
            if (reads === 2) {
              await dialogGate.promise;
              return readyBase;
            }
            if (reads === 3)
              return { ok: true, data: { ...readyBase.data, computers: nextComputers } };
            return readyBase;
          },
          cloudComputerAct: async () => {
            throw new Error("Unexpected action");
          },
        },
      );
      try {
        const store = started.mock.contexts[0];
        if (!(store instanceof CloudComputerClient)) throw new Error("Expected the window client");
        await act(async () => mac.button("Still not working?").click());
        await act(async () => mac.button("Start new on this computer…").click());
        if (order === "before") await act(async () => dialogGate.resolve());
        await act(async () => store.refresh());
        if (order === "after") await act(async () => dialogGate.resolve());
        const text = document.querySelector('[role="dialog"]')?.textContent ?? "";
        expect(text).not.toContain("This Cloud Computer is already deleted.");
        if (secondKind === "waiting") {
          expect(text).toContain(
            "Your Cloud Computer isn’t deleted, and its subscription goes on until you delete it in Cloud Computer settings.",
          );
          expect(text).toContain(
            "Any browser and sign-ins on your Cloud Computer will be deleted.",
          );
        } else {
          expect(text).not.toContain("isn’t deleted");
          expect(text).toContain(
            "couldn’t check billing or whether this Cloud Computer is deleted",
          );
          expect(text).toContain("could be deleted");
        }
      } finally {
        started.mockRestore();
        dialogGate.resolve();
        await mac.close();
      }
    },
  );

  it.each([
    ["static-cancelled-return", "before"],
    ["deleted-tracked-with-unmatched-live", "before"],
    ["deleted-tracked-with-unmatched-live", "after"],
  ] as const)(
    "reader round 2 sure 2: unmatched live Cloud Computer on Mac warns unavailable instead of silence (%s, %s)",
    async (scenario, order) => {
      const old = cloudRow("offline");
      const secondId = CloudComputerIdSchema.parse("cc_00000000-0000-4000-8000-0000000000c2");
      const lapsedBase = await new MockCloudComputerAccount("lapsed", old.id).read();
      if (!lapsedBase.ok) throw new Error("Expected mock Cloud Computer list");
      const leftList = lapsedBase.data.computers.map((view) => ({ ...view, left: true as const }));
      const unmatchedLive = {
        id: scenario === "static-cancelled-return" ? mockCloudComputerId : secondId,
        egress: "assigned" as const,
        status: "needs_attention" as const,
        reason: "Opensteer didn’t finish moving here.",
      };
      const firstComputers = scenario === "static-cancelled-return" ? [unmatchedLive] : leftList;
      const nextComputers = [
        { id: mockCloudComputerId, egress: "unavailable" as const, status: "deleted" as const },
        unmatchedLive,
      ];
      const dialogGate = Promise.withResolvers<void>();
      const started = vi.spyOn(CloudComputerClient.prototype, "start");
      let reads = 0;
      const mac = await app(
        snapshot({
          account: ada as never,
          deployments: [old],
          mainComputer: standing({
            startNew: {
              deploymentId: old.id,
              computerName: "Studio Mac",
              computerKind: "mac",
              lastSeenAt: "2026-12-01T12:00:00.000Z",
            },
          }),
        }),
        {
          cloudComputerRead: async () => {
            reads++;
            if (reads === 2) {
              await dialogGate.promise;
              return { ok: true, data: { ...lapsedBase.data, computers: firstComputers } };
            }
            if (reads === 3)
              return { ok: true, data: { ...lapsedBase.data, computers: nextComputers } };
            return { ok: true, data: { ...lapsedBase.data, computers: firstComputers } };
          },
          cloudComputerAct: async () => {
            throw new Error("Unexpected action");
          },
        },
      );
      try {
        const store = started.mock.contexts[0];
        if (!(store instanceof CloudComputerClient)) throw new Error("Expected the window client");
        await act(async () => mac.button("Can’t wake it?").click());
        await act(async () => mac.button("Start new on this computer…").click());
        if (scenario === "static-cancelled-return") {
          await act(async () => dialogGate.resolve());
        } else {
          if (order === "before") await act(async () => dialogGate.resolve());
          await act(async () => store.refresh());
          if (order === "after") await act(async () => dialogGate.resolve());
        }
        const text = document.querySelector('[role="dialog"]')?.textContent ?? "";
        expect(text).toContain(
          "We couldn’t check whether you have a Cloud Computer. Check Cloud Computer settings before you continue.",
        );
        expect(text).toContain(
          "If you have a Cloud Computer, starting new could delete its browser and sign-ins.",
        );
      } finally {
        started.mockRestore();
        dialogGate.resolve();
        await mac.close();
      }
    },
  );

  it.each(["owner-suspended", "canceled", "own-browser", "given"] as const)(
    "reader round 2 likely 6: suspended waiting Cloud Computer warns browser goes on turn-on or switch (%s)",
    async (kind) => {
      const old = cloudRow("offline");
      const base = await new MockCloudComputerAccount("waiting", old.id).read();
      if (!base.ok) throw new Error("Expected a waiting computer");
      const suspendedWaiting = {
        id: mockCloudComputerId,
        egress: "assigned" as const,
        status: "suspended" as const,
        adoptsDeploymentId: old.id,
        reason: kind === "canceled" ? "Your subscription ended." : "Suspended by you.",
        reasonCode:
          kind === "canceled"
            ? ("cloud-computer-billing-problem" as const)
            : ("cloud-computer-owner-suspended" as const),
        ...(kind === "canceled" ? { canResubscribe: true as const } : {}),
        ...(kind === "own-browser" ? { ownBrowser: true as const } : {}),
        ...(kind === "given" ? { given: true as const } : {}),
      };
      const mac = await app(
        snapshot({
          account: ada as never,
          deployments: [old],
          mainComputer: standing({
            startNew: {
              deploymentId: old.id,
              computerName: "Studio Mac",
              computerKind: "mac",
              lastSeenAt: "2026-12-01T12:00:00.000Z",
            },
          }),
        }),
        {
          cloudComputerRead: async () => ({
            ok: true,
            data: { ...base.data, computers: [suspendedWaiting] },
          }),
          cloudComputerAct: async () => {
            throw new Error("Unexpected action");
          },
        },
      );
      try {
        await act(async () => mac.button("Can’t wake it?").click());
        await act(async () => mac.button("Start new on this computer…").click());
        const text = document.querySelector('[role="dialog"]')?.textContent ?? "";
        expect(text).not.toContain(browserLoss);
        expect(
          text.includes(
            "Any browser and sign-ins on your Cloud Computer will be deleted if you turn it back on or switch to it.",
          ),
        ).toBe(kind === "owner-suspended" || kind === "canceled");
        expect(text.includes("subscription goes on")).toBe(
          kind === "owner-suspended" || kind === "own-browser",
        );
      } finally {
        await mac.close();
      }
    },
  );

  it("says why the account's one Opensteer can't open, by what it runs on, even with no row to show", async () => {
    // Its computer never set up a way in from elsewhere: no row, and no sleep advice either.
    const hidden = createId("deployment");
    const mac = await app(
      snapshot({
        account: ada as never,
        deployments: [],
        mainComputer: standing({
          elsewhere: {
            cantOpen: "unreachable",
            deploymentId: hidden,
            kind: "computer",
            name: "Studio",
          },
        }),
      }),
    );
    expect(mac.text()).toContain("Your computer can’t be reached");
    expect(mac.text()).toContain("Open Opensteer on it and sign in");
    expect(mac.text()).not.toContain("asleep");
    expect(mac.text()).not.toContain("Can’t wake it?");
    await mac.close();

    // A Cloud Computer that doesn't answer isn't responding: it never sleeps.
    const cloud = cloudRow("offline");
    const onCloud = await app(
      snapshot({
        account: ada as never,
        deployments: [cloud],
        mainComputer: standing({
          elsewhere: {
            cantOpen: "not-responding",
            deploymentId: cloud.id,
            kind: "cloud",
            name: "Cloud Computer",
          },
        }),
      }),
    );
    expect(onCloud.text()).toContain("Your Cloud Computer isn’t responding");
    expect(onCloud.text()).not.toContain("asleep");
    await onCloud.close();

    // One the account's list says is stopped is stopped, not silent.
    const stopped = await app(
      snapshot({
        account: ada as never,
        deployments: [cloud],
        mainComputer: standing({
          elsewhere: {
            cantOpen: "cloud-stopped",
            cloudReason: "You suspended this Cloud Computer.",
            deploymentId: cloud.id,
            kind: "cloud",
            name: "Cloud Computer",
          },
        }),
      }),
    );
    expect(stopped.text()).toContain("Your Cloud Computer is stopped");
    // What its own page says of it, as the website says it.
    expect(stopped.text()).toContain("You suspended this Cloud Computer.");
    expect(stopped.text()).not.toContain("isn’t responding");
    expect(stopped.text()).not.toContain("asleep");
    await stopped.close();
  });

  it("offers no Start new while the main computer is only asleep", async () => {
    const cloud = cloudRow("offline");
    const mac = await app(
      snapshot({
        account: ada as never,
        deployments: [cloud],
        mainComputer: standing({
          elsewhere: { deploymentId: cloud.id, name: "Cloud Computer" },
          startNew: null,
        }),
      }),
    );
    expect(mac.text()).toContain("Your computer is asleep");
    await act(async () => mac.button("Can’t wake it?").click());
    expect(mac.text()).toContain("Can’t wake it?");
    expect(mac.text()).not.toContain("Start new on this computer");
    await mac.close();
  });

  it.each([
    ["chooser", "Choose which Opensteer to open"],
    ["device sign-in", "Sign in again to keep using this computer"],
    ["move problem", "Sign in to Opensteer to finish switching"],
    ["sign out", "Sign in so your phone and other computers can reach your agents."],
    ["failed handoff", "This computer couldn’t finish joining after the move."],
  ] as const)("uncovers %s at once during a switch", async (screen, expected) => {
    const first = { ...accessDeployment("needs-sign-in"), name: "Studio" };
    const second = { ...accessDeployment("idle"), id: createId("deployment"), name: "Other" };
    const mac = await app(
      snapshot({ account: ada as never, mainComputer: standing({ handoff: "pending" }) }),
      {
        getLocalExecutionStatus: async () =>
          ({
            deploymentId: first.id,
            membership: {
              generation: 3,
              runnerId: createId("runner"),
              state: "active",
              sessionState: "sign-in-again",
            },
            runner: {
              detail: null,
              enrolled: true,
              environmentId: null,
              runnerId: null,
              state: "ready",
            },
          }) as never,
      },
    );
    const picture = () => document.querySelector(".still-window");
    try {
      // The window left its old Host while that Host still said it was moving.
      keepWindowStill({
        getSnapshot: () =>
          ({
            connection: "connected",
            session: "authenticated",
            machines: [],
            loadedResources: ["machine", "environment", "harness", "harness-catalog"],
            mainComputer: mockMainComputerStatus("moving-packing"),
          }) as never,
        subscribe: () => () => undefined,
      })();
      const moving = (problem: "sign-in" | null) =>
        standing({ move: { kind: "change", step: "fetching", until: null, problem } });
      await mac.emit(snapshot({ account: ada as never, mainComputer: moving(null), revision: 2 }));
      expect(picture()).not.toBeNull();
      await mac.emit(
        snapshot({
          account:
            screen === "sign out" ? { available: true, status: "signed-out" } : (ada as never),
          deployments: [first, second],
          selectedDeploymentId: screen === "device sign-in" ? first.id : null,
          mainComputer:
            screen === "move problem"
              ? moving("sign-in")
              : screen === "failed handoff"
                ? standing({ handoff: "failed" })
                : standing(),
          revision: 3,
        }),
      );
      expect(picture()).toBeNull();
      expect(mac.container.textContent).toContain(expected);
    } finally {
      showWindow();
      await mac.close();
    }
  });

  it.each([
    ["for a minute at most", "Can't reach your computer"],
    ["until it refuses this computer", "This connection was refused."],
  ])("keeps its last picture while the next computer isn't up yet, %s", async (_until, says) => {
    const refused = cloudRow("offline");
    const place = {
      ...refused,
      failure: { code: "timed-out", detail: "No answer yet.", retryable: true },
    };
    const seen = (more: Partial<DeploymentAccessSnapshot>, revision: number) =>
      snapshot({ account: ada as never, mainComputer: standing(), ...more, revision });
    const mac = await app(seen({ mainComputer: standing({ handoff: "pending" }) }, 1));
    const picture = () => document.querySelector(".still-window");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      keepWindowStill({
        getSnapshot: () =>
          ({
            connection: "connected",
            session: "authenticated",
            machines: [],
            loadedResources: ["machine", "environment", "harness", "harness-catalog"],
            mainComputer: mockMainComputerStatus("moving-packing"),
          }) as never,
        subscribe: () => () => undefined,
      })();
      // Not listed, then listed and starting, on the computer that was left or on any other.
      await mac.emit(seen({ deployments: [] }, 2));
      expect(picture()).not.toBeNull();
      await mac.emit(seen({ deployments: [place] }, 3));
      expect(picture()).not.toBeNull();
      await mac.emit(seen({ deployments: [place], selectedDeploymentId: place.id }, 4));
      expect(picture()).not.toBeNull();
      if (says === refused.failure!.detail)
        await mac.emit(seen({ deployments: [refused], selectedDeploymentId: place.id }, 5));
      else await act(async () => vi.advanceTimersByTime(60_000));
      expect(picture()).toBeNull();
      expect(mac.text()).toContain(says);
      expect(mac.text()).toContain("Try again");
    } finally {
      showWindow();
      vi.useRealTimers();
      await mac.close();
    }
  });

  it("says only what a switch to this computer waits for when it is opened in the middle of it", async () => {
    let revision = 1;
    const moving = (problem: NonNullable<Standing["move"]>["problem"], more = {}) =>
      snapshot({
        account: ada as never,
        mainComputer: standing({
          move: { kind: "change", step: "fetching", until: null, problem, ...more },
        }),
        revision: revision++,
      });
    const heading = () => document.querySelector("h1")?.textContent;
    const mac = await app(moving(null));
    expect(heading()).toBe("Switching to this computer…");

    // While it waits for the person nothing says that it switches, and the button is beside it.
    await mac.emit(moving("sign-in"));
    expect(heading()).toBe("Sign in to Opensteer to finish switching");
    expect(mac.text()).not.toContain("Switching to this computer");
    await act(async () => mac.button("Sign in").click());
    expect(mac.bridge.reauthorize).toHaveBeenCalledTimes(1);

    await mac.emit(moving("space", { neededBytes: 2_400_000_000 }));
    expect(heading()).toContain("This computer needs at least 2.4 GB free to finish.");
    await mac.emit(moving("download"));
    await act(async () => mac.button("Try again").click());
    expect(mac.bridge.retryMoveHere).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".pop-up")).toBeNull();
    await mac.close();
  });

  it("says that Opensteer switches computers, for a minute, until the other one can be opened", async () => {
    let revision = 1;
    const ready = { ...cloudRow(), availableActions: ["select" as const] };
    const starting = { ...cloudRow("offline"), id: ready.id };
    const left = (deployments: DeploymentAccessDeployment[], handoff?: "pending") =>
      snapshot({
        account: ada as never,
        deployments,
        mainComputer: standing(handoff ? { handoff } : {}),
        revision: revision++,
      });
    const heading = () => document.querySelector("h1")?.textContent;
    // The window was in this Opensteer, which has the same number wherever it runs.
    const mac = await app({ ...left([ready]), selectedDeploymentId: ready.id });
    await mac.emit(left([], "pending"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // The account still names this computer, or no longer: there is nothing to set up here.
      await mac.emit(left([]));
      expect(heading()).toBe("Opensteer is switching computers");
      expect(mac.text()).toContain("It’ll be back in a moment.");
      const buttons = [...mac.container.querySelectorAll("button")].map((one) => one.textContent);
      expect(buttons).toEqual(["Switch account"]);
      // It is listed there, and starts.
      await mac.emit(left([starting]));
      expect(heading()).toBe("Opensteer is switching computers");
      await act(async () => vi.advanceTimersByTime(60_000));
      expect(heading()).toBe("Opensteer isn’t available right now");
      expect(mac.button("Try again")).toBeDefined();
      // Up again within the minute, it opens by itself.
      await mac.emit(left([], "pending"));
      await mac.emit(left([starting]));
      expect(mac.bridge.select).not.toHaveBeenCalled();
      await mac.emit(left([ready]));
      expect(mac.bridge.select).toHaveBeenCalledWith({ deploymentId: ready.id });
    } finally {
      vi.useRealTimers();
      await mac.close();
    }
  });

  it("opens by itself again once Opensteer moved here, though this window was in it before", async () => {
    let revision = 1;
    const place: DeploymentAccessDeployment = { ...cloudRow(), availableActions: ["select"] };
    const seen = (overrides: Partial<Standing>, selected = false) =>
      snapshot({
        account: ada as never,
        deployments: [place],
        ...(selected ? { selectedDeploymentId: place.id } : {}),
        mainComputer: standing({ here: "main", ...overrides }),
        revision: revision++,
      });
    const mac = await app(seen({ here: "none" }, true));
    await mac.emit(
      seen({
        here: "none",
        move: { kind: "change", step: "adopting", until: null, problem: null },
      }),
    );
    expect(mac.text()).toContain("Switching to this computer…");
    expect(mac.bridge.select).not.toHaveBeenCalled();
    await mac.emit(seen({}));
    await vi.waitFor(() =>
      expect(mac.bridge.select).toHaveBeenCalledExactlyOnceWith({ deploymentId: place.id }),
    );
    await mac.close();
  });

  it("says once, in one sentence, what happened to the main computer", async () => {
    const mac = await app(
      snapshot({
        account: ada as never,
        mainComputer: standing({ notice: { kind: "move-stopped", computerName: null } }),
      }),
    );
    expect(mac.text()).toContain("Opensteer stays where it was. Nothing on this computer changed.");
    await act(async () =>
      document.querySelector<HTMLElement>('.pop-up [aria-label="Close"]')!.click(),
    );
    expect(mac.bridge.dismissMainComputerNotice).toHaveBeenCalledTimes(1);
    await mac.emit(
      snapshot({
        account: ada as never,
        mainComputer: standing({
          notice: { kind: "start-new-later", computerName: null, until: null },
        }),
        revision: 10,
      }),
    );
    expect(mac.text()).toContain("You can start new on this computer soon.");
    // Start new, asked before a sign-in it needed, came back after it: what came of it is said.
    await mac.emit(
      snapshot({
        account: ada as never,
        mainComputer: standing({
          notice: { kind: "start-new-failed", computerName: null, until: null },
        }),
        revision: 11,
      }),
    );
    expect(mac.text()).toContain("Opensteer couldn’t start new on this computer. Try again.");
    await mac.close();
  });

  it("tells a Mac with its own account-less Opensteer what happens to it before adding it", async () => {
    const cloud = cloudRow();
    const mac = await app(
      snapshot({
        account: ada as never,
        deployments: [cloud],
        mainComputer: standing({
          elsewhere: { deploymentId: cloud.id, name: "Cloud Computer" },
          here: "unlinked",
          hereName: "Studio Mac",
        }),
      }),
    );
    expect(mac.text()).toContain("Add this computer");
    expect(mac.text()).toContain(
      "Your agents run on your other computer. Add this computer to use them here too.",
    );
    expect(mac.text()).toContain("Studio Mac, the Opensteer already on this computer, stops.");
    expect(mac.text()).toContain("Its tasks and files stay on this computer. Nothing is deleted.");
    expect(mac.bridge.addThisMac).not.toHaveBeenCalled();
    expect(mac.button("Continue").className).toContain("btn--primary");
    await act(async () => mac.button("Continue").click());
    expect(mac.bridge.addThisMac).toHaveBeenCalledExactlyOnceWith({ deploymentId: cloud.id });
    expect(mac.bridge.signOut).not.toHaveBeenCalled();
    await mac.close();
  });

  it("switches accounts from the frame, through the one sign-out dialog", async () => {
    const cloud = cloudRow("offline");
    const mac = await app(
      snapshot({
        account: ada as never,
        deployments: [cloud],
        mainComputer: standing({
          elsewhere: { deploymentId: cloud.id, name: "Cloud Computer" },
          here: "unlinked",
          hereName: "Studio Mac",
        }),
      }),
    );
    expect(mac.text()).toContain(ada.email);
    await act(async () => mac.button("Switch account").click());
    expect(mac.bridge.signOut).not.toHaveBeenCalled();
    // Even before joining, the app can hold unsent drafts.
    await vi.waitFor(() => expect(mac.text()).toContain("Sign out of Opensteer?"));
    expect(mac.text()).toContain("You may lose unsent drafts and their attachments in this app.");
    expect(mac.text()).not.toContain("Your browser will open");
    await act(async () => mac.button("Sign out").click());
    expect(mac.bridge.signOut).toHaveBeenCalledTimes(1);
    expect(mac.bridge.signIn).not.toHaveBeenCalled();
    expect(mac.bridge.addThisMac).not.toHaveBeenCalled();
    await mac.close();
  });

  it("waits while the main computer sleeps, and opens Opensteer once it answers", async () => {
    const asleep = cloudRow("offline");
    const first = snapshot({
      account: ada as never,
      deployments: [asleep],
      mainComputer: standing({ elsewhere: { deploymentId: asleep.id, name: "Cloud Computer" } }),
    });
    const mac = await app(first);
    expect(mac.text()).toContain("Your computer is asleep");
    expect(mac.text()).toContain("Wake it to use your agents.");
    expect(mac.text()).not.toContain("another");
    expect(mac.bridge.addThisMac).not.toHaveBeenCalled();
    await mac.emit(snapshot({ ...first, deployments: [cloudRow()], revision: 4 }));
    await vi.waitFor(() =>
      expect(mac.bridge.addThisMac).toHaveBeenCalledExactlyOnceWith({ deploymentId: asleep.id }),
    );
    await mac.close();
  });

  it("can sign out while waiting and forgets the request to add this computer", async () => {
    const asleep = cloudRow("offline");
    const first = snapshot({
      account: ada as never,
      deployments: [asleep],
      mainComputer: standing({ elsewhere: { deploymentId: asleep.id, name: "Cloud Computer" } }),
    });
    const mac = await app(first);
    // Asked to add once already, before it fell asleep.
    localStorage.setItem(
      "opensteer.add-this-mac.v1",
      JSON.stringify({ deploymentId: asleep.id, issuer: ada.issuer, subject: ada.subject }),
    );
    await act(async () => mac.button("Switch account").click());
    await vi.waitFor(() => expect(mac.button("Sign out")).toBeTruthy());
    await act(async () => mac.button("Sign out").click());
    expect(mac.bridge.signOut).toHaveBeenCalledOnce();
    expect(mac.bridge.signIn).not.toHaveBeenCalled();
    expect(localStorage.getItem("opensteer.add-this-mac.v1")).toBeNull();
    await mac.close();
  });

  it("asks which account should use a computer another account set up, naming no one", async () => {
    const mac = await app(
      snapshot({ account: bea as never, mainComputer: standing({ here: "other-account" }) }),
    );
    await vi.waitFor(() => expect(mac.text()).toContain("Which account should use this computer?"));
    expect(mac.text()).toContain(
      "Another account already set up Opensteer here. Its agents are paused.",
    );
    expect(mac.text()).toContain("bea@example.test");
    for (const gone of [ada.email, "Where should your agents run?", "belongs to"])
      expect(mac.text()).not.toContain(gone);
    // Two answers side by side, each naming what it does.
    const choices = [...mac.container.querySelectorAll(".account-choice")];
    expect(choices.map((choice) => choice.querySelector("h2")?.textContent)).toEqual([
      "The other account",
      "Your account",
    ]);
    expect(mac.button("Sign in with it")).toBeTruthy();
    expect(mac.button("Use my account…").className).toContain("btn--primary");
    await mac.close();
  });

  it("starts fresh here with your account only once that is confirmed", async () => {
    const mac = await app(
      snapshot({ account: bea as never, mainComputer: standing({ here: "other-account" }) }),
    );
    await vi.waitFor(() => expect(mac.button("Use my account…")).toBeTruthy());
    expect(mac.bridge.personalDataReset.prepareErase).not.toHaveBeenCalled();
    // Closed without moving: the plan goes with it.
    await act(async () => mac.button("Use my account…").click());
    await vi.waitFor(() => expect(mac.bridge.personalDataReset.prepareErase).toHaveBeenCalled());
    expect(mac.text()).toContain("Use your account on this computer?");
    expect(mac.text()).toContain(
      "The other account’s tasks and files move to a folder here. Nothing is deleted.",
    );
    expect(mac.text()).toContain("Opensteer restarts, then you set up yours.");
    await act(async () => mac.button("Cancel").click());
    expect(mac.bridge.personalDataReset.cancelErase).toHaveBeenCalledTimes(1);
    await act(async () => mac.button("Use my account…").click());
    await vi.waitFor(() =>
      expect(mac.bridge.personalDataReset.prepareErase).toHaveBeenCalledTimes(2),
    );
    // Nothing is deleted, so nothing is red.
    await vi.waitFor(() => expect(mac.button("Move and restart").disabled).toBe(false));
    expect(mac.button("Move and restart").className).toContain("btn--primary");
    await act(async () => mac.button("Move and restart").click());
    expect(mac.bridge.personalDataReset.startFresh).toHaveBeenCalledTimes(1);
    expect(mac.bridge.createPersonalDeployment).not.toHaveBeenCalled();
    expect(mac.bridge.signOut).not.toHaveBeenCalled();
    expect(mac.bridge.signIn).not.toHaveBeenCalled();
    await mac.close();
  });

  it("signs out to use the account that set this computer up", async () => {
    const mac = await app(
      snapshot({ account: bea as never, mainComputer: standing({ here: "other-account" }) }),
    );
    await vi.waitFor(() => expect(mac.button("Sign in with it")).toBeTruthy());
    await act(async () => mac.button("Sign in with it").click());
    expect(mac.bridge.signOut).toHaveBeenCalledOnce();
    expect(mac.bridge.signIn).not.toHaveBeenCalled();
    expect(mac.bridge.personalDataReset.prepareErase).not.toHaveBeenCalled();
    await mac.close();
  });

  it("adds this computer to the account's Opensteer elsewhere without a word about another account's here", async () => {
    const cloud = cloudRow();
    const mac = await app(
      snapshot({
        account: bea as never,
        deployments: [cloud],
        mainComputer: standing({
          elsewhere: { deploymentId: cloud.id, name: "Cloud Computer" },
          here: "other-account",
        }),
      }),
    );
    expect(mac.text()).toContain("Opening Opensteer…");
    expect(mac.text()).not.toContain("Nothing is deleted");
    expect(mac.text()).not.toContain("other account");
    expect(mac.bridge.addThisMac).toHaveBeenCalledExactlyOnceWith({ deploymentId: cloud.id });
    await mac.close();
  });
});

describe("which entry screen stands in front", () => {
  const signedIn = {
    available: true,
    issuer: "https://accounts.opensteer.test",
    status: "signed-in",
    subject: "acct_a",
  } as never;
  const main = (overrides: Record<string, unknown> = {}) =>
    ({
      accountKnown: true,
      elsewhere: null,
      here: "main",
      hereName: "Studio Mac",
      online: true,
      ...overrides,
    }) as never;

  it("lets an expired sign-in on the main computer keep its window, and opens on the plain welcome after a Sign out", () => {
    const personalId = createId("deployment");
    const selected = {
      deployments: [{ ...accessDeployment("connected"), ...personalSummary(personalId) }],
      selectedDeploymentId: personalId,
    };
    expect(
      entryGate(
        snapshot({
          ...selected,
          account: { available: true, detail: "Sign in again.", status: "error" },
          mainComputer: main(),
        }),
      ),
    ).toBeNull();
    expect(
      entryGate(
        snapshot({
          account: { available: true, status: "signed-out" },
          mainComputer: main({ here: "parked" }),
        }),
      ),
    ).toEqual({ kind: "sign-in", offline: false, variant: "welcome" });
  });

  it("keeps a stopped host out of a previously selected remote workspace after an offline sign-out", () => {
    const remote = { ...accessDeployment("connected"), onThisComputer: false };
    expect(
      entryGate(
        snapshot({
          account: { available: true, detail: "Couldn’t confirm sign-out.", status: "error" },
          deployments: [remote],
          mainComputer: main({ here: "parked" }),
          selectedDeploymentId: remote.id,
        }),
      ),
    ).toEqual({ kind: "sign-in", offline: false, variant: "welcome" });
  });

  it("treats another account's Opensteer here as nothing of the signed-in account's", () => {
    const theirs = { here: "other-account", hereName: null };
    const elsewhere = { deploymentId: createId("deployment"), name: "Office Mac" };
    expect(
      entryGate(snapshot({ account: signedIn, mainComputer: main({ ...theirs, elsewhere }) })),
    ).toEqual({ kind: "add-this-mac", replacing: false });
    expect(
      entryGate(
        snapshot({ account: signedIn, mainComputer: main({ ...theirs, accountKnown: false }) }),
      ),
    ).toEqual({ kind: "checking" });
    // Read, and the account has none: the choice of computer, which the picker shows.
    expect(entryGate(snapshot({ account: signedIn, mainComputer: main(theirs) }))).toBeNull();
  });

  it("goes straight in for a set-up main computer and for a Mac already in an Opensteer", () => {
    const personalId = createId("deployment");
    expect(
      entryGate(
        snapshot({
          account: signedIn,
          deployments: [{ ...accessDeployment("connected"), ...personalSummary(personalId) }],
          mainComputer: main(),
          selectedDeploymentId: personalId,
        }),
      ),
    ).toBeNull();
    const joined = { ...accessDeployment("connected"), source: "account" as const };
    expect(
      entryGate(
        snapshot({
          account: signedIn,
          deployments: [joined],
          mainComputer: main({ here: "none", hereName: null }),
          selectedDeploymentId: joined.id,
        }),
      ),
    ).toBeNull();
  });

  it("lets the person choose before adding this computer when an older account lists several", () => {
    const startNew = {
      deploymentId: createId("deployment"),
      computerName: "Office Mac",
      lastSeenAt: "2026-06-01T00:00:00.000Z",
    };
    for (const here of ["none", "unlinked"] as const)
      expect(
        entryGate(
          snapshot({
            account: signedIn,
            mainComputer: main({ choose: true, elsewhere: null, here, hereName: null, startNew }),
          }),
        ),
      ).toBeNull();
  });

  it("keeps both Add screens away during a former main computer's handoff", () => {
    const target = accessDeployment("connected");
    const standing = main({
      here: "none",
      hereName: null,
      elsewhere: { deploymentId: target.id, name: "Office Mac" },
      handoff: "pending",
    });
    for (const selectedDeploymentId of [null, target.id])
      expect(
        entryGate(
          snapshot({
            account: signedIn,
            mainComputer: standing,
            deployments: [target],
            selectedDeploymentId,
          }),
        ),
      ).toEqual({ kind: "handoff", failed: false });
    expect(
      entryGate(snapshot({ account: signedIn, mainComputer: main({ handoff: "failed" }) })),
    ).toEqual({ kind: "handoff", failed: true });
  });

  it("never asks a Mac that was the main computer until Opensteer moved away to be added again", () => {
    const elsewhere = { deploymentId: createId("deployment"), name: "Office Mac" };
    const moved = { elsewhere, here: "none", hereName: null };
    expect(entryGate(snapshot({ account: signedIn, mainComputer: main(moved) }))).toEqual({
      kind: "add-this-mac",
      replacing: false,
    });
    expect(
      entryGate(snapshot({ account: signedIn, mainComputer: main({ ...moved, joined: true }) })),
    ).toBeNull();
  });

  it("puts what this computer kept in front only while the Opensteer it moved away from is silent", () => {
    const deploymentId = createId("deployment");
    const gate = (status: "offline" | "ready", keptFrom?: string) =>
      entryGate(
        snapshot({
          account: signedIn,
          deployments: [
            { ...accessDeployment("idle"), id: deploymentId, statusInfo: { reason: null, status } },
          ],
          selectedDeploymentId: deploymentId,
          mainComputer: main({
            here: "none",
            hereName: null,
            joined: true,
            startNew: {
              deploymentId,
              computerName: "Cloud Computer",
              computerKind: "cloud-computer",
              lastSeenAt: "2026-12-01T12:00:00.000Z",
              ...(keptFrom ? { keptFrom } : {}),
            },
          }),
        }),
      );
    const kept = "2026-11-30T12:00:00.000Z";
    expect(gate("offline", kept)).toEqual({ kind: "add-this-mac", replacing: false });
    expect(gate("ready", kept)).toBeNull();
    // Any other device keeps its own words for a computer that sleeps.
    expect(gate("offline")).toBeNull();
  });

  it("puts Start new in front once the account's main computer hasn't been heard from in time", () => {
    const startNew = {
      deploymentId: createId("deployment"),
      computerName: "Office Mac",
      lastSeenAt: "2026-12-01T12:00:00.000Z",
    };
    const gone = { here: "none", hereName: null, joined: true, startNew };
    expect(entryGate(snapshot({ account: signedIn, mainComputer: main(gone) }))).toEqual({
      kind: "add-this-mac",
      replacing: false,
    });
    expect(
      entryGate(
        snapshot({
          account: signedIn,
          mainComputer: main({ here: "unlinked", hereName: "Studio Mac", startNew }),
        }),
      ),
    ).toEqual({ kind: "add-this-mac", replacing: true });
    // An older app's Restore offer is not a Start new one.
    expect(
      entryGate(
        snapshot({
          account: signedIn,
          mainComputer: main({
            here: "none",
            hereName: null,
            joined: true,
            restore: { ...startNew, lastBackupAt: null },
          }),
        }),
      ),
    ).toBeNull();
  });

  it("waits for the account's list before offering anything to a signed-in Mac with nothing on it", () => {
    expect(
      entryGate(
        snapshot({
          account: signedIn,
          mainComputer: main({ accountKnown: false, here: "none", hereName: null }),
        }),
      ),
    ).toEqual({ kind: "checking" });
    // This Mac's own list can't be read, so the account's never becomes known: the next screen
    // says why, where waiting would never end.
    expect(
      entryGate(
        snapshot({
          account: signedIn,
          mainComputer: main({ accountKnown: false, here: "none", hereName: null }),
          personalSetup: personalStatus({
            issue: {
              code: "directory-invalid",
              component: "desktop",
              detail: "Opensteer couldn’t read its files on this Mac.",
              repairAction: "restore-permissions",
            },
            state: "repair-required",
            step: null,
          }),
        }),
      ),
    ).toBeNull();
    // Read, and empty: the choice of computer, which the picker shows.
    expect(
      entryGate(
        snapshot({ account: signedIn, mainComputer: main({ here: "none", hereName: null }) }),
      ),
    ).toBeNull();
  });

  it("shows nothing new in a build with no account, or before main reports the standing", () => {
    expect(
      entryGate(
        snapshot({ account: { available: false, status: "signed-out" }, mainComputer: main() }),
      ),
    ).toBeNull();
    expect(entryGate(snapshot({ account: { available: true, status: "signed-out" } }))).toBeNull();
  });
});

it("offers an Update button on pre-shell client-too-old blocks instead of a dead-end screen", async () => {
  const newerMac: DeploymentAccessDeployment = {
    ...accessDeployment("offline"),
    name: "Studio Mac",
    onThisComputer: false,
    source: "account",
    failure: {
      code: "client-too-old",
      detail: "Update Opensteer to connect to this computer.",
      retryable: false,
    },
  };
  const access = snapshot({
    account: { available: true, status: "signed-in", email: "alex@example.com" },
    deployments: [newerMac],
    selectedDeploymentId: newerMac.id,
  });
  let current = {
    status: "idle" as const,
    channel: "stable" as const,
    latestVersion: null,
    currentVersion: "0.1.800",
    availableVersion: null as string | null,
    downloadPercent: null,
    failed: null,
    unavailableReason: null,
  };
  let push!: (next: typeof current) => void;
  const update = vi.fn(async (mode: "check" | "stage" | "install") => {
    if (mode === "check") {
      current = { ...current, status: "available" as never, availableVersion: "0.1.825" };
      push(current);
    }
    return current;
  });
  const bridge = {
    cancel: async () => undefined,
    checkDeployments: async () => undefined,
    getDeploymentAccessSnapshot: async () => access,
    getLocalExecutionStatus: async () => ({
      deploymentId: newerMac.id,
      membership: null,
      runner: { detail: null, status: "stopped" },
    }),
    onDeploymentAccessSnapshotChanged: () => () => undefined,
    onHostWebSocketEvent: () => () => undefined,
    onLocalExecutionStatusChanged: () => () => undefined,
    onNotificationActivated: () => () => undefined,
    openExternalUrl: vi.fn(async () => ({ opened: true as const })),
    passkeys: { available: async () => false, present: async () => undefined },
    signOut: async () => undefined,
    updates: {
      get: vi.fn(async () => current),
      onChanged: (listener: (state: typeof current) => void) => {
        push = listener;
        return () => undefined;
      },
      setChannel: vi.fn(async () => current),
      update,
    },
  } as unknown as OpensteerDesktopBridge;

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<DesktopApp bridge={bridge} />));
    await vi.waitFor(() => expect(update).toHaveBeenCalledWith("check"));
    expect(container.textContent).toContain("Update Opensteer");
    expect(container.textContent).toContain("Studio Mac needs a newer version of this app.");
    const labels = () => [...container.querySelectorAll("button")].map((b) => b.textContent);
    await vi.waitFor(() => expect(labels()).toContain("Update to 0.1.825"));
    expect(labels()).toContain("Sign out…");

    const updateButton = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Update to 0.1.825",
    );
    await act(async () => updateButton?.click());
    // The question shows on this early screen too, and nothing installs before the answer.
    const restart = await vi.waitFor(() => {
      const found = [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")].find(
        (b) => b.textContent === "Restart",
      );
      expect(found).toBeDefined();
      return found!;
    });
    expect(update).toHaveBeenLastCalledWith("check");
    await act(async () => restart.click());
    expect(update).toHaveBeenLastCalledWith("install");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it.each([
  [
    "company-attach",
    "This computer belongs to the company at opensteer.acme.com, so it can only use an Opensteer that joined it.",
  ],
  ["company-folder", "Someone other than an administrator can change the System folder."],
])("says why a locked computer can't open an Opensteer (%s)", async (code, sentence) => {
  const refused: DeploymentAccessDeployment = {
    ...accessDeployment("offline"),
    name: "Studio Mac",
    onThisComputer: false,
    source: "account",
    failure: { code, detail: sentence, retryable: false },
  };
  const access = snapshot({
    account: { available: true, status: "signed-in", email: "alex@example.com" },
    deployments: [refused],
    selectedDeploymentId: refused.id,
  });
  const retry = vi.fn(async () => undefined);
  const bridge = {
    getDeploymentAccessSnapshot: async () => access,
    onHostWebSocketEvent: () => () => undefined,
    getLocalExecutionStatus: async () => ({
      deploymentId: refused.id,
      membership: null,
      runner: {
        detail: "",
        enrolled: false,
        environmentId: null,
        runnerId: null,
        state: "disabled",
      },
      schemaVersion: 1,
    }),
    onDeploymentAccessSnapshotChanged: () => () => undefined,
    onLocalExecutionStatusChanged: () => () => undefined,
    onNotificationActivated: () => () => undefined,
    retry,
  } as unknown as OpensteerDesktopBridge;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<DesktopApp bridge={bridge} />));
    await vi.waitFor(() => expect(container.textContent).toContain(sentence));
    const button = (label: string) =>
      [...container.querySelectorAll("button")].find((entry) => entry.textContent === label);
    expect(button("Sign out…")).toBeDefined();
    // Another company's Opensteer says the same each time; the folder can be repaired.
    if (code === "company-attach") expect(button("Try again")).toBeUndefined();
    else {
      await act(async () => button("Try again")!.click());
      expect(retry).toHaveBeenCalledOnce();
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("updates a Home that is older than this app from here instead of a dead-end screen", async () => {
  const olderMac: DeploymentAccessDeployment = {
    ...accessDeployment("offline"),
    name: "Studio Mac",
    onThisComputer: false,
    source: "account",
    failure: {
      code: "host-too-old",
      detail: "This Opensteer is older than this app. Update Opensteer on its computer.",
      retryable: false,
    },
  };
  const access = snapshot({
    account: { available: true, status: "signed-in", email: "alex@example.com" },
    deployments: [olderMac],
    selectedDeploymentId: olderMac.id,
  });
  const request = vi.fn(async () => ({ ok: false, failure: "conflict" }) as const);
  let reads = 0;
  const bridge = {
    cancel: async () => undefined,
    checkDeployments: async () => undefined,
    deploymentUpdates: {
      cancel: async () => undefined,
      request,
      status: () =>
        reads++ > 0
          ? new Promise(() => undefined)
          : Promise.resolve({
              ok: true,
              data: {
                supported: true,
                operation: null,
                revision: "1",
                state: {
                  availableVersion: "0.1.825",
                  channel: "stable",
                  currentVersion: "0.1.800",
                  downloadPercent: null,
                  failed: null,
                  latestVersion: "0.1.825",
                  status: "available",
                  unavailableReason: null,
                },
              },
            }),
    },
    getDeploymentAccessSnapshot: async () => access,
    getLocalExecutionStatus: async () => ({
      deploymentId: olderMac.id,
      membership: null,
      runner: { detail: null, status: "stopped" },
    }),
    onDeploymentAccessSnapshotChanged: () => () => undefined,
    onHostWebSocketEvent: () => () => undefined,
    onLocalExecutionStatusChanged: () => () => undefined,
    onNotificationActivated: () => () => undefined,
    signOut: async () => undefined,
  } as unknown as OpensteerDesktopBridge;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const press = async (label: string) => {
    const button = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
    if (!button) throw new Error(`No ${label} in ${container.textContent}`);
    await act(async () => button.click());
  };
  try {
    await act(async () => root.render(<DesktopApp bridge={bridge} />));
    await vi.waitFor(() => expect(container.textContent).toContain("Update to 0.1.825"));
    expect(container.querySelector("h1")?.textContent).toBe("Update Opensteer");
    expect(container.textContent).toContain("Studio Mac runs an older Opensteer than this app.");
    expect(container.textContent).not.toContain("couldn’t start");
    await press("Update to 0.1.825");
    await press("Update");
    expect(request).toHaveBeenCalledWith({
      deploymentId: olderMac.id,
      request: expect.objectContaining({ intent: { action: "update" } }),
    });
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("wires mainComputerAsleep into the remote Host connection (true vs false)", async () => {
  vi.useFakeTimers();
  const remoteId = createId("deployment");
  const remoteSummary = DesktopDeploymentSummarySchema.parse({
    access: "connect",
    activeOrigin: "https://studio.connect.opensteer.test",
    canonicalOrigin: "http://127.0.0.1:8787",
    id: remoteId,
    kind: "personal",
    lastUsedAt: null,
    name: "Studio Mac",
    onThisComputer: false,
    routes: [
      { kind: "canonical", origin: "http://127.0.0.1:8787", selected: false },
      { kind: "direct", origin: "https://studio.connect.opensteer.test", selected: true },
    ],
  });
  const remoteRow = (
    asleep: boolean,
    computer: string | null = "Studio Mac",
  ): DeploymentAccessDeployment => ({
    ...accessDeployment("connected"),
    computer,
    ...remoteSummary,
    ...(asleep ? { mainComputerAsleep: true } : {}),
    source: "account",
  });
  // Opened before the account's list said which computer it is.
  let access = snapshot({
    deployments: [remoteRow(false, null)],
    selectedDeploymentId: remoteId,
  });
  const listeners = new Set<(next: DeploymentAccessSnapshot) => void>();
  const bridge = {
    cancel: async () => undefined,
    checkDeployments: async () => undefined,
    getDeploymentAccessSnapshot: async () => access,
    getLocalExecutionStatus: async () => ({
      deploymentId: remoteId,
      membership: null,
      runner: { detail: null, status: "stopped" },
    }),
    hostFetch: async () => {
      throw new Error("network unreachable");
    },
    onDeploymentAccessSnapshotChanged: (listener: (next: DeploymentAccessSnapshot) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onHostWebSocketEvent: () => () => undefined,
    onLocalExecutionStatusChanged: () => () => undefined,
    onNotificationActivated: () => () => undefined,
    openHostWebSocket: async () => {
      throw new Error("network unreachable");
    },
    passkeys: { available: async () => false, present: async () => undefined },
  } as unknown as OpensteerDesktopBridge;

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<DesktopApp bridge={bridge} />));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_500);
    });
    expect(container.textContent).toContain("Can't reach your computer");
    const listed = async (row: DeploymentAccessDeployment, revision: number) => {
      access = snapshot({ deployments: [row], revision, selectedDeploymentId: remoteId });
      await act(async () => {
        for (const listener of listeners) listener(access);
        await vi.advanceTimersByTimeAsync(100);
      });
    };
    await listed(remoteRow(false), 2);
    // Awake in the directory -> unreachable is a network outage, not asleep.
    expect(container.textContent).toContain("Can't reach Studio Mac");
    expect(container.textContent).not.toContain("Studio Mac is asleep");

    // Directory reports mainComputerAsleep: true -> connection switches to asleep.
    await listed(remoteRow(true), 3);
    expect(container.textContent).toContain("Studio Mac is asleep");
    expect(container.textContent).toContain("Wake it to use your agents.");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  }
});
