// @vitest-environment happy-dom

import {
  clientLoginId,
  type ClientConnection,
  type ClientConnectionState,
} from "@opensteer/client/connections";
import { HostClientRequestError, type HostClient } from "@opensteer/client/host";
import type { ComputerUseView } from "@opensteer/client/integrations";
import type { IntegrationDefinitionSummary } from "@opensteer/integration-core/adapter";
import { hostApi, type ComputerUseSessionSummary, type MachineSummary } from "@opensteer/protocol";
import type { DesktopOpenComputerUsePermissionsPanelResult } from "@opensteer/protocol/desktop";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComputerUseBlock, type ComputerUseLocalActions } from "./computer-use-section.js";
import { localSession } from "../use-action.js";

const mac = "rnr_11111111-1111-4111-8111-111111111111";
const setupRequestId = "00000000-0000-4000-8000-000000000007";
const notes = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: "APPLECOMP1" };
const preview = { bundleId: "com.apple.Preview", displayName: "Preview", teamId: "APPLECOMP1" };
const safari = { bundleId: "com.apple.Safari", displayName: "Safari", teamId: "APPLECOMP1" };
const mountedRoots: Root[] = [];
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  for (const root of mountedRoots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("ComputerUseBlock", () => {
  it("prioritizes an offline Mac over approval-key setup", async () => {
    const { container } = await mount({
      local: null,
      view: view({ state: { kind: "offline" } }),
    });
    expect(container.textContent).toContain("Studio is offline.");
    expect(container.textContent).not.toContain("App approvals need setup.");
  });

  it("offers Add app and automatic approval from a remote owner session", async () => {
    const { container } = await mount({ local: null, view: view({}) });
    expect(button(container, "Add app")).not.toBeNull();
    expect(radio(container, "automatic").disabled).toBe(false);
  });

  it("points a remote viewer at the Mac instead of offering the panel", async () => {
    const { container } = await mount({
      local: null,
      view: view({
        state: {
          kind: "permission-required",
          missing: ["accessibility"],
          permissions: { accessibility: "denied", screenRecording: "granted" },
        },
      }),
    });
    expect(container.querySelectorAll(".computer-use__grant--done")).toHaveLength(1);
    expect(button(container, "Set up on this Mac")).toBeNull();
    expect(container.textContent).toContain(
      "Set up from Studio. In the Opensteer desktop app there, open Settings → Devices → Studio.",
    );
  });

  it("says why a build that is not Developer ID signed cannot set up computer use", async () => {
    const { container } = await mount({
      local: localActions({
        openPermissions: async () => ({ opened: false, reason: "unsigned-build" }),
      }),
      view: view({
        state: {
          kind: "permission-required",
          missing: ["accessibility"],
          permissions: { accessibility: "denied", screenRecording: "granted" },
        },
      }),
    });
    await click(button(container, "Set up on this Mac"));
    expect(container.querySelector("[role=alert]")?.textContent).toBe(
      "This build isn’t signed with a Developer ID, so it can’t set up computer use. See apps/desktop/README.md.",
    );
  });

  it("shows why the setup panel did not open", async () => {
    const { container } = await mount({
      local: localActions({
        openPermissions: async () => {
          throw new Error(
            "The Computer use permissions panel could not load the bundled application.",
          );
        },
      }),
      view: view({
        state: {
          kind: "permission-required",
          missing: ["accessibility"],
          permissions: { accessibility: "denied", screenRecording: "granted" },
        },
      }),
    });
    await click(button(container, "Set up on this Mac"));
    expect(container.querySelector("[role=alert]")?.textContent).toBe(
      "Couldn't confirm System Settings opened.",
    );
  });

  it("keeps the latest setup attempt's answer when an earlier one settles last", async () => {
    const first = deferred<DesktopOpenComputerUsePermissionsPanelResult>();
    const second = deferred<DesktopOpenComputerUsePermissionsPanelResult>();
    const attempts = [first, second];
    const { container } = await mount({
      local: localActions({
        openPermissions: () => {
          const attempt = attempts.shift();
          if (!attempt) throw new Error("unexpected setup attempt");
          return attempt.promise;
        },
      }),
      view: view({
        state: {
          kind: "permission-required",
          missing: ["accessibility"],
          permissions: { accessibility: "denied", screenRecording: "granted" },
        },
      }),
    });
    await click(button(container, "Set up on this Mac"));
    await click(button(container, "Set up on this Mac"));
    await act(async () => second.resolve({ opened: true }));
    await act(async () => first.reject(new Error("The first panel could not open.")));
    expect(container.querySelector("[role=alert]")).toBeNull();
  });

  it("confirms automatic approval with the Host from any device", async () => {
    const dispatch = vi.fn(async (command: { type: string }) => ({
      type: command.type,
      request: { id: setupRequestId },
    }));
    const { container } = await mount({ dispatch, local: null, view: view({}) });
    await click(radio(container, "automatic"));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "integration.computer.setup.request",
        input: { kind: "policy", appApproval: "automatic", runnerId: mac },
      }),
    );
    await click(button(dialog(), "Always allow"));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "integration.computer.setup.respond",
        setupRequestId,
        decision: "allow",
      }),
    );
  });

  it("does not fetch review details before a remote owner opens one", async () => {
    const review = vi.fn(async () => reviewResult());
    const { container } = await mount({
      local: null,
      rpc: { "integration.computer.setup.review": review },
      view: view({}),
    });
    expect(review).not.toHaveBeenCalled();
    expect(button(container, "Add app")).not.toBeNull();
  });

  it("turns automatic off from anywhere, at once", async () => {
    const dispatch = vi.fn(async (command: { type: string }) => ({
      appApproval: "ask",
      type: command.type,
    }));
    const refresh = vi.fn(async () => undefined);
    const { container } = await mount({
      dispatch,
      local: null,
      refresh,
      view: view({ appApproval: "automatic", apps: [row(notes)] }),
    });
    expect(container.textContent).toContain(
      "Apps appear below as agents use them. Block one to keep agents out of it.",
    );
    expect(radio(container, "ask").disabled).toBe(false);

    await click(radio(container, "ask"));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        input: { appApproval: "ask", runnerId: mac },
        type: "integration.computer.policy.set",
      }),
    );
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("removes an app under Ask for each app in one click, busy until the Host answers", async () => {
    const answer = deferred<{ type: string }>();
    const dispatch = vi.fn(async () => answer.promise);
    const onChanged = vi.fn(async () => undefined);
    const { container } = await mount({
      dispatch,
      onChanged,
      view: view({ apps: [row(notes), row(preview)] }),
    });
    expect(container.textContent).toContain("Can see and control");
    expect(button(container, "Block Notes")).toBeNull();

    await click(button(container, "Remove Notes"));
    expect(document.querySelector(".dialog")).toBeNull();
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: "con_notes", type: "integration.disconnect" }),
    );
    const removing = button(container, "Remove Notes");
    expect(removing?.textContent).toBe("Removing…");
    expect(removing?.disabled).toBe(true);
    expect(button(container, "Remove Preview")?.disabled).toBe(true);

    await act(async () => answer.resolve({ type: "integration.disconnect" }));
    expect(onChanged).toHaveBeenCalledOnce();
    expect(button(container, "Remove Notes")?.textContent).toBe("Remove");
  });

  it("blocks an app under automatic approval and shows it blocked with a way back", async () => {
    const dispatch = vi.fn(async (command: { type: string }) => ({
      request: { id: setupRequestId },
      type: command.type,
    }));
    const { container } = await mount({
      dispatch,
      local: null,
      view: view({
        appApproval: "automatic",
        apps: [row(notes), { ...row(safari, "read"), blocked: true }],
      }),
    });
    const blocked = container.querySelector(".computer-use__app--blocked");
    expect(blocked?.textContent).toContain("Safari");
    expect(blocked?.querySelector(".chip")?.textContent).toBe("Blocked");
    expect(button(container, "Remove Notes")).toBeNull();

    await click(button(container, "Block Notes"));
    expect(document.querySelector(".dialog")).toBeNull();
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "con_notes",
        type: "integration.computer.app.block",
      }),
    );

    await click(button(container, "Unblock"));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          access: "read",
          app: safari,
          definitionId: "macos-app",
          kind: "app",
          runnerId: mac,
        },
        type: "integration.computer.setup.request",
      }),
    );
    await click(button(dialog(), "Always allow"));
  });

  it("lets a remote owner review a blocked app before unblocking", async () => {
    const dispatch = vi.fn(async (command: { type: string }) => ({
      type: command.type,
      request: { id: setupRequestId },
    }));
    const { container } = await mount({
      dispatch,
      local: null,
      view: view({ apps: [{ ...row(safari), blocked: true }] }),
    });
    await click(button(container, "Unblock"));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "integration.computer.setup.request" }),
    );
    await click(button(dialog(), "Not now"));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "integration.computer.setup.respond", decision: "deny" }),
    );
  });

  it("adds an app in one choice: the access on its row opens the native approval directly", async () => {
    const onChanged = vi.fn(async () => undefined);
    const dispatch = vi.fn(async (command: { type: string }) => ({
      request: { id: setupRequestId },
      type: command.type,
    }));
    const installed = vi.fn(async () => ({
      data: {
        apps: [notes, preview].map((identity) => ({ identity, running: false })),
        total: 2,
      },
      ok: true,
    }));
    const { container } = await mount({
      dispatch,
      local: null,
      onChanged,
      rpc: { "integration.computer.apps.installed": installed },
      view: view({ apps: [row(notes, "read")] }),
    });

    await click(button(container, "Add app"));
    await settle();
    expect(installed).toHaveBeenCalledWith(
      {
        icons: true,
        limit: 50,
        offset: 0,
        query: "",
        runnerId: mac,
      },
      { signal: expect.any(AbortSignal) },
    );
    const candidates = [...dialog().querySelectorAll<HTMLElement>(".computer-use__list > li")];
    // Notes is already approved, so it is listed as such and offers no choice.
    expect(
      candidates.map((element) => [
        element.textContent,
        [...element.querySelectorAll("button")].map((choice) => choice.textContent),
      ]),
    ).toEqual([
      [expect.stringContaining("Approved · Can see"), []],
      [expect.stringContaining("Preview"), ["Can see", "Can see and control"]],
    ]);
    expect(candidates[1]?.querySelector('[role="group"]')?.getAttribute("aria-label")).toBe(
      "Add Preview",
    );

    await click(button(candidates[1] ?? dialog(), "Can see"));
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          access: "read",
          app: preview,
          definitionId: "macos-app",
          kind: "app",
          runnerId: mac,
        },
        type: "integration.computer.setup.request",
      }),
    );
    await click(button(dialog(), "Always allow"));
    expect(onChanged).toHaveBeenCalledOnce();
    expect(document.querySelector(".dialog")).toBeNull();
  });

  it("adds a Windows app from the driver's listing and asks for it by its own identity", async () => {
    const notepad = {
      platform: "windows" as const,
      kind: "desktop" as const,
      appUserModelId: null,
      packageFamily: null,
      executableIdentity: "c:\\windows\\system32\\notepad.exe",
      publisherIdentity: "CN=Microsoft Windows",
      displayName: "Notepad",
    };
    const paint = {
      ...notepad,
      executableIdentity: "c:\\windows\\system32\\mspaint.exe",
      displayName: "Paint",
    };
    const dispatch = vi.fn(async (command: { type: string }) => ({
      request: { id: setupRequestId },
      type: command.type,
    }));
    // A Windows or Linux computer's apps travel in `desktopApps`; `apps` lists none.
    const installed = vi.fn(async () => ({
      data: {
        apps: [],
        desktopApps: [notepad, paint].map((identity) => ({ identity, running: false })),
        total: 2,
      },
      ok: true,
    }));
    const { container } = await mount({
      dispatch,
      local: null,
      rpc: { "integration.computer.apps.installed": installed },
      view: view({
        apps: [
          {
            access: "read",
            blocked: false,
            connectionId: "con_notepad",
            identity: notepad,
            inUse: false,
          },
        ],
        desktop: {
          view: "ready",
          act: "ready",
          remedyCodes: [],
          sharedDesktopInput: true,
        },
      } as Partial<ComputerUseView>),
    });

    // Add app is offered on Windows and Linux too, not only on a Mac.
    await click(button(container, "Add app"));
    await settle();
    expect(dialog().querySelector("input[type=search]")?.getAttribute("placeholder")).toBe(
      "Search apps on this computer",
    );
    const candidates = [...dialog().querySelectorAll<HTMLElement>(".computer-use__list > li")];
    expect(
      candidates.map((element) => [
        element.textContent,
        [...element.querySelectorAll("button")].map((choice) => choice.textContent),
      ]),
    ).toEqual([
      [expect.stringContaining("Approved · Can see"), []],
      [expect.stringContaining("Paint"), ["Can see", "Can see and control"]],
    ]);

    await click(button(candidates[1] ?? dialog(), "Can see and control"));
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          access: "read-write",
          app: null,
          desktopApp: paint,
          definitionId: "macos-app",
          kind: "app",
          runnerId: mac,
        },
        type: "integration.computer.setup.request",
      }),
    );
  });

  it.each([182, 260, 1_000])(
    "asks for a Windows app whose executable path is %i characters within the Host's key limit",
    async (length) => {
      const directory = "c:\\program files\\";
      const file = "\\tool.exe";
      const executableIdentity = `${directory}${"a".repeat(length - directory.length - file.length)}${file}`;
      expect(executableIdentity).toHaveLength(length);
      const tool = {
        platform: "windows" as const,
        kind: "desktop" as const,
        appUserModelId: null,
        packageFamily: null,
        executableIdentity,
        publisherIdentity: "CN=Example Tools",
        displayName: "Deep Tool",
      };
      const dispatch = vi.fn(async (command: { type: string }) => ({
        request: { id: setupRequestId },
        type: command.type,
      }));
      const installed = vi.fn(async () => ({
        data: { apps: [], desktopApps: [{ identity: tool, running: false }], total: 1 },
        ok: true,
      }));
      const { container } = await mount({
        dispatch,
        local: null,
        rpc: { "integration.computer.apps.installed": installed },
        view: view({
          desktop: { view: "ready", act: "ready", remedyCodes: [], sharedDesktopInput: true },
        } as Partial<ComputerUseView>),
      });
      await click(button(container, "Add app"));
      await settle();
      const [candidate] = [...dialog().querySelectorAll<HTMLElement>(".computer-use__list > li")];
      await click(button(candidate ?? dialog(), "Can see and control"));
      expect(dispatch).toHaveBeenCalledOnce();
      const command = dispatch.mock.calls[0]![0] as unknown as {
        readonly idempotencyKey: string;
        readonly input: unknown;
      };
      expect(command.input).toMatchObject({ desktopApp: tool, kind: "app", runnerId: mac });
      expect(command.idempotencyKey.length).toBeLessThanOrEqual(255);
      expect(command.idempotencyKey.startsWith("computer-use:request:windows:desktop:")).toBe(true);
      // The very command the client sends is one the Host's dispatch schema accepts.
      expect(hostApi["commands.dispatch"].payload.safeParse(command).success).toBe(true);
    },
  );

  it("keeps a Mac app's approval request key exactly as it was", async () => {
    const dispatch = vi.fn(async (command: { type: string }) => ({
      request: { id: setupRequestId },
      type: command.type,
    }));
    const installed = vi.fn(async () => ({
      data: { apps: [{ identity: preview, running: false }], total: 1 },
      ok: true,
    }));
    const { container } = await mount({
      dispatch,
      local: null,
      rpc: { "integration.computer.apps.installed": installed },
      view: view({}),
    });
    await click(button(container, "Add app"));
    await settle();
    const [candidate] = [...dialog().querySelectorAll<HTMLElement>(".computer-use__list > li")];
    await click(button(candidate ?? dialog(), "Can see"));
    const command = dispatch.mock.calls[0]![0] as unknown as { readonly idempotencyKey: string };
    expect(command.idempotencyKey).toMatch(
      /^computer-use:request:com\.apple\.Preview:[0-9a-f-]{36}$/u,
    );
  });

  it("lists a Linux desktop's remedies as steps and what agents get there, with no macOS grant", async () => {
    const { container } = await mount({
      local: null,
      view: view({
        state: {
          kind: "permission-required",
          missing: [],
          permissions: null,
          detail: "Allow remote control in the desktop's sharing prompt.",
        },
        desktop: {
          view: "ready",
          act: "permission-required",
          remedyCodes: ["linux-portal-remote-desktop"],
          sharedDesktopInput: true,
          capabilities: { tree: true, screenshots: true, video: false, ownerViews: false },
        },
      }),
    });
    const remedies = [...container.querySelectorAll(".computer-use__remedies > li")];
    expect(remedies.map((step) => step.textContent)).toEqual([
      expect.stringContaining("Allow remote control"),
    ]);
    const abilities = [...container.querySelectorAll(".computer-use__abilities > li")];
    expect(
      abilities.map((ability) => [
        ability.querySelector(".computer-use__grant-text > span")?.textContent,
        ability.classList.contains("computer-use__grant--done"),
      ]),
    ).toEqual([
      ["App structure", true],
      ["Screenshots", true],
      ["Live video", false],
      ["Your own views", false],
    ]);
    // Never a macOS grant list on Windows or Linux.
    expect(container.textContent).not.toContain("Screen Recording");
    expect(container.textContent).not.toContain("Set up on this Mac");
  });

  it("raises a Wayland portal's consent prompt from its step, on the computer itself", async () => {
    const requestPermission = vi.fn(async () => ({
      accessibility: "granted",
      screenRecording: "granted",
    }));
    const openPermissions = vi.fn(async () => ({ opened: true as const }));
    const onChanged = vi.fn(async () => undefined);
    const wayland = view({
      state: {
        kind: "permission-required",
        missing: [],
        permissions: null,
        detail: "Allow screen sharing in the desktop's sharing prompt.",
      },
      desktop: {
        view: "permission-required",
        act: "permission-required",
        remedyCodes: ["linux-portal-screencast", "linux-portal-remote-desktop"],
        sharedDesktopInput: true,
      },
    });
    const { container } = await mount({
      local: { openPermissions, requestPermission },
      onChanged,
      view: wayland,
    });
    const steps = [...container.querySelectorAll<HTMLElement>(".computer-use__remedies > li")];
    expect(
      steps.map((step) =>
        [...step.querySelectorAll("button")].map(({ textContent }) => textContent),
      ),
    ).toEqual([["Open the sharing prompt"], ["Open the control prompt"]]);

    await click(button(steps[0]!, "Open the sharing prompt"));
    await settle();
    expect(requestPermission).toHaveBeenCalledWith("screen-recording");
    await click(button(steps[1]!, "Open the control prompt"));
    await settle();
    expect(requestPermission).toHaveBeenLastCalledWith("accessibility");
    expect(onChanged).toHaveBeenCalled();
    // Never the macOS panel on Windows or Linux.
    expect(openPermissions).not.toHaveBeenCalled();

    // A viewer anywhere else reads the steps; only the computer itself can raise its prompt.
    document.body.replaceChildren();
    const remote = await mount({ local: null, view: wayland });
    expect(remote.container.querySelectorAll(".computer-use__remedies button")).toHaveLength(0);
    expect(remote.container.textContent).toContain("Allow screen sharing");
  });

  it("offers no prompt for a remedy only the person's settings can change", async () => {
    const { container } = await mount({
      local: { openPermissions: vi.fn(), requestPermission: vi.fn() },
      view: view({
        desktop: {
          view: "permission-required",
          act: "permission-required",
          remedyCodes: ["linux-atspi-disabled", "windows-elevated-target"],
          sharedDesktopInput: true,
        },
      }),
    });
    expect(container.querySelectorAll(".computer-use__remedies > li")).toHaveLength(2);
    expect(container.querySelectorAll(".computer-use__remedies button")).toHaveLength(0);
  });

  it("keeps a Mac's block exactly as it was: no desktop steps or abilities", async () => {
    const { container } = await mount({
      view: view({
        state: {
          kind: "permission-required",
          missing: ["screen-recording"],
          permissions: { accessibility: "granted", screenRecording: "denied" },
        },
      }),
    });
    expect(container.querySelector(".computer-use__desktop")).toBeNull();
    expect(container.querySelectorAll(".computer-use__grants > li")).toHaveLength(2);
  });

  it("shows one dialog at a time: the review takes the picker's place, and closing it returns there", async () => {
    const onChanged = vi.fn(async () => undefined);
    const { container } = await mount({
      dispatch: async (command) => ({ type: command.type, request: { id: setupRequestId } }),
      local: null,
      onChanged,
      rpc: {
        "integration.computer.apps.installed": async () => ({
          ok: true,
          data: { apps: [{ identity: preview, running: false }], total: 1 },
        }),
      },
      view: view({}),
    });
    await click(button(container, "Add app"));
    await settle();
    const search = document.querySelector<HTMLInputElement>(
      '[aria-label="Search installed apps"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        search,
        "Prev",
      );
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();
    const candidate = document.querySelector<HTMLElement>(".computer-use__list > li")!;
    await click(button(candidate, "Can see and control"));
    await settle();
    // The review alone is open: nothing covers its Allow.
    const open = () => [...document.querySelectorAll<HTMLElement>(".dialog")];
    expect(open()).toHaveLength(1);
    expect(button(open()[0]!, "Always allow")).not.toBeNull();
    // Closed without a decision: back in the picker, as it was.
    await click(open()[0]!.querySelector<HTMLButtonElement>('[aria-label="Close"]'));
    await settle();
    expect(open()).toHaveLength(1);
    expect(open()[0]!.textContent).toContain(`Add an app on`);
    expect(
      document.querySelector<HTMLInputElement>('[aria-label="Search installed apps"]')?.value,
    ).toBe("Prev");
    const again = document.querySelector<HTMLElement>(".computer-use__list > li")!;
    expect(button(again, "Can see and control")?.disabled).toBe(false);
    expect(again.textContent).not.toContain("Couldn't confirm");
    expect(onChanged).not.toHaveBeenCalled();
    // Allowed: the review closes and so does the picker.
    await click(button(again, "Can see and control"));
    await settle();
    expect(open()).toHaveLength(1);
    await click(button(open()[0]!, "Always allow"));
    expect(document.querySelector(".dialog")).toBeNull();
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it("leaves the picker retryable when the helper cannot verify the app", async () => {
    const review = deferred<unknown>();
    const { container } = await mount({
      view: view({}),
      dispatch: async (command) => ({ type: command.type, request: { id: setupRequestId } }),
      rpc: {
        "integration.computer.apps.installed": async () => ({
          ok: true,
          data: { apps: [{ identity: preview, running: false }], total: 1 },
        }),
        "integration.computer.setup.review": () => review.promise,
      },
    });
    await click(button(container, "Add app"));
    await settle();
    const candidate = dialog().querySelector<HTMLElement>(".computer-use__list > li");
    if (!candidate) throw new Error("missing app");
    await click(button(candidate, "Can see"));
    expect(candidate.getAttribute("aria-busy")).toBe("true");
    await act(async () => review.reject(new Error("Can't verify this app right now.")));
    expect(candidate.textContent).toContain("Couldn't confirm this app was added.");
    expect(button(candidate, "Can see")?.disabled).toBe(false);
  });

  it("keeps the listed apps through an outage and rereads the current search on recovery", async () => {
    vi.useFakeTimers();
    let ready = true;
    const installed = vi.fn(async (input: unknown) => {
      if (!ready) throw new TypeError("Failed to fetch");
      const { query } = input as { query: string };
      return {
        data: {
          apps: [query ? preview : notes].map((identity) => ({ identity, running: false })),
          total: 1,
        },
        ok: true,
      };
    });
    const connection = switchableConnection();
    const { container } = await mount({
      connection: connection.connection,
      rpc: { "integration.computer.apps.installed": installed },
      view: view({}),
    });
    await click(button(container, "Add app"));
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    expect(dialog().textContent).toContain("Notes");
    ready = false;
    await act(async () => connection.set(false));
    const search = dialog().querySelector<HTMLInputElement>('input[type="search"]');
    if (!search) throw new Error("search missing");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(search, "pre");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    expect(dialog().querySelector('[role="alert"]')).toBeNull();
    expect(dialog().textContent).toContain("Notes");
    ready = true;
    await act(async () => connection.set(true));
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    expect(installed).toHaveBeenLastCalledWith(expect.objectContaining({ query: "pre" }), {
      signal: expect.any(AbortSignal),
    });
    expect(dialog().textContent).toContain("Preview");
    expect(dialog().querySelector('[role="alert"]')).toBeNull();
  });

  it("keeps the current picker search when its old answer fails after recovery", async () => {
    vi.useFakeTimers();
    const old = Promise.withResolvers<never>();
    const connection = switchableConnection();
    const installed = vi.fn(async (input: unknown, _options?: { signal: AbortSignal }) => ({
      ok: true,
      data: {
        apps: [{ identity: (input as { query: string }).query ? preview : notes, running: false }],
        total: 1,
      },
    }));
    const { container } = await mount({
      connection: connection.connection,
      rpc: { "integration.computer.apps.installed": installed },
      view: view({}),
    });
    await click(button(container, "Add app"));
    await act(async () => vi.runAllTimersAsync());
    installed.mockImplementationOnce(() => old.promise);
    const search = dialog().querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        search,
        "pre",
      );
      search.dispatchEvent(new Event("input", { bubbles: true }));
      await vi.runAllTimersAsync();
    });
    await act(async () => vi.runAllTimersAsync());
    expect(installed).toHaveBeenCalledTimes(2);
    const oldSignal = installed.mock.calls[1]?.[1]?.signal;
    await act(async () => connection.set(false));
    await act(async () => connection.set(true));
    await act(async () => old.reject(new TypeError("Failed to fetch")));
    expect(dialog().textContent).toContain("Preview");
    expect(dialog().querySelector('[role="alert"]')).toBeNull();
    expect(oldSignal?.aborted).toBe(true);
  });

  it("retries a failed next page and starts at page zero under a different login", async () => {
    const connection = switchableConnection();
    let rejectNext = true;
    const installed = vi.fn(async (input: unknown) => {
      const { offset } = input as { offset: number };
      if (offset !== 0 && rejectNext) {
        rejectNext = false;
        return { ok: false, error: { code: "internal", message: "Failed", retryable: false } };
      }
      return {
        ok: true,
        data: { apps: [{ identity: offset === 0 ? notes : preview, running: false }], total: 2 },
      };
    });
    const { container } = await mount({
      connection: connection.connection,
      rpc: { "integration.computer.apps.installed": installed },
      view: view({}),
    });
    await click(button(container, "Add app"));
    await settle();
    await click(button(dialog(), "Show more"));
    await settle();
    expect(dialog().querySelector('[role="alert"]')).not.toBeNull();
    await click(button(dialog(), "Show more"));
    await settle();
    expect(installed.mock.calls.map(([input]) => (input as { offset: number }).offset)).toEqual([
      0, 1, 1,
    ]);
    expect(dialog().textContent).toContain("Preview");
    await act(async () => connection.replaceLogin());
    await settle();
    expect(
      installed.mock.calls.slice(3).map(([input]) => (input as { offset: number }).offset),
    ).toEqual([0]);
    expect(dialog().textContent).toContain("Notes");
    expect(dialog().textContent).not.toContain("Preview");
  });

  it("searches and pages on the Mac rather than in the page", async () => {
    vi.useFakeTimers();
    const installed = vi.fn(async (input: unknown) => {
      const { offset, query } = input as { offset: number; query: string };
      return {
        data: {
          apps: [offset === 0 ? notes : preview].map((identity) => ({ identity, running: false })),
          total: query ? 1 : 2,
        },
        ok: true,
      };
    });
    const { container } = await mount({
      rpc: { "integration.computer.apps.installed": installed },
      view: view({}),
    });
    await click(button(container, "Add app"));
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    await click(button(dialog(), "Show more"));
    expect(installed).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 1, query: "" }), {
      signal: expect.any(AbortSignal),
    });
    expect(dialog().querySelectorAll(".computer-use__list > li")).toHaveLength(2);

    const search = dialog().querySelector<HTMLInputElement>('input[type="search"]');
    if (!search) throw new Error("search missing");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(search, "not");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    expect(installed).toHaveBeenLastCalledWith(
      expect.objectContaining({ offset: 0, query: "not" }),
      { signal: expect.any(AbortSignal) },
    );
    expect(button(dialog(), "Show more")).toBeNull();
  });

  it("names the task that asked for a pending app and declines it, as on the thread's card", async () => {
    const answer = deferred<{ type: string }>();
    const dispatch = vi.fn(async () => answer.promise);
    const request = {
      id: setupRequestId,
      threadId: "thr_00000000-0000-4000-8000-000000000001",
      threadTitle: "Plan the week",
    } as ComputerUseView["pending"][number]["request"];
    const { container } = await mount({
      dispatch,
      local: null,
      view: view({ pending: [{ access: "read-write", identity: preview, request }] }),
    });
    const pendingRow = container.querySelector(".computer-use__app--pending");
    expect(pendingRow?.textContent).toContain("Asked in Plan the week");
    expect(pendingRow?.querySelector("a")?.getAttribute("href")).toBe(
      "/tasks/thr_00000000-0000-4000-8000-000000000001",
    );
    expect(button(container, "Cancel Preview")).toBeNull();

    await click(button(container, "Not now Preview"));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: setupRequestId,
        type: "integration.computer.setup.cancel",
      }),
    );
    expect(button(container, "Not now Preview")?.textContent).toBe("Declining…");
    await act(async () => answer.reject(new Error("Studio did not answer.")));
    expect(pendingRow?.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn't confirm this change.",
    );
    expect(container.querySelector(".notice--error")).toBeNull();
  });

  it("keeps an automatic approval pending if the owner session is revoked", async () => {
    const { container } = await mount({
      local: null,
      view: view({}),
      dispatch: async (command) => {
        if (command.type === "integration.computer.setup.respond")
          throw new HostClientRequestError({
            code: "unauthorized",
            status: 401,
            message: "Your session changed. Review this approval again.",
          });
        return { type: command.type, request: { id: setupRequestId } };
      },
    });
    await click(radio(container, "automatic"));
    await click(button(dialog(), "Always allow"));
    // Said in the presenter's words, never the Host's own sentence.
    expect(dialog().textContent).toContain("Signed out");
    expect(dialog().textContent).not.toContain("Your session changed.");
    expect(radio(container, "automatic").checked).toBe(false);
  });

  it("shows Stop busy and says in the session's row why it did not stop", async () => {
    const answer = deferred<unknown>();
    const stop = vi.fn(async () => answer.promise);
    const { container } = await mount({
      dispatch: stop,
      view: view({
        sessions: [session("cus_00000000-0000-4000-8000-000000000001", [notes], "Plan")],
      }),
    });
    const sessionRow = container.querySelector(".computer-use__session");
    await click(sessionRow?.querySelector("button") ?? null);
    expect(sessionRow?.querySelector("button")?.getAttribute("aria-label")).toBe(
      "Stop Using Notes on Studio",
    );
    expect(sessionRow?.querySelector("button")?.textContent).toBe("Stopping…");
    await act(async () => {
      sessionRow?.querySelector("button")?.click();
      sessionRow?.querySelector("button")?.click();
    });
    expect(stop).toHaveBeenCalledTimes(1);

    await act(async () => answer.reject(new Error("Studio is offline.")));
    expect(sessionRow?.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn't confirm this change.",
    );
    expect(sessionRow?.querySelector("button")?.textContent).toBe("Stop");
    expect(container.querySelector(".notice--error")).toBeNull();
  });
});

