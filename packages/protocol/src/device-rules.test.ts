import { describe, expect, it } from "vitest";
import type { DeviceReachRule } from "@opensteer/core";
import {
  compileDevicePolicy,
  deviceRulesAfterPolicyEdit,
  deviceRulesFromPolicy,
  type DeviceRulesInput,
  type SavedDeviceRules,
} from "./device-rules.js";
import {
  deviceAccess,
  machineAccessWidens,
  mainComputerPolicyRefusal,
  newDeviceAccessPolicy,
  type MachineAccessPolicy,
} from "./shell.js";

const kept = { browser: true, runTasks: true, forwarding: true };
const rules = (more: Partial<SavedDeviceRules> = {}): SavedDeviceRules => ({
  preset: "allow",
  kept,
  ...more,
});
const input = (more: Partial<DeviceRulesInput> = {}): DeviceRulesInput => ({
  main: false,
  off: false,
  rules: rules(),
  shares: [],
  ...more,
});
const reachRules: readonly (DeviceReachRule | undefined)[] = [
  undefined,
  "allow",
  "ask",
  "selected",
  "refuse",
];
const bools = [true, false];

/** Every policy a device can hold today, switches left out included. */
const everyPolicy: MachineAccessPolicy[] = [undefined, true, false].flatMap((use) =>
  [undefined, true, false].flatMap((browser) =>
    [undefined, true, false].flatMap((apps) =>
      [undefined, true, false].flatMap((agents) =>
        (["nobody", "owner"] as const).flatMap((reach) =>
          bools.flatMap((commands) =>
            bools.map((forwarding) => ({
              ...(use === undefined ? {} : { use }),
              ...(browser === undefined ? {} : { browser }),
              ...(apps === undefined ? {} : { apps }),
              ...(agents === undefined ? {} : { agents }),
              reach,
              commands,
              forwarding,
              shares: [{ path: "/Users/tim/Documents", mode: "read" as const }],
            })),
          ),
        ),
      ),
    ),
  ),
);
/** Every set of rules a person can save. */
const everyRules: SavedDeviceRules[] = (["allow", "ask"] as const).flatMap((preset) =>
  reachRules.flatMap((apps) =>
    reachRules.flatMap((files) =>
      bools.flatMap((runTasks) =>
        bools.map((forwarding) => ({
          preset,
          ...(apps ? { apps } : {}),
          ...(files ? { files } : {}),
          kept: { browser: true, runTasks, forwarding },
        })),
      ),
    ),
  ),
);
const withoutRules = ({ rules: _rules, ...policy }: ReturnType<typeof compileDevicePolicy>) =>
  policy as MachineAccessPolicy;

describe("compiling a device's rules", () => {
  it.each<[DeviceReachRule, Partial<MachineAccessPolicy>]>([
    ["allow", { reach: "owner", commands: true, forwarding: true, agents: true }],
    ["selected", { reach: "owner", commands: false, forwarding: false, agents: false }],
    ["ask", { reach: "nobody", commands: false, forwarding: false, agents: false }],
    ["refuse", { reach: "nobody", commands: false, forwarding: false, agents: false }],
  ])("files %s", (files, expected) => {
    expect(compileDevicePolicy(input({ rules: rules({ files }) }))).toMatchObject(expected);
  });

  it("never leaves a way around folders: no commands, no local services, no tasks", () => {
    for (const saved of everyRules.filter(({ files }) => files === "selected")) {
      const policy = compileDevicePolicy(input({ rules: saved }));
      expect([policy.commands, policy.forwarding, policy.agents]).toEqual([false, false, false]);
    }
  });

  it("keeps what isn't a decision through Ask first and back", () => {
    const saved = rules({ kept: { browser: true, runTasks: false, forwarding: false } });
    const asked = compileDevicePolicy(input({ rules: { ...saved, files: "ask" } }));
    const back = compileDevicePolicy(input({ rules: { ...asked.rules, files: "allow" } }));
    expect(back).toMatchObject({ commands: true, agents: false, forwarding: false });
  });

  it("refuses everything on a device that is off, and keeps the choices under it", () => {
    for (const saved of everyRules) {
      const policy = compileDevicePolicy(input({ off: true, rules: saved }));
      expect(Object.values(deviceAccess(policy)).every((on) => !on)).toBe(true);
      expect(policy.rules).toEqual(saved);
    }
  });

  it("always compiles a main computer's policy it may hold", () => {
    for (const saved of everyRules)
      for (const off of bools)
        expect(
          mainComputerPolicyRefusal(compileDevicePolicy(input({ main: true, off, rules: saved }))),
        ).toBeNull();
  });

  it("compiles the same policy again from what it wrote", () => {
    for (const saved of everyRules) {
      const once = compileDevicePolicy(input({ rules: saved }));
      expect(compileDevicePolicy(input({ rules: once.rules, shares: once.shares }))).toEqual(once);
    }
  });
});

