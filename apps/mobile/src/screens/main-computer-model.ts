import {
  mainComputerPaused,
  mainComputerStayedLine,
  mainComputerSwitch,
  mainComputerWords,
  type MainComputerSwitchView,
} from "@opensteer/client/computers";
import type { MainComputerStatus } from "@opensteer/protocol/personal-sync";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";

/**
 * The phone's Main computer rows on Devices: the computer, the one Opensteer can switch to or is
 * switching to with its Switch and Stop, and Change…; or, while Opensteer is paused, that.
 */
export function mainComputerRows(input: {
  readonly status: MainComputerStatus | undefined;
  readonly computer: NativeSettingsRow;
  /** Null while the Home can't be reached, which would have to answer it. */
  readonly onChange: (() => void) | null;
  readonly onSwitch: (target: NonNullable<MainComputerSwitchView["target"]>) => void;
  readonly onStop: (stops: NonNullable<MainComputerSwitchView["stops"]>) => void;
  readonly onResume?: (id: string) => void;
}): readonly NativeSettingsRow[] {
  const paused = mainComputerPaused(input.status);
  const restoreId = paused?.restoreId;
  if (paused)
    return [
      {
        key: "main-paused",
        kind: "status",
        tone: "attention",
        label: paused.title,
        detail: paused.detail,
      },
      ...(restoreId && input.onResume
        ? [
            {
              key: "main-resume",
              kind: "button" as const,
              label: "Resume",
              onPress: () => input.onResume?.(restoreId),
            },
          ]
        : []),
    ];
  const view = mainComputerSwitch(input.status, input.computer.label);
  // A Cloud Computer that waits says it on its own row.
  const stayed = view ? null : mainComputerStayedLine(input.status, input.computer.label);
  const { stops, target } = view ?? {};
  const live = input.onChange !== null;
  return [
    input.computer,
    ...(stayed
      ? [{ key: "main-stayed", kind: "text" as const, role: "note" as const, label: stayed }]
      : []),
    ...(view
      ? [
          {
            key: "main-switch",
            kind: "status" as const,
            tone: view.now ? ("attention" as const) : ("neutral" as const),
            label: view.name,
            ...(view.line ? { detail: view.line } : {}),
          },
        ]
      : []),
    ...(live && target
      ? [
          {
            key: "main-switch-now",
            kind: "button" as const,
            label: mainComputerWords("switch.action"),
            onPress: () => input.onSwitch(target),
          },
        ]
      : []),
    ...(live && stops
      ? [
          {
            key: "main-switch-stop",
            kind: "button" as const,
            label: mainComputerWords("switch.stop"),
            onPress: () => input.onStop(stops),
          },
        ]
      : []),
    // Only a main computer the Opensteer account manages can change: the Home says so by
    // publishing its status.
    ...(input.status?.state === "ok" && !input.status.change && input.onChange
      ? [
          {
            key: "main-change",
            kind: "button" as const,
            label: mainComputerWords("change"),
            onPress: input.onChange,
          },
        ]
      : []),
  ];
}

/** Export on the phone's Account: it needs a computer, so the phone says where to do it. */
export function exportSection(): NativeSettingsSection {
  return {
    key: "export",
    title: mainComputerWords("export.title"),
    rows: [{ key: "export-what", kind: "text", label: mainComputerWords("export.detail") }],
    footer: { text: mainComputerWords("export.phone") },
  };
}
