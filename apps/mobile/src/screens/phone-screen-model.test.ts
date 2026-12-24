import { RunnerIdSchema } from "@opensteer/core";
import { mockIphoneScreenDevice } from "@opensteer/client/mock";
import type { MachineSummary } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { isThisPhone, screenControlView } from "./phone-screen-model.js";

/*
 * Every phone's Screen control, from the Home's projection. What can go wrong:
 * - a phone without screen control shows nothing, or an Android phone is sent to a Mac;
 * - a phone agents may not use reads as ready;
 * - the page takes another phone for this one.
 */

const app = {
  role: "self" as const,
  runnerId: RunnerIdSchema.parse("rnr_c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1"),
  runnerName: "Pixel 7",
  generation: 1,
  attached: true,
};
const helper = {
  ...app,
  role: "screen" as const,
  runnerId: RunnerIdSchema.parse("rnr_cccccccc-cccc-4ccc-8ccc-cccccccccccc"),
};
const ready = { state: "ready", reason: null } as const;
function pixel(
  has: { readonly app: boolean; readonly screen: boolean },
  control: { readonly state: string; readonly reason: { readonly kind: string } | null } = ready,
): MachineSummary {
  return {
    id: helper.runnerId,
    name: "Pixel 7",
    kind: "phone",
    status: "online",
    device: { form: "phone", platform: "android" },
    selfRunnerId: has.app ? app.runnerId : null,
    drivers: [...(has.app ? [app] : []), ...(has.screen ? [helper] : [])],
    phoneDisplay: has.screen
      ? {
          setup: { location: "android-usb" },
          driver: helper,
          control,
          view: control,
          input: control,
        }
      : null,
  } as unknown as MachineSummary;
}

describe("a phone's screen control", () => {
  it("tells each platform where screen control is set up", () => {
    expect(screenControlView(pixel({ app: true, screen: false }))).toEqual({
      on: false,
      status: {
        label: "Not set up",
        detail:
          "Let agents see and tap this phone’s screen. Set it up in Opensteer on a computer with this phone plugged in.",
        tone: "neutral",
      },
      footer: "Setting it up adds a helper app, Opensteer Screen Control, that Opensteer manages.",
    });
    const iphone = {
      ...pixel({ app: true, screen: false }),
      device: { form: "phone", platform: "ios" },
    } as MachineSummary;
    expect(screenControlView(iphone)?.status.detail).toBe(
      "Let agents see and tap this iPhone’s screen. Set it up in Opensteer on a Mac with this iPhone plugged in.",
    );
    expect(screenControlView(iphone)?.footer).toBeNull();
  });

  it("says whether a screen that is set up can be used now", () => {
    const both = pixel({ app: true, screen: true });
    expect(screenControlView(both)?.status).toEqual({ label: "Awake", detail: null, tone: "good" });
    const off = { state: "disabled", reason: { kind: "access-off" } };
    expect(screenControlView(pixel({ app: true, screen: true }, off))?.status).toMatchObject({
      label: "Agents can’t use it",
      tone: "attention",
    });
  });

  it("says of a disconnected iPhone how to set it up again", () => {
    const view = screenControlView(mockIphoneScreenDevice("detached"))!;
    expect(view.on).toBe(false);
    expect(view.status.label).toBe("Not connected");
    expect(view.status.detail).toBe("Set it up again to let agents use this screen.");
  });

  it("names an iPhone's Macs and keeps it awake while it is on", () => {
    const view = screenControlView(mockIphoneScreenDevice("ready"))!;
    expect(view.status.detail).toBe("Through Alex’s MacBook Pro");
    expect(view.footer).toContain("Auto‑Lock");
  });

  it("finds this phone by its app's runner, wherever the phone's id came from", () => {
    const both = pixel({ app: true, screen: true });
    // Pixel 7 kept the id its screen control had; its app joined it as a runner of its own.
    expect(both.id).not.toBe(app.runnerId);
    expect(isThisPhone(both, app.runnerId)).toBe(true);
    expect(isThisPhone({ id: app.runnerId, selfRunnerId: app.runnerId }, app.runnerId)).toBe(true);
    expect(isThisPhone(both, "rnr_00000000-0000-4000-8000-000000000000")).toBe(false);
  });
});