interface MountInput {
  readonly dispatch?: (command: { type: string }) => Promise<unknown>;
  readonly connection?: ClientConnection;
  readonly local?: ComputerUseLocalActions | null;
  readonly onChanged?: () => Promise<void>;
  readonly refresh?: () => Promise<void>;
  readonly rpc?: Record<string, (input: unknown) => Promise<unknown>>;
  readonly view: ComputerUseView;
}

async function mount(input: MountInput) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  const hostClient = {
    connection: input.connection ?? localSession.connection,
    dispatch: input.dispatch ?? (async (command: { type: string }) => ({ type: command.type })),
    // Stop outcomes are kept per signed-in person on one deployment.
    getSnapshot: () => ({
      deploymentId: "dep_00000000-0000-4000-8000-000000000001",
      machines: [],
      session: "authenticated",
      user: { id: "usr_00000000-0000-4000-8000-000000000001" },
    }),
    refresh: input.refresh ?? (async () => undefined),
    rpc: { "integration.computer.setup.review": async () => reviewResult(), ...input.rpc },
    subscribe: () => () => undefined,
  } as unknown as HostClient;
  await act(async () => {
    root.render(
      <MemoryRouter>
        <ComputerUseBlock
          hostClient={hostClient}
          local={input.local === undefined ? localActions({}) : input.local}
          machine={{ id: mac, name: "Studio", status: "online" } as MachineSummary}
          onChanged={input.onChanged ?? (async () => undefined)}
          owned
          view={input.view}
        />
      </MemoryRouter>,
    );
  });
  return { container };
}