describe("a device that had no rules", () => {
  it("is given nothing it didn't have, from any policy it can hold", () => {
    for (const policy of everyPolicy) {
      const compiled = compileDevicePolicy(
        input({
          off: policy.use === false,
          rules: deviceRulesFromPolicy(policy, false),
          shares: policy.shares,
        }),
      );
      const before = deviceAccess(policy);
      const after = deviceAccess(compiled);
      for (const key of ["use", "browser", "files", "commands", "agents"] as const)
        expect(after[key] && !before[key], `${key} in ${JSON.stringify(policy)}`).toBe(false);
      expect(compiled.forwarding && !policy.forwarding).toBe(false);
    }
  });

  it("stays off until the person turns it on, and then asks", () => {
    const saved = deviceRulesFromPolicy(newDeviceAccessPolicy, false);
    expect(saved).toMatchObject({ preset: "ask" });
    expect(saved).not.toHaveProperty("files");
    expect(saved).not.toHaveProperty("apps");
  });

  it("allows all apps only where any app was already approved by itself", () => {
    const policy = { ...newDeviceAccessPolicy, apps: true };
    expect(deviceRulesFromPolicy(policy, true).apps).toBe("allow");
    expect(deviceRulesFromPolicy(policy, false)).not.toHaveProperty("apps");
    expect(deviceRulesFromPolicy({ ...policy, apps: false }, true)).not.toHaveProperty("apps");
  });
});

describe("a save from an app that knows only the switches", () => {
  const shown = (saved: SavedDeviceRules, off = false) =>
    compileDevicePolicy(input({ rules: saved, off }));

  it("changes no rule when it saves back what it was shown", () => {
    for (const saved of everyRules)
      for (const off of bools) {
        const stored = shown(saved, off);
        const after = deviceRulesAfterPolicyEdit(stored, withoutRules(stored));
        expect(compileDevicePolicy(input({ rules: after.rules, off: after.off }))).toEqual(
          compileDevicePolicy(
            input({
              off,
              rules: {
                ...saved,
                ...(saved.apps === saved.preset ? { apps: undefined } : {}),
                ...(saved.files === saved.preset ? { files: undefined } : {}),
              } as SavedDeviceRules,
            }),
          ),
        );
      }
  });

  it("gives no more than the switches it turned on", () => {
    const gifts: unknown[] = [];
    for (const saved of everyRules) {
      const stored = shown(saved);
      for (const edited of everyPolicy) {
        const next = deviceRulesAfterPolicyEdit(stored, edited);
        const compiled = compileDevicePolicy(
          input({ rules: next.rules, off: next.off, shares: edited.shares }),
        );
        const asked: MachineAccessPolicy = {
          ...edited,
          use: edited.use ?? stored.use!,
          browser: edited.browser ?? stored.browser!,
          apps: edited.apps ?? stored.apps!,
          agents: edited.agents ?? stored.agents!,
        };
        // Wider than both what was stored and what was asked for would be a silent gift.
        if (machineAccessWidens(stored, compiled) && machineAccessWidens(asked, compiled))
          gifts.push({ saved, edited });
      }
    }
    expect(gifts.slice(0, 3)).toEqual([]);
  });

  it("keeps Specific apps when only Files changed", () => {
    const stored = shown(rules({ apps: "selected" }));
    const next = deviceRulesAfterPolicyEdit(stored, {
      ...withoutRules(stored),
      reach: "nobody",
      commands: false,
    });
    expect(next.rules).toMatchObject({ apps: "selected", files: "ask" });
  });

  it("shows Screen & apps off once it was turned off there", () => {
    const stored = shown(rules({ apps: "allow" }));
    const next = deviceRulesAfterPolicyEdit(stored, { ...withoutRules(stored), apps: false });
    expect(compileDevicePolicy(input({ rules: next.rules })).apps).toBe(false);
  });

  it("starts no tasks by turning Files on where it showed tasks as off", () => {
    const stored = shown(rules({ files: "ask" }));
    const edited = { ...withoutRules(stored), reach: "owner" as const, commands: true };
    const next = deviceRulesAfterPolicyEdit(stored, edited);
    expect(compileDevicePolicy(input({ rules: next.rules }))).toMatchObject({
      commands: true,
      agents: false,
      forwarding: false,
    });
  });

  it("turns Screen & apps back on as Ask first, never as all apps", () => {
    const stored = shown(rules({ apps: "refuse" }));
    const next = deviceRulesAfterPolicyEdit(stored, { ...withoutRules(stored), apps: true });
    expect(next.rules.apps).toBe("ask");
  });
});
