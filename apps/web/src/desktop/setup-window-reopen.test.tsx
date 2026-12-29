// @vitest-environment happy-dom

import { createId } from "@opensteer/core";
import {
  DeploymentAccessSnapshotSchema,
  DesktopDeploymentSummarySchema,
  DesktopPersonalDeploymentStatusSchema,
  type DeploymentAccessDeployment,
  type DeploymentAccessSnapshot,
  type DesktopPersonalDeploymentStatus,
  type OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../app.js";
import { pendingSetupStep } from "../components/first-run/setup-memory.js";
import { DesktopApp } from "./desktop-app.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
  document.body.replaceChildren();
});

const account = {
  available: true,
  issuer: "https://accounts.opensteer.test",
  status: "signed-in",
  subject: "acct_a",
} as never;

const otherAccount = {
  available: true,
  issuer: "https://accounts.opensteer.test",
  status: "signed-in",
  subject: "acct_b",
} as never;

function personalSummary(id: string) {
  return DesktopDeploymentSummarySchema.parse({
    access: "native",
    activeOrigin: "http://127.0.0.1:45000",
    canonicalOrigin: "http://127.0.0.1:45000",
    id,
    kind: "personal",
    lastUsedAt: "2026-08-20T10:00:00.000Z",
    name: "Studio Mac",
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

function accessDeployment(
  status: DeploymentAccessDeployment["status"],
  id: string,
): DeploymentAccessDeployment {
  return {
    ...personalSummary(id),
    availableActions: status === "connecting" ? ["cancel"] : [],
    failure: null,
    source: "manual",
    status,
    statusInfo: { reason: null, status: "ready" },
  };
}

function snapshot(overrides: Partial<DeploymentAccessSnapshot> = {}): DeploymentAccessSnapshot {
  return DeploymentAccessSnapshotSchema.parse({
    account,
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

function createHarness() {
  let access = snapshot({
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
  const bridge = {
    checkDeployments: vi.fn(async () => undefined),
    cloudComputerRead: vi.fn(async () => ({
      ok: false,
      failure: { kind: "unavailable", message: "None in this test." },
    })),
    createPersonalDeployment: vi.fn(async () => undefined),
    getDeploymentAccessSnapshot: async () => access,
    getLocalExecutionStatus: async () => {
      throw new Error("No local execution in this test.");
    },
    onDeploymentAccessSnapshotChanged: (listener: (next: DeploymentAccessSnapshot) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onHostWebSocketEvent: () => () => undefined,
    onLocalExecutionStatusChanged: () => () => undefined,
    onNotificationActivated: () => () => undefined,
  } as unknown as OpensteerDesktopBridge;

  return { bridge, emit, setAccess: (next: DeploymentAccessSnapshot) => (access = next) };
}

async function openWindow(bridge: OpensteerDesktopBridge) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<DesktopApp bridge={bridge} />));
  return {
    container,
    close: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

it("resumes first-run setup when the window is closed and reopened mid-bootstrap", async () => {
  const personalId = createId("deployment");
  const { bridge, emit, setAccess } = createHarness();
  const first = await openWindow(bridge);
  try {
    const start = await vi.waitFor(() => {
      const found = [...first.container.querySelectorAll("button")].find(
        (candidate) => candidate.textContent === "Use this computer",
      );
      if (!found)
        throw new Error(`Missing Use this computer in ${first.container.textContent ?? ""}`);
      return found;
    });
    await act(async () => start.click());
    await act(async () =>
      emit(
        snapshot({
          personalSetup: personalStatus({
            deploymentId: personalId,
            name: "Studio Mac",
            state: "starting",
            step: "starting-host",
          }),
          revision: 2,
        }),
      ),
    );
    await vi.waitFor(() => expect(first.container.textContent).toContain("Setting up Opensteer"));
  } finally {
    await first.close();
  }

  // Main process finishes bootstrapping while no renderer window is open.
  setAccess(
    snapshot({
      deployments: [accessDeployment("connecting", personalId)],
      personalSetup: personalStatus({
        deploymentId: personalId,
        name: "Studio Mac",
        state: "ready",
        step: "ready",
      }),
      revision: 3,
      selectedDeploymentId: personalId,
    }),
  );

  const reopened = await openWindow(bridge);
  try {
    await vi.waitFor(() =>
      expect(reopened.container.textContent).toContain("What can agents use on this computer?"),
    );
    expect(reopened.container.textContent).not.toContain("Opening Opensteer…");
    expect(pendingSetupStep(personalId)).toBe("permissions");
  } finally {
    await reopened.close();
  }
});

it("resumes first-run setup when the window closes before the deployment id arrives", async () => {
  const personalId = createId("deployment");
  const { bridge, setAccess } = createHarness();
  const first = await openWindow(bridge);
  try {
    const start = await vi.waitFor(() => {
      const found = [...first.container.querySelectorAll("button")].find(
        (candidate) => candidate.textContent === "Use this computer",
      );
      if (!found)
        throw new Error(`Missing Use this computer in ${first.container.textContent ?? ""}`);
      return found;
    });
    await act(async () => start.click());
  } finally {
    await first.close();
  }

  setAccess(
    snapshot({
      deployments: [accessDeployment("connecting", personalId)],
      personalSetup: personalStatus({
        deploymentId: personalId,
        name: "Studio Mac",
        state: "ready",
        step: "ready",
      }),
      revision: 2,
      selectedDeploymentId: personalId,
    }),
  );

  const reopened = await openWindow(bridge);
  try {
    await vi.waitFor(() =>
      expect(reopened.container.textContent).toContain("What can agents use on this computer?"),
    );
    expect(reopened.container.textContent).not.toContain("Opening Opensteer…");
    expect(pendingSetupStep(personalId)).toBe("permissions");
  } finally {
    await reopened.close();
  }
});

it("does not carry a pre-id start across accounts onto another starting Opensteer", async () => {
  const existingId = createId("deployment");
  const { bridge, setAccess } = createHarness();
  const first = await openWindow(bridge);
  try {
    const start = await vi.waitFor(() => {
      const found = [...first.container.querySelectorAll("button")].find(
        (candidate) => candidate.textContent === "Use this computer",
      );
      if (!found)
        throw new Error(`Missing Use this computer in ${first.container.textContent ?? ""}`);
      return found;
    });
    await act(async () => start.click());
  } finally {
    await first.close();
  }

  setAccess(
    snapshot({
      account: otherAccount,
      deployments: [accessDeployment("idle", existingId)],
      personalSetup: personalStatus({
        deploymentId: existingId,
        name: "Studio Mac",
        state: "starting",
        step: null,
      }),
      revision: 2,
      selectedDeploymentId: existingId,
    }),
  );

  const reopened = await openWindow(bridge);
  try {
    await vi.waitFor(() => expect(reopened.container.textContent).toContain("Starting Opensteer"));
    expect(reopened.container.textContent).not.toContain("Setting up Opensteer");
    expect(pendingSetupStep(existingId)).toBeNull();
  } finally {
    await reopened.close();
  }
});