function localActions(overrides: Partial<ComputerUseLocalActions>): ComputerUseLocalActions {
  return {
    openPermissions: async () => ({ opened: true }),
    ...overrides,
  };
}

function view(overrides: Partial<ComputerUseView>): ComputerUseView {
  return {
    appApproval: "ask",
    apps: [],
    definition: { id: "macos-app", name: "Computer use" } as IntegrationDefinitionSummary,
    pending: [],
    sessions: [],
    state: { kind: "ready" },
    ...overrides,
  };
}

function row(
  identity: typeof notes,
  access: "read" | "read-write" = "read-write",
): ComputerUseView["apps"][number] {
  return {
    access,
    blocked: false,
    connectionId: `con_${identity.displayName.toLowerCase()}`,
    identity,
    inUse: false,
  };
}

function session(
  sessionId: string,
  apps: readonly (typeof notes)[],
  threadTitle: string | null,
): ComputerUseSessionSummary {
  return {
    actionCount: 4,
    apps,
    openedAt: "2026-09-21T00:00:00.000Z",
    runId: "run_00000000-0000-4000-8000-000000000001",
    sessionId,
    owner: { kind: "task", threadId: "thr_00000000-0000-4000-8000-000000000001" },
    threadTitle,
  } as unknown as ComputerUseSessionSummary;
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, reject, resolve };
}

