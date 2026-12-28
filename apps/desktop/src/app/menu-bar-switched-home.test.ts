import { createId } from "@opensteer/core";
import { MachineSummarySchema, type MachineSummary } from "@opensteer/protocol";
import { expect, it, vi } from "vitest";
import type { HomeHost } from "./desktop-activity.js";
import { DesktopMenuBarService, type MenuBarDeviceHome } from "./menu-bar-service.js";

const runnerId = createId("runner");
const unreported = { checkedAt: null, detail: null, readiness: "unavailable" as const };

function thisMac(): MachineSummary {
  return MachineSummarySchema.parse({
    id: runnerId,
    kind: "computer",
    name: "Studio",
    ownership: "mine",
    allowedModules: ["browser", "integrations", "shell"],
    modules: { browser: unreported, integrations: unreported, shell: unreported },
    capabilities: [
      ["browser", "Browser"],
      ["apps", "Screen & apps"],
      ["files", "Files"],
    ].map(([id, name]) => ({
      id,
      name,
      allowed: id !== "apps",
      revocable: id !== "apps",
      state: id !== "apps" ? "ready" : "disabled",
      reason: id !== "apps" ? null : { kind: "access-off" },
    })),
    access: {
      activeSessions: [],
      ownerReachAvailable: true,
      preset: "allow",
      revision: 4,
      policy: { apps: false, reach: "owner", commands: true, forwarding: true, shares: [] },
    },
    detail: null,
    device: { form: "laptop", platform: "macos" },
    enrollmentId: null,
    expiresAt: null,
    lastSeenAt: null,
    revocable: true,
    status: "online",
  });
}

const home = (deploymentId: string, name: string): MenuBarDeviceHome => ({
  deploymentId,
  name,
  runner: "running",
  signedOut: false,
  runnerId,
});

it("reads the Home chosen while an earlier read is still answering and rejects switches for the previous Home", async () => {
  const answer = Promise.withResolvers<void>();
  const asked: string[] = [];
  const dispatched: string[] = [];
  const host = (deploymentId: string) =>
    ({
      "attention.get": async () => ({ ok: true as const, data: {} }),
      "machines.list": async () => {
        asked.push(deploymentId);
        await answer.promise;
        return { ok: true as const, data: { machines: [thisMac()] } };
      },
      "commands.dispatch": async () => {
        dispatched.push(deploymentId);
        return { ok: true as const, data: { type: "access.set", outcome: "applied" } };
      },
    }) as unknown as HomeHost;
  let selected = "dep_office";
  const menu = new DesktopMenuBarService({
    hostedHome: async () => null,
    deviceHomes: async () => [home("dep_office", "Office"), home("dep_lab", "Lab")],
    selected: () => ({ deploymentId: selected }),
    host,
    local: () => ({ apps: [], tabs: [] }),
    stop: () => ({ phase: "running", stoppedAt: null, problem: null }),
    openAtLogin: async () => ({ on: true, available: true }),
    log: vi.fn(),
  });

  const earlier = menu.refresh();
  await vi.waitFor(() => expect(asked).toContain("dep_office"));
  selected = "dep_lab";
  const chosen = menu.refresh();
  answer.resolve();
  await Promise.all([earlier, chosen]);

  const status = await menu.status();
  expect(status.thisMac?.deploymentId).toBe("dep_lab");
  expect(status.thisMac?.homeName).toBe("Lab");
  await expect(
    menu.setSwitch({
      deploymentId: "dep_office",
      machineId: runnerId,
      capability: "use",
      on: false,
      revision: 4,
    }),
  ).rejects.toThrow(/can’t be changed/);
  expect(dispatched).toEqual([]);
});
