import { describe, expect, it } from "vitest";
import { MachineSummarySchema } from "@opensteer/protocol";
import { onThisMacRows } from "./on-this-mac.js";

const machine = (fields: { kind: "home" | "computer"; platform: string }) =>
  MachineSummarySchema.parse({
    id: "rnr_mac",
    kind: fields.kind,
    name: "Studio Mac",
    ownership: fields.kind === "home" ? "deployment" : "mine",
    allowedModules: ["agents"],
    modules: {},
    access: null,
    detail: null,
    enrollmentId: null,
    expiresAt: null,
    lastSeenAt: null,
    revocable: fields.kind !== "home",
    status: "online",
    device: { form: "laptop", platform: fields.platform },
  });

describe("onThisMacRows", () => {
  it("shows nothing for a device that is not a Mac", () => {
    expect(
      onThisMacRows({
        machine: machine({ kind: "computer", platform: "linux" }),
        here: false,
        chrome: null,
        imessage: null,
      }),
    ).toBeNull();
  });

  it("opens Passwords only on the Mac itself", () => {
    const mac = machine({ kind: "computer", platform: "macos" });
    const [here] = onThisMacRows({ machine: mac, here: true, chrome: null, imessage: null })!;
    expect(here).toMatchObject({ id: "passwords", action: { kind: "open-passwords" } });
    const [away] = onThisMacRows({ machine: mac, here: false, chrome: null, imessage: null })!;
    expect(away).toMatchObject({ detail: "Managed on Studio Mac", action: null });
  });

  it("counts Chrome sign-ins and names the iMessage account", () => {
    const rows = onThisMacRows({
      machine: machine({ kind: "computer", platform: "macos" }),
      here: false,
      chrome: {
        sources: [
          { name: "Work", connected: true },
          { name: "Home", connected: false },
        ],
        sites: ["github.com"],
      },
      imessage: [{ displayName: "Bot", handle: "bot@icloud.com", status: "connected" }],
    })!;
    expect(rows.map(({ id, detail }) => [id, detail])).toEqual([
      ["passwords", "Managed on Studio Mac"],
      ["chrome", "1 site · 1 Chrome profile connected"],
      ["imessage", "Connected as bot@icloud.com"],
    ]);
  });

  it("offers iMessage setup on the main computer only", () => {
    const none = { here: false, chrome: null, imessage: [] } as const;
    expect(
      onThisMacRows({ ...none, machine: machine({ kind: "home", platform: "macos" }) })?.at(-1),
    ).toMatchObject({ id: "imessage", detail: "Not connected", action: { label: "Set up" } });
    expect(
      onThisMacRows({ ...none, machine: machine({ kind: "computer", platform: "macos" }) })?.map(
        ({ id }) => id,
      ),
    ).toEqual(["passwords"]);
  });
});