function radio(container: HTMLElement, value: string): HTMLInputElement {
  const element = container.querySelector<HTMLInputElement>(
    `input[type="radio"][value="${value}"]`,
  );
  if (!element) throw new Error(`radio ${value} missing`);
  return element;
}

function dialog(): HTMLElement {
  const element = document.querySelector<HTMLElement>(".dialog");
  if (!element) throw new Error("dialog missing");
  return element;
}

function button(container: HTMLElement, label: string): HTMLButtonElement | null {
  return (
    [...container.querySelectorAll("button")].find(
      (element) =>
        element.textContent?.trim() === label || element.getAttribute("aria-label") === label,
    ) ?? null
  );
}

async function click(element: HTMLElement | null): Promise<void> {
  if (!element) throw new Error("element missing");
  await act(async () => {
    element.click();
  });
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function reviewResult() {
  return {
    ok: true,
    data: {
      request: {
        id: setupRequestId,
        kind: "app",
        definitionId: "macos-app",
        access: "read",
        app: preview,
        server: null,
        threadTitle: null,
        workspaceName: null,
        reason: null,
      },
      app: {
        identity: preview,
        allowed: true,
        path: "/System/Applications/Preview.app",
        risk: "normal",
      },
    },
  };
}

function switchableConnection() {
  const listeners = new Set<() => void>();
  let state: ClientConnectionState = localSession.connection.getSnapshot();
  const connection: ClientConnection = {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    retry: () => undefined,
  };
  return {
    connection,
    replaceLogin() {
      state = { ...state, scope: { ...state.scope!, loginId: clientLoginId("replacement") } };
      for (const listener of listeners) listener();
    },
    set(ready: boolean) {
      state = ready
        ? { ...state, phase: "ready", network: "online", readyRevision: state.readyRevision + 1 }
        : { ...state, phase: "recovering", network: "offline" };
      for (const listener of listeners) listener();
    },
  };
}
