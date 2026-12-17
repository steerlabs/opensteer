import { MachineSummarySchema, type MachineSummary } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { mockAgentPhoneRunnerId } from "../mock/mock-integration-fixtures.js";
import {
  mockLabPixelScreenRunnerId,
  mockPhone,
  mockPixelAppRunnerId,
} from "../mock/mock-phones.js";
import { updateEverythingPlan, type UpdateEverythingInput } from "./update-everything-plan.js";

const machine = (id: string, patch: Partial<MachineSummary> = {}): MachineSummary =>
  MachineSummarySchema.parse({
    id,
    name: id,
    kind: "computer",
    status: "online",
    runtimeVersion: "1.1.0",
    ownership: "mine",
    allowedModules: [],
    modules: {},
    access: null,
    detail: null,
    enrollmentId: null,
    expiresAt: null,
    lastSeenAt: null,
    revocable: true,
    ...patch,
  });
const main = machine("main", { name: "Studio Mac", kind: "home" });
const phone = machine("iPhone", {
  kind: "phone",
  device: { form: "phone", platform: "ios" },
});
const plan = (machines: readonly MachineSummary[], patch: Partial<UpdateEverythingInput> = {}) =>
  updateEverythingPlan({
    machines,
    mainComputerName: main.name,
    targetVersion: "1.2.0",
    intent: "update",
    ...patch,
  });

describe("update everything", () => {
  it("leads with the main computer and keeps the original order within groups", () => {
    const machines = Object.freeze([
      phone,
      machine("Air"),
      machine("Waiting", { status: "pending" }),
      main,
      machine("PC"),
    ]);
    const { rows, summary } = plan(machines);
    expect(rows.map(({ id }) => id)).toEqual(["main", "Air", "PC", "iPhone"]);
    expect(rows[0]).toEqual({
      id: "main",
      kind: "home",
      name: "Studio Mac",
      tone: "now",
      outcome: "Updates now and restarts. Agents there pause and pick up after.",
    });
    expect(rows[1]).toMatchObject({
      tone: "auto",
      outcome: "Updates to match when no one's using it",
    });
    expect(summary).toBe(
      "2 other computers follow when no one's using them. Phones update from their app store.",
    );
  });

  it("distinguishes a match from an offline computer or one needing a first update", () => {
    const { rows, summary } = plan([
      main,
      machine("Matched", { runtimeVersion: "1.2.0" }),
      machine("Away", { status: "offline", runtimeVersion: "1.2.0" }),
      machine("Asleep", { status: "offline", runtimeVersion: null }),
      machine("Old", { runtimeVersion: "0.0.0" }),
      machine("Unreported", { runtimeVersion: null }),
      machine("Beta twin", { runtimeVersion: "1.2.0-insider" }),
      machine("Ahead", { runtimeVersion: "1.3.0" }),
    ]);
    expect(rows.slice(1).map(({ tone, outcome }) => [tone, outcome])).toEqual([
      ["none", "Up to date"],
      // Already on the target: being offline leaves nothing for it to do.
      ["none", "Up to date"],
      ["later", "Updates when it's back online"],
      ["manual", "Open Opensteer there to update it once"],
      ["manual", "Open Opensteer there to update it once"],
      ["none", "Up to date"],
      ["none", "Already newer. Waits for the computer your agents run on to catch up"],
    ]);
    expect(summary).toContain("One other computer");
    expect(summary).toContain("may need one update");
  });

  it("names only the store it knows and says when screen control updates over USB", () => {
    const androidScreen = (id: string, app: string | null) =>
      mockPhone({
        id,
        name: id,
        platform: "android",
        app,
        screen: { runnerId: id, runnerName: id, access: "read-write" },
      });
    const { rows, summary } = plan([
      phone,
      machine("Pixel", { kind: "phone", device: { form: "phone", platform: "android" } }),
      androidScreen(mockAgentPhoneRunnerId, mockPixelAppRunnerId),
      androidScreen(mockLabPixelScreenRunnerId, null),
      machine("Other phone", { kind: "phone" }),
      machine("Spare", { kind: "agent-phone" }),
      machine("Build", { kind: "server" }),
      machine("Mystery", { kind: "unknown" }),
    ]);
    expect(rows.map(({ outcome }) => outcome)).toEqual([
      "Updates from the App Store",
      "Updates from Google Play",
      "Updates from Google Play. Screen control updates over USB",
      "Screen control updates over USB",
      "Updates from its app store",
      "Screen control updates over USB",
      "Updates separately",
      "Updates separately",
    ]);
    expect(summary).toBe(
      "Phones update from their app store. Screen control on Android phones updates over USB.",
    );
  });

  it("uses the older device facts and main computer name only when a kind is missing", () => {
    const unnamedKind = machine("Older", { kind: undefined });
    const laptop = machine("Laptop", {
      kind: undefined,
      device: { app: "opensteer", form: "laptop", platform: "windows" },
    });
    const legacyMain = { ...main, kind: undefined };
    expect(
      plan([unnamedKind, { ...phone, kind: undefined }, legacyMain, laptop]).rows.map(
        ({ kind }) => kind,
      ),
    ).toEqual(["home", "computer", "phone", "unknown"]);
    const sameName = machine("other", { name: main.name });
    expect(plan([sameName, main]).rows.map(({ id }) => id)).toEqual(["main", "other"]);
  });

  it("keeps the restart conditional when checking for an unknown version", () => {
    const { rows, summary } = plan([main, machine("Air")], { targetVersion: null });
    expect(rows[0]?.outcome).toContain("if one is available");
    expect(rows[1]?.tone).toBe("auto");
    expect(summary).toBe("One other computer follows when no one's using it.");
  });

  it("describes a channel switch even for a computer already on that version", () => {
    const { rows } = plan([main, machine("PC", { runtimeVersion: "1.2.0" })], {
      intent: "channel",
    });
    expect(rows[0]?.outcome).toContain("Switches first and may restart");
    expect(rows[1]).toMatchObject({ tone: "auto", outcome: expect.stringContaining("switch") });
  });

  it("does not invent devices for an empty or pending list", () => {
    expect(plan([])).toEqual({ rows: [], summary: "" });
    expect(plan([machine("Waiting", { status: "pending" })])).toEqual({ rows: [], summary: "" });
    expect(plan([main]).summary).toBe("");
  });
});
