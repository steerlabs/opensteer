import { describe, expect, it } from "vitest";
import { MachineSummarySchema } from "@opensteer/protocol";
import { onThisComputerTitle, onThisMacRows } from "./on-this-mac.js";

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
  it("shows nothing for a device the app does not run on", () => {
    expect(
      onThisMacRows({
        machine: machine({ kind: "computer", platform: "android" }),
        here: false,
        chrome: null,
        imessage: null,
      }),
    ).toBeNull();
    expect(onThisComputerTitle(machine({ kind: "computer", platform: "ios" }))).toBeNull();
  });

  it("shows only Chrome sign-ins on a Windows or Linux computer", () => {
    for (const [platform, title] of [
      ["windows", "On this PC"],
      ["linux", "On this computer"],
    ] as const) {
      const computer = machine({ kind: "home", platform });
      expect(onThisComputerTitle(computer)).toBe(title);
      const rows = onThisMacRows({
        machine: computer,
        here: true,
        chrome: { sources: [{ name: "Work", connected: true }], sites: [{}] },
        imessage: [{ displayName: "Me", handle: null, status: "connected" }],
      });
      expect(rows?.map(({ id }) => id)).toEqual(["chrome"]);
      expect(
        onThisMacRows({ machine: computer, here: true, chrome: null, imessage: null }),
      ).toEqual([]);
    }
    expect(onThisComputerTitle(machine({ kind: "computer", platform: "macos" }))).toBe(
      "On this Mac",
    );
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
      ["imessage", "Connected"],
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
