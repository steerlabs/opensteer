import { DeviceRulesSchema, deviceReachRule, type DeviceReachRule } from "@opensteer/core";
import { z } from "zod";
import { deviceAllowed, mainComputerPolicyFixed, type MachineAccessPolicy } from "./shell.js";

/**
 * A device's rules as the Home saves them, and the one way they become the policy everything that
 * enforces them reads (the SSH relay, the native helper, the dispatcher, browsers, older apps).
 * The rules are what the person chose. The policy is compiled from them and written by nobody else.
 */
export const SavedDeviceRulesSchema = DeviceRulesSchema.extend({
  /**
   * What the person chose that isn't allow, ask or refuse. Kept as itself, so passing through
   * Ask first or Specific folders and back changes none of it.
   */
  kept: z.strictObject({
    /** Opensteer's browser here. No longer a setting: off only where it was turned off before. */
    browser: z.boolean(),
    /** Tasks run on this device while all its files are allowed. */
    runTasks: z.boolean(),
    /** Agents reach its local services while its commands are allowed. */
    forwarding: z.boolean(),
  }),
});
export type SavedDeviceRules = z.infer<typeof SavedDeviceRulesSchema>;

/** A device's policy as stored: the compiled fields, and the rules they were compiled from. */
export type StoredDevicePolicy = MachineAccessPolicy & { readonly rules?: SavedDeviceRules };

export interface DeviceRulesInput {
  readonly main: boolean;
  readonly off: boolean;
  readonly rules: SavedDeviceRules;
  readonly shares: MachineAccessPolicy["shares"];
  readonly keepAwakeWhilePluggedIn?: boolean | undefined;
}

/**
 * The policy a device's rules stand for. Folders limit file tools alone, so with Specific folders
 * commands, local services and tasks are off: each of them runs as the account and would reach
 * every file.
 */
export function compileDevicePolicy(input: DeviceRulesInput): MachineAccessPolicy & {
  readonly rules: SavedDeviceRules;
} {
  const { main, rules, shares } = input;
  const off = main ? false : input.off;
  // The master switch is stored beside what is allowed under it, never folded into it.
  const on = { off: false, rules };
  const files = deviceReachRule(on, "files");
  const all = files === "allow";
  return {
    use: !off,
    browser: rules.kept.browser,
    apps: deviceReachRule(on, "apps") !== "refuse",
    agents: all && rules.kept.runTasks,
    reach: all || files === "selected" ? "owner" : "nobody",
    commands: all,
    forwarding: all && rules.kept.forwarding,
    shares: [...shares],
    ...(input.keepAwakeWhilePluggedIn === undefined
      ? {}
      : { keepAwakeWhilePluggedIn: input.keepAwakeWhilePluggedIn }),
    ...(main ? mainComputerPolicyFixed : {}),
    rules,
  };
}

/** What a policy saved without rules says about files, in the rules' words. */
function filesRuleOf(policy: MachineAccessPolicy): DeviceReachRule {
  const allowed = deviceAllowed(policy);
  if (!allowed.files) return "ask";
  return allowed.commands ? "allow" : "selected";
}

/**
 * The rules an existing device starts with. Everything it did not allow becomes Ask first, since
 * that is what a switch left off meant; only the device itself being off refuses. Nothing here
 * gives an agent more than the policy did.
 */
export function deviceRulesFromPolicy(
  policy: MachineAccessPolicy,
  automaticApps: boolean,
): SavedDeviceRules {
  const allowed = deviceAllowed(policy);
  const files = filesRuleOf(policy);
  const apps = allowed.apps && automaticApps ? "allow" : "ask";
  return {
    preset: "ask",
    ...(apps === "ask" ? {} : { apps }),
    ...(files === "ask" ? {} : { files }),
    kept: {
      browser: allowed.browser,
      runTasks: allowed.agents,
      forwarding: policy.forwarding,
    },
  };
}

/**
 * The rules after an app that knows only the policy's own fields saved it: what it changed, read
 * against the policy it was shown, and nothing else. A field it left alone never resets a rule it
 * could not see.
 */
export function deviceRulesAfterPolicyEdit(
  shown: StoredDevicePolicy & { readonly rules: SavedDeviceRules },
  edited: MachineAccessPolicy,
): { readonly off: boolean; readonly rules: SavedDeviceRules } {
  const before = deviceAllowed(shown);
  const after = deviceAllowed({
    ...edited,
    use: edited.use ?? before.use,
    browser: edited.browser ?? before.browser,
    apps: edited.apps ?? before.apps,
    agents: edited.agents ?? before.agents,
  });
  let { apps, files } = shown.rules;
  const kept = { ...shown.rules.kept };
  if (after.browser !== before.browser) kept.browser = after.browser;
  // Off took every allowed app away too, so it refuses, and the choices under it are kept. On
  // there never approved an app by itself.
  if (after.apps !== before.apps) apps = after.apps ? "ask" : "refuse";
  if (after.files !== before.files || after.commands !== before.commands)
    files = !after.files ? "ask" : after.commands ? "allow" : "selected";
  // Files and commands coming on bring only what that app showed: a kept choice it displayed as off
  // must not come back with them unsaid.
  const comesOn =
    files === "allow" && deviceReachRule({ off: false, rules: shown.rules }, "files") !== "allow";
  if (comesOn || after.agents !== before.agents) kept.runTasks = after.agents;
  if (comesOn || edited.forwarding !== shown.forwarding) kept.forwarding = edited.forwarding;
  const { preset } = shown.rules;
  return {
    off: !after.use,
    rules: {
      preset,
      ...(apps === undefined || apps === preset ? {} : { apps }),
      ...(files === undefined || files === preset ? {} : { files }),
      kept,
    },
  };
}
