import { describe, expect, it, vi } from "vitest";
import { activityIdle, DesktopActivity, type DesktopActivityOptions } from "./desktop-activity.js";

const blockedDeploymentId = "dep_office";
const office = {
  deploymentId: blockedDeploymentId,
  name: "Office",
  runner: "starting" as const,
  runnerId: "rnr_local",
};

function fixture(options: Partial<DesktopActivityOptions> = {}) {
  const refused = async (): Promise<never> => {
    throw new Error("This Home needs a newer app.");
  };
  const host = vi.fn((_id: string) => ({
    "machines.list": refused,
    "personal.shell.get": refused,
    "attention.get": refused,
    "commands.dispatch": refused,
  }));
  const activity = new DesktopActivity({
    hostedHome: async () => null,
    deviceHomes: async () => [office],
    host,
    local: () => ({ appSessions: 0, browserTabs: 0, runs: 0 }),
    ...options,
  });
  return { activity, host };
}

describe("activity when a Home refuses this version", () => {
  it("skips the refusing Device Home only on the update path", async () => {
    const { activity, host } = fixture();
    const snapshot = await activity.snapshot({ blockedDeploymentId });
    expect(activityIdle(snapshot)).toBe(true);
    expect(snapshot.deviceHomes).toEqual(["Office"]);
    expect(host).not.toHaveBeenCalled();
    expect(activityIdle(await activity.snapshot())).toBe(false);
    expect(host).toHaveBeenCalledExactlyOnceWith(blockedDeploymentId);
  });

  it.each([
    { appSessions: 1, browserTabs: 0, runs: 0 },
    { appSessions: 0, browserTabs: 1, runs: 0 },
    { appSessions: 0, browserTabs: 0, runs: 1 },
  ])("counts local work even if the Home refuses the app %o", async (local) => {
    const { activity } = fixture({ local: () => local });
    const snapshot = await activity.snapshot({ blockedDeploymentId });
    expect(snapshot.known).toBe(true);
    expect(activityIdle(snapshot)).toBe(false);
  });

  it("still needs to read every other Device Home", async () => {
    const { activity, host } = fixture({
      deviceHomes: async () => [office, { ...office, deploymentId: "dep_lab", name: "Lab" }],
    });
    expect((await activity.snapshot({ blockedDeploymentId })).known).toBe(false);
    expect(host).toHaveBeenCalledExactlyOnceWith("dep_lab");
  });

  it("never skips the hosted Home even if the main computer just moved here", async () => {
    const { activity, host } = fixture({ hostedHome: async () => office });
    expect((await activity.snapshot({ blockedDeploymentId })).known).toBe(false);
    expect(host).toHaveBeenCalledExactlyOnceWith(blockedDeploymentId);
  });
});

describe("activity while Opensteer moves", () => {
  const home = (change: unknown) => ({
    hostedHome: async () => office,
    deviceHomes: async () => [],
    host: () =>
      ({
        "machines.list": async () => ({ ok: true, data: { machines: [{ id: office.runnerId }] } }),
        "personal.shell.get": async () => ({
          ok: true,
          data: { tasks: [], mainComputer: { change } },
        }),
      }) as never,
  });

  it("counts a move away from this Mac, so no update breaks into it", async () => {
    const still = await fixture(home(null)).activity.snapshot();
    expect(activityIdle(still)).toBe(true);
    const moving = await fixture(
      home({ step: "backing-up", fraction: 0.4, whileWorking: true }),
    ).activity.snapshot();
    expect(moving.known).toBe(true);
    expect(moving.lines).toEqual(["Opensteer is moving to another computer"]);
    expect(activityIdle(moving)).toBe(false);
  });

  it("counts a move to this Mac", async () => {
    const { activity } = fixture({
      deviceHomes: async () => [],
      local: () => ({ appSessions: 0, browserTabs: 0, runs: 0, movingHere: true }),
    });
    const snapshot = await activity.snapshot();
    expect(snapshot.lines).toEqual(["Opensteer is moving to this Mac"]);
    expect(activityIdle(snapshot)).toBe(false);
  });
});
