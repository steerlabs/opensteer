import {
  accessCopy as words,
  computerUseView,
  deviceAccessView,
  filesView,
  type AccessDeviceView,
  type DeviceFeatureRow,
  type PhoneRemedy,
  type appRow,
} from "@opensteer/client/access";
import type { DeviceFeature } from "@opensteer/core";
import type {
  NativeSettingsRow as Row,
  NativeSettingsSection as Section,
} from "./native-settings-page.types.js";
import { confirmDestructive } from "./confirm.js";
import {
  accessLink,
  choices,
  detail,
  toolRows,
  type AccessEditor,
  type ClearedTools,
  type OpenAccess,
} from "./access-settings.js";

/** Which of a phone's features shows its tools, and what its person can do about iOS here. */
export interface FeatureRowOptions {
  readonly expanded: DeviceFeature | null;
  readonly expand: (kind: DeviceFeature | null) => void;
  readonly cleared: ClearedTools;
  /** Absent on any other device: iOS asks only on the phone itself. */
  readonly remedy?: (kind: DeviceFeature, remedy: PhoneRemedy) => void;
}

/** One thing a phone has of its own: what agents may do with it, chosen where it is listed. */
export function featureRows(
  feature: DeviceFeatureRow,
  { disabled, save }: Pick<AccessEditor, "disabled" | "save">,
  { cleared, expanded, expand, remedy }: FeatureRowOptions,
): Row[] {
  const { kind, icon, title, picker } = feature;
  const open = expanded === kind;
  const act = remedy ? feature.remedy : null;
  const fix = act && remedy ? () => remedy(kind, act) : null;
  // What agents may do is nothing until iOS allows it, so until then the row says only that.
  if (act && fix && feature.blocked)
    return [remedyRow(feature, act, fix, () => save(feature.change("refuse")))];
  return [
    {
      key: kind,
      kind: "chips",
      label: title,
      value: feature.decision,
      // What iOS limits is changed from the same menu.
      choices: [...feature.choices, ...(act ? [{ value: act.act, label: act.label }] : [])],
      disabled,
      onChange: (value) => {
        const choice = feature.choices.find((option) => option.value === value);
        if (!choice) fix?.();
        else if (choice.value !== feature.decision) save(feature.change(choice.value));
      },
      thing: {
        mark: { definitionId: icon, name: title },
        detail: feature.detail,
        quiet: feature.decision === "allow" && feature.detail !== words.screenChosen,
        ...(picker ? { expanded: open, onOpen: () => expand(open ? null : kind) } : {}),
      },
    },
    ...(open && picker
      ? toolRows(
          { key: kind, name: title },
          picker,
          disabled,
          (tools) => save(feature.changeTools(tools)),
          cleared,
        )
      : []),
  ];
}

/** A feature iOS keeps from agents, and the one thing to do about it: "Photos … Turn on". */
export function remedyRow(
  { kind, icon, title, detail }: Pick<DeviceFeatureRow, "kind" | "icon" | "title" | "detail">,
  { act, label }: PhoneRemedy,
  onPress: () => void,
  refuse?: () => void,
): Row {
  return {
    key: kind,
    kind: "button",
    label: title,
    mark: { definitionId: icon, name: title },
    // "Turn on" says it is not on yet; what was refused in Settings is said beside its way there.
    ...(act !== "ask" && detail ? { detail } : {}),
    acts: label,
    spoken:
      act === "ask" ? `${label} ${title}` : act === "settings" ? `${label} for ${title}` : label,
    onPress,
    ...(refuse ? { actions: [{ label: words.rule.refuse, onPress: refuse }] } : {}),
  };
}

export function deviceSections(
  editor: AccessEditor,
  device: AccessDeviceView,
  open: OpenAccess,
  features: FeatureRowOptions,
  options: Parameters<typeof deviceAccessView>[2] = {},
): Section[] {
  const { view, disabled, save } = editor;
  const page = deviceAccessView(view, device, options);
  const { preset, rows, browser, who } = page;
  const sections: Section[] = [];
  if (preset) {
    const reset = preset.reset;
    sections.push({
      key: "preset",
      title: words.deviceHeading,
      rows: [
        ...choices(preset.choices, preset.value, disabled, (choice) => save(choice.change)),
        ...(reset
          ? [
              {
                key: "reset",
                kind: "button" as const,
                label: reset.label,
                disabled,
                onPress: () =>
                  confirmDestructive({
                    title: reset.title,
                    message: reset.lines.join("\n"),
                    confirm: reset.confirm,
                    onConfirm: () => save(reset.change),
                  }),
              },
            ]
          : []),
      ],
      footer: { text: preset.note },
    });
  }
  // With No access every one of them is off, which the choice above says once.
  if (page.features.length && device.access !== "none")
    sections.push({
      key: "features",
      title: "",
      rows: page.features.flatMap((feature) => featureRows(feature, editor, features)),
      ...(page.featuresNote ? { footer: { text: page.featuresNote } } : {}),
    });
  if (rows.length || browser)
    sections.push({
      key: "access",
      title: "",
      rows: rows.map(({ destination, id, title, detail: sub, summary }): Row => {
        const base = { key: id, label: title, detail: detail(summary, sub) };
        if (!destination) return { ...base, kind: "text" };
        return {
          ...base,
          kind: "button",
          opens: true,
          symbol:
            id === "plugins"
              ? "puzzlepiece.extension"
              : id === "files"
                ? "folder"
                : "laptopcomputer",
          onPress: () => open(destination),
        };
      }),
      ...(browser ? { footer: { text: browser } } : {}),
    });
  if (who)
    sections.push({
      key: "agents",
      title: "",
      rows: [
        {
          kind: "button",
          key: "agents",
          label: who.label,
          detail: who.note,
          opens: true,
          symbol: "agents",
          onPress: () => open(who.destination),
        },
      ],
    });
  return sections;
}

