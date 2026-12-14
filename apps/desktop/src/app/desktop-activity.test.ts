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
