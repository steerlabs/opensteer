import { AgentGrantSchema, DeviceIdSchema, type AgentGrant } from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { mockConnectedAgents, mockCoveringDevices } from "../mock/mock-connected-agents.js";
import { coveringResourceLabel, grantDevices, type GrantDevice } from "./agent-grant-coverage.js";
import { grantSummary } from "./connected-agent-view.js";

const mac = DeviceIdSchema.parse("dev_00000000-0000-4000-8000-0000000000a1");
const phone = DeviceIdSchema.parse("dev_00000000-0000-4000-8000-0000000000b1");
const gone = DeviceIdSchema.parse("dev_00000000-0000-4000-8000-0000000000c1");
const macRunner = "rnr_00000000-0000-4000-8000-0000000000a1";
const devices: readonly GrantDevice[] = [
  { id: mac, name: "Work Mac", kind: "computer", selfRunnerId: macRunner },
  { id: phone, name: "iPhone", kind: "phone", selfRunnerId: null },
];
const grant = (...resources: unknown[]): AgentGrant =>
  AgentGrantSchema.parse({ scope: "selected", tasks: false, resources });

describe("what a covering resource covers, as a screen shows it", () => {
  it("reads devices from the device list: a phone holds no apps or Guest browser", () => {
    const machines = [
      { id: mac, name: "Work Mac", kind: "computer", selfRunnerId: macRunner },
      { id: phone, name: "iPhone", kind: "phone" },
      { id: "dev_00000000-0000-4000-8000-0000000000d1", name: "Pixel", kind: "agent-phone" },
    ] as unknown as MachineSummary[];
    expect(grantDevices(machines).map(({ kind, selfRunnerId }) => [kind, selfRunnerId])).toEqual([
      ["computer", macRunner],
      ["phone", null],
      ["phone", null],
    ]);
  });

  it("labels each kind, a removed device, and one with no device list in hand", () => {
    expect(coveringResourceLabel({ kind: "device", deviceId: mac }, devices)).toBe(
      "Everything on Work Mac",
    );
    expect(coveringResourceLabel({ kind: "device-apps", deviceId: mac }, devices)).toBe(
      "All allowed apps on Work Mac",
    );
    expect(coveringResourceLabel({ kind: "guest-browser", deviceId: mac }, devices)).toBe(
      "Guest browser on Work Mac",
    );
    expect(coveringResourceLabel({ kind: "device", deviceId: gone }, devices)).toBe(
      "Everything on a removed device",
    );
    expect(coveringResourceLabel({ kind: "device", deviceId: mac }, null)).toBe(
      "Everything on a device",
    );
    expect(grantSummary(grant({ kind: "device", deviceId: mac }), { profiles: [], devices })).toBe(
      "Everything on Work Mac",
    );
  });
});

describe("the covering preview", () => {
  it("lists agents whose grants cover the preview Home's devices, a removed one among them", () => {
    const covering = mockConnectedAgents("covering").connections.filter(({ grant }) =>
      JSON.stringify(grant).match(/"device(?:-apps)?"|"guest-browser"/u),
    );
    expect(covering.map(({ accessMode }) => accessMode)).toEqual([
      "approval-required",
      "auto",
      "full-access",
    ]);
    for (const { grant } of covering) expect(AgentGrantSchema.safeParse(grant).success).toBe(true);
    expect(JSON.stringify(covering)).toContain(mockCoveringDevices.removed);
  });
});
