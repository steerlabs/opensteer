import {
  accessCopy as words,
  computerUseView,
  deviceAccessView,
  filesView,
  type AccessDeviceView,
  type appRow,
} from "@opensteer/client/access";
import type {
  NativeSettingsRow as Row,
  NativeSettingsSection as Section,
} from "./native-settings-page.types.js";
import { choices, detail, note, type AccessEditor, type OpenAccess } from "./access-settings.js";

export function deviceSections(
  editor: AccessEditor,
  device: AccessDeviceView,
  open: OpenAccess,
  options: Parameters<typeof deviceAccessView>[2] = {},
): Section[] {
  const { view, disabled, save } = editor;
  const { preset, rows, needs, browser, who } = deviceAccessView(view, device, options);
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
                onPress: () => save(reset.change),
              },
            ]
          : []),
      ],
      footer: { text: preset.note },
    });
  }
  if (rows.length || browser)
    sections.push({
      key: "access",
      title: "",
      rows: rows.map(({ destination, title, detail: sub, summary }): Row => {
        const base = { key: title, label: title, detail: detail(summary, sub) };
        if (!destination) return { ...base, kind: "text" };
        return {
          ...base,
          kind: "button",
          opens: true,
          symbol:
            destination.page === "plugins"
              ? "puzzlepiece.extension"
              : destination.page === "files"
                ? "folder"
                : device.screen
                  ? "smartphone"
                  : "laptopcomputer",
          onPress: () => open(destination),
        };
      }),
      ...(browser ? { footer: { text: browser } } : {}),
    });
  if (needs)
    sections.push({
      key: "needs",
      title: "",
      rows: [
        {
          key: "needs",
          kind: "status",
          tone: "attention",
          label: needs.title,
          ...(needs.detail ? { detail: needs.detail } : {}),
        },
      ],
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

export function computerSections(
  editor: AccessEditor,
  device: AccessDeviceView,
  chooseApps: () => void,
): Section[] {
  const page = computerUseView(device);
  const { disabled, save } = editor;
  if (page.disabled) return [note("off", words.disabled(device.name))];
  const sections: Section[] = [];
  if (page.screen)
    sections.push({
      key: "screen",
      title: page.screen.title,
      rows: choices(page.screen.choices, page.screen.decision, disabled, (choice) =>
        save(choice.change),
      ),
      footer: { text: words.screenNote },
    });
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
  add: () => void,
): Section[] {
  const { disabled, save, view } = editor;
  const page = filesView(device, view.devices.find((d) => d.main)?.name ?? "your main computer");
  if (!page) return [];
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
