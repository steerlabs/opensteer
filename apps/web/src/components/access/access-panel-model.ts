import {
  accessCopy as words,
  appRow,
  filesView,
  previewAccessChange,
  type AccessChange,
  type AccessDecision,
  type AccessDeviceView,
  type AccessView,
} from "@opensteer/client/access";
import type { DesktopAppIdentity } from "@opensteer/core";

/**
 * The access panel's words and choices, read from a device's real rules. Everything the panel
 * offers is a rule the Home keeps and enforces; where a picture of access could promise more,
 * this says the nearest true thing instead.
 */

export type PresetValue = "allow" | "ask" | "none" | "custom";

export interface PresetChoice {
  readonly value: PresetValue;
  readonly label: string;
  readonly note: string;
  readonly recommended: boolean;
  readonly checked: boolean;
  /** Null for Custom, which is what the person's own changes add up to, not a rule to pick. */
  readonly change: AccessChange | null;
}

/**
 * "Full access", "Ask first", "No access" or "Custom": a computer's access in one word, with
 * everything set apart from the preset counted. No access keeps choices, but wins.
 */
export function accessSummary(device: AccessDeviceView): string {
  return device.access !== "none" && device.changed > 0 ? "Custom" : words.preset[device.access];
}

export function presetChoices(device: AccessDeviceView): readonly PresetChoice[] {
  // Only what this panel shows counts: its plugins' choices are kept, whichever preset is picked.
  const parts = changedParts(device);
  const custom = device.access !== "none" && (parts.apps || parts.files);
  const files = !!device.files && !device.files.alwaysOn;
  const notes = {
    // Where apps share the person's pointer each one is asked about, whatever the preset.
    allow:
      device.apps?.canAllowAll === false
        ? "Asks only before using an app"
        : "Uses everything without asking",
    ask: "Asks the first time, then remembers",
    none: "Agents can’t use this computer",
  } as const;
  const presets = words.presets(device.main).map(({ value, label }) => ({
    value,
    label,
    note: notes[value],
    recommended: value === "allow",
    checked: !custom && device.access === value,
    // A preset replaces every choice in the draft, which holds only what this panel shows.
    change: {
      kind: "device",
      deviceId: device.deviceId,
      access: value,
      reset: true,
    } satisfies AccessChange,
  }));
  return custom
    ? [
        ...presets,
        {
          value: "custom",
          label: "Custom",
          note: files ? "Set app by app and folder by folder" : "Set app by app",
          recommended: false,
          checked: true,
          change: null,
        },
      ]
    : presets;
}

export const decisionLabels: Readonly<Record<AccessDecision, string>> = {
  allow: "Allow",
  ask: "Ask",
  refuse: "Off",
};

/** Whether the panel's tabs carry a mark for choices that differ from the preset. */
export function changedParts(device: AccessDeviceView) {
  return {
    apps: !!device.apps?.own || (device.apps?.set.length ?? 0) > 0,
    files: !!device.files && !device.files.alwaysOn && !!device.files.own,
  };
}

/**
 * Choices a refused rule overruled for apps other than `except`: leaving the refusal clears them,
 * so those apps stay Off as the screen showed them rather than waking up.
 */
function overruled(device: AccessDeviceView, except: string | null = null): AccessChange[] {
  if (device.access === "none" || device.apps?.rule !== "refuse") return [];
  return device.apps.set
    .filter((item) => item.rule !== "refuse" && appRow(device, item.app).key !== except)
    .map((item) => ({ ...appRow(device, item.app).target, rule: null }));
}

/**
 * "Other apps": every app without a choice of its own, including apps installed later. Null where
 * the device has no apps to control.
 */
export function otherApps(device: AccessDeviceView) {
  const apps = device.apps;
  if (!apps) return null;
  const { canAllowAll } = apps;
  const value: AccessDecision =
    device.access === "none" || apps.rule === "refuse" || apps.rule === "selected"
      ? "refuse"
      : apps.rule === "allow" && canAllowAll
        ? "allow"
        : "ask";
  const inherited = device.access === "ask" ? "ask" : "allow";
  return {
    value,
    // Allowing every app is only possible where apps don't share the person's pointer: a Mac.
    options: canAllowAll ? (["allow", "ask", "refuse"] as const) : (["ask", "refuse"] as const),
    changes: (next: AccessDecision): AccessChange[] => {
      // Off is `selected`, never `refuse`: a refused rule would override every app set on its own.
      const rule = next === "refuse" ? "selected" : next;
      // Where apps can't all be allowed, the preset already asks for each one.
      const follows = rule === inherited || (rule === "ask" && !canAllowAll);
      return [
        { kind: "apps", deviceId: device.deviceId, rule: follows ? null : rule },
        ...overruled(device),
      ];
    },
  };
}

/** One installed app: what holds for it now, and the changes that set it. */
export function appChoice(device: AccessDeviceView, identity: DesktopAppIdentity) {
  const row = appRow(device, identity);
  return {
    key: row.key,
    title: row.title,
    value: row.decision,
    changes: (next: AccessDecision): AccessChange[] => {
      if (device.access === "none" || device.apps?.rule !== "refuse" || next === "refuse")
        return [row.change(next)];
      // A refused rule wins over every app, so letting one app in turns the others Off instead.
      const opened: AccessChange[] = [
        { kind: "apps", deviceId: device.deviceId, rule: "selected" },
        ...overruled(device, row.key),
      ];
      const after = opened.reduce(previewAccessChange, { devices: [device], plugins: [] });
      return [...opened, appRow(after.devices[0]!, identity).change(next)];
    },
  };
}

/** Whether a computer's plugins have choices of their own, which setup keeps as they are. */
export function pluginsCustomized(view: AccessView, deviceId: string): boolean {
  return view.plugins.some((plugin) =>
    plugin.sources.some(
      ({ own, source, tools }) =>
        source.kind === "device" &&
        source.deviceId === deviceId &&
        (own !== null || tools.kind !== "all"),
    ),
  );
}

/** Whether agents may use any app here, which is what macOS's own permissions are for. */
export function allowsApps(device: AccessDeviceView): boolean {
  return (
    (otherApps(device)?.value ?? "refuse") !== "refuse" ||
    !!device.apps?.set.some((item) => appRow(device, item.app).decision !== "refuse")
  );
}

const fileLabels = {
  allow: "All files and commands",
  ask: "Ask first",
  selected: "Only these folders",
  refuse: "Off",
} as const;

/**
 * Files and commands, where the person chooses them: not on the computer the tasks run on, which
 * always has them. Commands come only with all files, and so do tasks that run here; a folder is
 * read only or read and change.
 */
export function fileChoices(device: AccessDeviceView) {
  if (!device.files || device.files.alwaysOn) return null;
  const page = filesView(device, undefined);
  if (!page) return null;
  return {
    value: page.rule,
    options: page.choices.map((choice) => ({
      value: choice.value,
      label: fileLabels[choice.value],
      note: choice.value === "selected" ? "Commands stay off" : null,
      change: choice.change,
    })),
    folders: page.rows.map((row) => ({
      path: row.path,
      title: row.title || row.path,
      mode: row.mode,
      change: row.change,
    })),
    add: page.add,
    runTasks: page.runTasks,
  };
}

export const folderModeLabels = words.folderMode;
