// @vitest-environment happy-dom

import { emptyExecutionPreferences } from "@opensteer/core";
import { rpcSuccess } from "@opensteer/protocol";
import { MockHostClient } from "@opensteer/client/mock";
import type { Problem } from "@opensteer/protocol/problems";
import { unwrapRpcResult } from "@opensteer/client/host";
import type { ProblemReporting } from "@opensteer/protocol";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ShellContext } from "../../app-shell.js";
import { DiagnosticsAndAbout } from "./general.js";

/*
 * How Settings → Problems could mislead:
 * - a problem is shown in code words, or with text that was never in the table;
 * - a Home that sends nothing offers a switch, or does not say that nothing leaves;
 * - "what is sent" shows anything but the exact bytes the Home sends;
 * - the words leave out what the receiver keeps.
 */

const roots: Root[] = [];
const noOp = () => undefined;
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});

const problems: Problem[] = [
  {
    code: "stop.unconfirmed",
    count: 1,
    firstSeenAt: "2026-11-24T08:00:00Z",
    lastSeenAt: "2026-11-24T08:00:00Z",
    fields: {},
  },
  {
    code: "engine.inspection_failed",
    count: 2,
    firstSeenAt: "2026-11-24T08:00:00Z",
    lastSeenAt: "2026-11-24T09:00:00Z",
    fields: { engine: "codex" },
  },
];

async function mount(destination: ProblemReporting["destination"], full = false) {
  const hostClient = new MockHostClient({ latencyMs: 0 });
  hostClient.setProblems(problems, destination);
  if (full) {
    const view = unwrapRpcResult(await hostClient.rpc["problems.get"]({}));
    Object.assign(hostClient, {
      rpc: {
        "problems.get": async () =>
          rpcSuccess({
            ...view,
            problems: [],
            workspaceDisk: { freeBytes: 0, folders: [{ name: "my project", bytes: 2 ** 30 }] },
          }),
      },
    });
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const context = {
    defaultPlacement: undefined,
    deploymentAccess: null,
    desktopBridge: null,
    desktopDeployment: null,
    executionPreferences: emptyExecutionPreferences,
    hostClient,
    localExecutionStatus: null,
    addHarnessAccount: null,
    openHarnessAuthentication: null,
    refreshHarnessCatalog: async () => true,
    leaveSettings: noOp,
    openMobileNavigation: noOp,
    placements: [],
    reportFailure: () => noOp,
    setTaskDone: noOp,
    snapshot: { ...hostClient.getSnapshot(), connection: "connected" },
  } as unknown as ShellContext;
  await act(async () =>
    root.render(
      <MemoryRouter>
        <ShellContext value={context}>
          <DiagnosticsAndAbout mainComputer={false} />
        </ShellContext>
      </MemoryRouter>,
    ),
  );
  await act(async () => undefined);
  return { container, hostClient };
}

const text = (container: HTMLElement) => container.textContent ?? "";
const button = (label: string) =>
  [...document.querySelectorAll("button")].find((candidate) => candidate.textContent === label)!;

describe("Settings → Problems", () => {
  it("shows the live cloud release in About from the same read as Diagnostics", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { container, hostClient } = await mount("operator", true);
      const view = unwrapRpcResult(await hostClient.rpc["problems.get"]({}));
      const body = JSON.stringify({
        schema: 1,
        home: "cloud-computer",
        version: "0.2.236",
        problems: [],
        lastUpdate: {
          result: "updated",
          fromVersion: "0.2.235",
          toVersion: "0.2.236",
          at: "2026-12-24T10:00:00Z",
        },
      });
      const read = vi
        .spyOn(hostClient.rpc, "problems.get")
        .mockResolvedValue(rpcSuccess({ ...view, body }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      const about = container.querySelector("#settings-general-about-body");
      expect(about?.textContent).toContain("Cloud Computer · 0.2.236");
      expect(about?.textContent).not.toContain("Restored");
      await act(async () => hostClient.mockMainComputer("restored"));
      expect(about?.textContent).toMatch(/Restored from a backup.*24.*2026.*:54:45/u);
      expect(about?.textContent).toContain("Updated");
      expect(about?.querySelector("button")).toBeNull();
      expect(read).toHaveBeenCalledOnce();
      read.mockResolvedValue(rpcSuccess({ ...view, body: null }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(about?.textContent).not.toContain("Cloud Computer");
    } finally {
      vi.useRealTimers();
    }
  });

  it("updates an open Diagnostics view after the next Ubuntu sample", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { container, hostClient } = await mount("operator", true);
      const view = unwrapRpcResult(await hostClient.rpc["problems.get"]({}));
      expect(text(container)).toContain("~/my project");
      vi.spyOn(hostClient.rpc, "problems.get").mockResolvedValue(
        rpcSuccess({ ...view, workspaceDisk: undefined }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(text(container)).toContain("No problems");
      expect(text(container)).not.toContain("~/my project");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the Ubuntu warning and folder names separately from what is sent", async () => {
    const { container } = await mount("operator", true);
    expect(text(container)).toContain("1 problem");
    expect(text(container)).toContain("Ubuntu");
    expect(text(container)).toContain("~/my project");
    await act(async () => button("See what is sent").click());
    expect(document.querySelector(".problem-report__exact")?.textContent).not.toContain(
      "my project",
    );
  });
  it("says each problem in the table's own words, what to do, and nothing more", async () => {
    const { container } = await mount("none");
    expect(text(container)).toContain("A Stop could not be confirmed, so its task is held.");
    expect(text(container)).toContain(
      "An AI engine could not be checked, so it cannot start work.",
    );
    expect(text(container)).toContain(
      "Codex · 2 times · Open AI engines in Settings to see why, then update or reinstall it.",
    );
    expect(text(container)).not.toContain("stop.unconfirmed");
  });

  it("on a person's own Home offers no switch and says nothing leaves this computer", async () => {
    const { container } = await mount("none");
    expect(container.querySelector('input[role="switch"]')).toBeNull();
    expect(text(container)).toContain("Nothing about these problems leaves this computer.");
    expect(text(container)).not.toMatch(/Send problem reports|See what/u);
  });

  it("on a Cloud Computer, shows the exact bytes Opensteer receives and what it keeps (S6, S12, U4)", async () => {
    const { container, hostClient } = await mount("operator");
    expect(container.querySelector('input[role="switch"]')).toBeNull();
    expect(text(container)).toContain("What Opensteer can see about this computer");
    await act(async () => button("See what is sent").click());
    // Printed as the Host answered it, byte for byte, never parsed and written again.
    const { body } = unwrapRpcResult(await hostClient.rpc["problems.get"]({}));
    expect(document.querySelector(".problem-report__exact")?.textContent).toBe(body);
    expect(document.body.textContent).toContain(
      "it also logs this computer’s id, its version and those problems’ codes",
    );
    expect(document.body.textContent).toContain(
      "Opensteer also keeps its own record of this computer’s setup and billing, and a snapshot of its disk every day.",
    );
  });

  it("on a self-hosted Home, names its operator's own address, never Opensteer (S4)", async () => {
    const { container } = await mount("own");
    expect(text(container)).toContain("Problem reports to its own address");
    expect(text(container)).not.toContain("Opensteer receives");
    await act(async () => button("See what is sent").click());
    expect(document.body.textContent).toContain(
      "That address also sees the internet address the report comes from.",
    );
  });
});