export function appMenu(
  editor: AccessEditor,
  row: ReturnType<typeof appRow>,
  removable = false,
): Row {
  return {
    key: row.key,
    kind: "chips",
    menu: true,
    label: row.title,
    value: row.decision,
    disabled: editor.disabled,
    choices: removable
      ? [...words.decisions, { value: "remove", label: "Remove" }]
      : words.decisions,
    onChange: (value) => {
      if (value === "remove" && removable) editor.save(row.change(null));
      else {
        const choice = words.decisions.find((c) => c.value === value);
        if (choice && choice.value !== row.decision) editor.save(row.change(choice.value));
      }
    },
  };
}

/** A page with nothing to choose while its device is set to No access, and the way to that. */
function off(text: string, link: Parameters<typeof accessLink>[0], open: OpenAccess): Section {
  return { key: "off", title: "", rows: [accessLink(link, open)], footer: { text } };
}

export function computerSections(
  editor: AccessEditor,
  device: AccessDeviceView,
  open: OpenAccess,
  chooseApps: () => void,
): Section[] {
  const page = computerUseView(device);
  const { disabled, save } = editor;
  if (page.link && page.note) return [off(page.note, page.link, open)];
  const sections: Section[] = [];
  if (page.choices.length)
    sections.push({
      key: "apps",
      title: words.appQuestion,
      rows: choices(page.choices, page.rule, disabled, (choice) => save(choice.change)),
      ...(page.note ? { footer: { text: page.note } } : {}),
    });
  if (page.choose)
    sections.push({
      key: "app-list",
      title: page.heading,
      rows: [
        ...page.rows.map((row) => appMenu(editor, row, true)),
        {
          key: "choose",
          kind: "button",
          label: page.choose.title,
          symbol: "plus",
          opens: true,
          disabled,
          ...(page.choose.detail ? { detail: page.choose.detail } : {}),
          onPress: chooseApps,
        },
      ],
    });
  return sections;
}

export function fileSections(
  editor: AccessEditor,
  device: AccessDeviceView,
  open: OpenAccess,
  add: () => void,
): Section[] {
  const { disabled, save, view } = editor;
  const page = filesView(device, view.devices.find((d) => d.main)?.name);
  if (!page) return [];
  if (page.link && page.note) return [off(page.note, page.link, open)];
  const { runTasks } = page;
  const sections: Section[] = [
    {
      key: "files",
      title: words.filesQuestion,
      rows: choices(page.choices, page.rule, disabled, (choice) => save(choice.change)),
      ...(page.note && !page.add ? { footer: { text: page.note } } : {}),
    },
  ];
  if (runTasks)
    sections.push({
      key: "run",
      title: "",
      rows: [
        {
          kind: "toggle",
          key: "tasks",
          label: runTasks.title,
          value: runTasks.on,
          disabled,
          onChange: (on) => save(runTasks.change(on)),
        },
      ],
    });
  if (page.add)
    sections.push({
      key: "folders",
      title: words.folders,
      rows: [
        ...page.rows.map((folder): Row => ({
          key: folder.path,
          kind: "chips",
          menu: true,
          label: folder.detail,
          value: folder.mode,
          disabled,
          choices: [
            { value: "read", label: words.folderMode.read },
            { value: "read-write", label: words.folderMode["read-write"] },
            { value: "remove", label: "Remove" },
          ],
          onChange: (mode) => {
            if (
              mode !== folder.mode &&
              (mode === "remove" || mode === "read" || mode === "read-write")
            )
              save(folder.change(mode === "remove" ? null : mode));
          },
        })),
        {
          key: "add",
          kind: "button",
          label: page.add.title,
          symbol: "plus",
          opens: true,
          disabled,
          ...(page.add.detail ? { detail: page.add.detail } : {}),
          onPress: add,
        },
      ],
      ...(page.note ? { footer: { text: page.note } } : {}),
    });
  return sections;
}
