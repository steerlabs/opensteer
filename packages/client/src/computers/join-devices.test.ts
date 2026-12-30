import { MachineSummarySchema, type MachineSummary } from "@opensteer/protocol";
import { expect, it } from "vitest";
import { mockDeviceMachine } from "../mock/mock-device-machine.js";
import { joinDeviceRows } from "./join-devices.js";

function machine(id: string, patch: Partial<MachineSummary> = {}): MachineSummary {
  return mockDeviceMachine(
    MachineSummarySchema.parse({
      id,
      kind: "computer",
      name: id,
      ownership: "mine",
      allowedModules: ["browser", "shell"],
      modules: {},
      access: null,
      detail: null,
      enrollmentId: null,
      expiresAt: null,
      lastSeenAt: "2026-11-20T11:00:00.000Z",
      revocable: true,
      status: "online",
      ...patch,
    }),
  );
}
const home = machine("Studio Mac", {
  kind: "home",
  ownership: "deployment",
  allowedModules: ["agents", "browser", "shell"],
  revocable: false,
});
const phone = machine("Alex’s iPhone", {
  kind: "phone",
  device: { platform: "ios", form: "phone", driver: "self" } as MachineSummary["device"],
});
const laptop = machine("Work laptop", { status: "offline" });
const here = machine("This one");

it("lists the computer the agents run on first, then computers, then phones, never this one", () => {
  const rows = joinDeviceRows([phone, here, laptop, home], here.id);
  expect(rows.map((row) => [row.name, row.detail])).toEqual([
    ["Studio Mac", "Your agents run here"],
    ["Work laptop", "Computer"],
    ["Alex’s iPhone", "iPhone"],
  ]);
  expect(rows.map((row) => row.status?.label ?? null)).toEqual(["Awake", null, null]);
  expect(rows[2]?.glyph).toBe("phone");
});

it("says the computer the agents run on is asleep whenever it doesn't answer", () => {
  const asleep = { ...home, status: "offline" as const, asleepSince: "2026-11-20T10:00:00.000Z" };
  expect(joinDeviceRows([asleep], null)[0]?.status).toEqual({ label: "Asleep", tone: "asleep" });
  const away = { ...home, status: "offline" as const };
  expect(joinDeviceRows([away], null)[0]?.status).toEqual({ label: "Asleep", tone: "offline" });
});

it("shows the sleeping main computer while joining", () => {
  const asleep = { ...home, status: "offline" as const, lastSeenAt: null };
  expect(
    joinDeviceRows([asleep], null, {
      home: { kind: "cloud", from: "home" },
      environments: [
        { kind: "main", connected: false, can: { executeTasks: true, wakeWorkspace: true } },
      ],
    })[0]?.status,
  ).toEqual({ label: "Asleep", tone: "asleep" });
});

it("says On or Not responding for an always-on computer", () => {
  const asleep = { ...home, status: "offline" as const, asleepSince: "2026-11-20T10:00:00.000Z" };
  expect(joinDeviceRows([asleep], null, { alwaysOn: true })[0]?.status).toEqual({
    label: "Not responding",
    tone: "offline",
  });
  expect(joinDeviceRows([home], null, { alwaysOn: true })[0]?.status).toEqual({
    label: "On",
    tone: "online",
  });
});
