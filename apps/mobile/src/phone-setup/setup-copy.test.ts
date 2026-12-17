import { describe, expect, it } from "vitest";
import { removedCopy } from "./removed-copy.js";
import { setupDisclosure, setupSwitches } from "./setup-view.js";

describe("what setting up this phone says it shares", () => {
  it("names the screen as its own choice, made only with screen control", () => {
    const disclosure = setupDisclosure("Alex's Mac", "OpenAI", "phone");
    expect(disclosure).toBe(
      "What your agent reads here goes to Alex's Mac and may go to OpenAI. Nothing else on this phone is shared: not other apps, files or messages. Its screen is shared only if you turn on screen control.",
    );
  });
});

describe("the switches on Set up this phone", () => {
  const input = {
    busy: false,
    devicesAvailable: true,
    draft: {
      name: "iPhone",
      browser: true,
      apps: { "apple-calendar": true, "iphone-photos": true },
      notifications: true,
    },
    noun: "iPhone",
    state: {
      phase: { kind: "failed", failure: { kind: "failed" } },
      browser: "on",
      notifications: "denied",
      apps: { "apple-calendar": "denied", "iphone-photos": "on" },
    },
  } as const;

  it("offers Settings for what iOS refused, while this phone allows apps", () => {
    for (const held of [null, { apps: true, browser: true }]) {
      const { agent, notifications } = setupSwitches({ ...input, held });
      expect(agent).toMatchObject([
        { key: "browser", value: true, disabled: false },
        { key: "apple-calendar", denied: true, value: false, disabled: false },
      ]);
      expect(notifications).toMatchObject({ denied: true });
    }
  });

  it("offers nothing for what is off on this phone, and says where to turn it on", () => {
    const off = {
      detail: "Off on this iPhone. Turn it on in Devices.",
      denied: false,
      disabled: true,
      value: false,
    };
    const apps = setupSwitches({ ...input, held: { apps: false, browser: true } });
    expect(apps.agent).toMatchObject([{ key: "browser", value: true, disabled: false }, off]);
    expect(apps.photos).toMatchObject(off);
    // Notifications are this phone's own, not something agents use.
    expect(apps.notifications).toMatchObject({ denied: true, disabled: false });
    const browser = setupSwitches({ ...input, held: { apps: true, browser: false } });
    expect(browser.agent).toMatchObject([off, { key: "apple-calendar", denied: true }]);
  });

  it("keeps saying so while a retry runs, and of nothing that was only left off", () => {
    const held = { apps: false, browser: true };
    const retry = setupSwitches({ ...input, busy: true, held });
    expect(retry.agent[1]).toMatchObject({
      detail: "Off on this iPhone. Turn it on in Devices.",
      denied: false,
      value: false,
    });
    // A phone just added with no apps chosen holds them off for no other reason.
    const draft = { ...input.draft, apps: { "apple-calendar": false } };
    const state = { ...input.state, apps: { "apple-calendar": "off" } } as const;
    expect(setupSwitches({ ...input, busy: true, draft, held, state }).agent[1]).toMatchObject({
      detail: "Read and add events",
      value: false,
    });
  });
});

describe("the phone its Opensteer removed", () => {
  it("names the phone and says plainly what is left", () => {
    expect(
      removedCopy({ name: "Pixel 9", noun: "phone", deploymentName: "Studio Mac mini" }),
    ).toEqual({
      title: "Pixel 9 was removed from Studio Mac mini",
      body: "The Opensteer app is signed out. Nothing on this phone is shared.",
    });
  });

  it("says this phone when an older build kept no name", () => {
    for (const name of [undefined, null, ""])
      expect(removedCopy({ name, noun: "iPhone", deploymentName: "Home" }).title).toBe(
        "This iPhone was removed from Home",
      );
  });
});
